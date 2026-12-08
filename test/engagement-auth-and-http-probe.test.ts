import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPresetAuth,
  clearEngagementAuth,
  ENGAGEMENT_AUTH_REL_PATH,
  evaluateProbeTarget,
  normalizeScopeRule,
  readEngagementAuth,
  renderEngagementAuthPromptBlock,
  writeEngagementAuth,
} from '../src/security/engagementAuth.js';
import { runOpsCommand } from '../src/security/ops/operator.js';
import { httpProbe, type HttpProbeData } from '../src/tools/httpProbe.js';
import { touchesConfigFile } from '../src/agent/loop.js';
import { setOfflineMode, setEgressPolicy, resetEgressPolicyForTests } from '../src/safety/egress.js';
import { redactString } from '../src/util/redact.js';
import { makeOpsDispatchTool } from '../src/tools/opsDispatch.js';
import { makeOpsGraphTool } from '../src/tools/opsTools.js';
import { OpsRuntime } from '../src/security/ops/runtime.js';
import { EngagementStore } from '../src/tools/engagementOps.js';
import type { Tool, ToolContext } from '../src/tools/types.js';

const makeCtx = (workspaceRoot: string): ToolContext => ({
  workspaceRoot,
  signal: new AbortController().signal,
  log: () => {},
  dryRun: false,
});

function tmpWs(): string {
  return mkdtempSync(join(tmpdir(), 'shadow-engage-auth-'));
}

test('engagementAuth: presets, normalization, exclusion precedence, and cloud metadata hard-block', () => {
  const ws = tmpWs();
  try {
    // Normalization accepts localhost, host:port, URLs, wildcards, CIDRs, absolute paths; rejects metadata & traversal
    assert.equal(normalizeScopeRule('localhost:3000'), 'localhost:3000');
    assert.equal(normalizeScopeRule('https://Staging.Example.COM/api/'), 'https://staging.example.com/api');
    assert.equal(normalizeScopeRule('*.staging.example.com'), '*.staging.example.com');
    assert.equal(normalizeScopeRule('10.10.11.0/24'), '10.10.11.0/24');
    assert.equal(normalizeScopeRule('169.254.169.254'), null, 'cloud metadata IP must never be normalized as a target');
    assert.equal(normalizeScopeRule('http://metadata.google.internal/computeMetadata'), null);
    assert.equal(normalizeScopeRule('/srv/../etc/passwd'), null);

    // Default (no engagement file): loopback allowed out of the box for locally built apps; private IP blocked; metadata blocked
    assert.equal(evaluateProbeTarget('http://localhost:3000/api', null).allowed, true);
    assert.equal(evaluateProbeTarget('http://127.0.0.1:8080/login', null).allowed, true);
    assert.equal(evaluateProbeTarget('http://10.0.0.5/', null).allowed, false);
    assert.equal(evaluateProbeTarget('http://169.254.169.254/latest/meta-data/', null).allowed, false);

    // Exclusion ALWAYS wins over wildcard/target allowlist
    const auth = buildPresetAuth('web-engagement', ws);
    auth.targets.push('*.example.com');
    auth.exclude.push('prod.example.com');
    assert.equal(evaluateProbeTarget('https://staging.example.com/v1', auth).allowed, true);
    assert.equal(evaluateProbeTarget('https://prod.example.com/v1', auth).allowed, false);
    assert.equal(evaluateProbeTarget('https://unrelated.org/', auth).allowed, false);

    // Cloud metadata stays blocked even under lab preset
    const lab = buildPresetAuth('lab', ws);
    lab.targets.push('169.254.0.0/16');
    assert.equal(evaluateProbeTarget('http://169.254.169.254/latest', lab).allowed, false);

    // Prompt block lists header NAMES only, NEVER secret values
    auth.headers = { Authorization: 'Bearer super-secret-engagement-token-999' };
    writeEngagementAuth(ws, auth);
    const mode = statSync(join(ws, ENGAGEMENT_AUTH_REL_PATH)).mode & 0o777;
    assert.equal(mode, 0o600, 'engagement-auth.json must be 0600');
    const block = renderEngagementAuthPromptBlock(readEngagementAuth(ws));
    assert.match(block, /Authorization/);
    assert.doesNotMatch(block, /super-secret-engagement-token-999/);
    assert.doesNotMatch(redactString('leaked Bearer super-secret-engagement-token-999'), /super-secret-engagement-token-999/);

    // Model cannot silently edit engagement-auth.json without approval
    assert.equal(
      touchesConfigFile({ id: '1', name: 'write_file', input: { path: ENGAGEMENT_AUTH_REL_PATH } }, [ws]),
      true,
    );
    assert.equal(clearEngagementAuth(ws), true);
    assert.equal(readEngagementAuth(ws), null);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('/ops scope & /ops auth work before any ops DB exists and never echo raw secrets', () => {
  const ws = tmpWs();
  try {
    const lines: string[] = [];
    const io = { workspace: ws, sessionId: 'sess-1', pushLine: (t: string) => lines.push(t) };
    runOpsCommand('scope preset local-app', io);
    runOpsCommand('scope add https://staging.example.com/api', io);
    runOpsCommand('scope exclude https://staging.example.com/api/admin', io);
    runOpsCommand('auth set X-Engagement-Token tok_secret_value_abc123', io);
    runOpsCommand('scope show', io);

    const out = lines.join('\n');
    assert.match(out, /Engagement scope \[local-app\]/);
    assert.match(out, /X-Engagement-Token/);
    assert.doesNotMatch(out, /tok_secret_value_abc123/, 'raw auth header value must NEVER print to transcript');

    const stored = readEngagementAuth(ws);
    assert.ok(stored);
    assert.equal(stored!.headers['X-Engagement-Token'], 'tok_secret_value_abc123');
    assert.ok(stored!.targets.includes('https://staging.example.com/api'));
    assert.ok(stored!.exclude.includes('https://staging.example.com/api/admin'));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('http_probe: raw headers/cookies/redirects, in-scope auth attachment, offline loopback, and mechanical fence', async () => {
  const ws = tmpWs();
  const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server = createServer((req, res) => {
    seenHeaders.push(req.headers);
    if (req.url === '/redirect') {
      res.writeHead(302, {
        Location: '/final',
        'Set-Cookie': 'sid=abc123; Path=/; HttpOnly',
      });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Frame-Options': 'DENY',
      'Set-Cookie': ['session=xyz; HttpOnly; Secure; SameSite=Strict', 'prefs=1; Path=/'],
    });
    res.end(JSON.stringify({ ok: true, authSeen: Boolean(req.headers['x-test-auth']) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const ctx = makeCtx(ws);

  try {
    // 1. Default (no engagement file): localhost works immediately, even in --offline mode!
    setOfflineMode(true);
    const res1 = await httpProbe.run({ url: `${base}/redirect` }, ctx);
    assert.equal(res1.ok, true, res1.error?.message);
    assert.equal(res1.summaryOnly, true, 'response must be summaryOnly so raw body stays inside untrusted envelope');
    assert.match(res1.summary, /UNTRUSTED/i);
    const d1 = res1.data as HttpProbeData;
    assert.equal(d1.status, 302, 'redirects are manual by default');
    assert.equal(d1.headers['location'], '/final');
    assert.equal(d1.cookies.length, 1);
    assert.equal(d1.cookies[0]!.httpOnly, true);
    assert.ok(d1.cookies[0]!.flagsMissing.includes('Secure'));

    // 2. Follow redirects + operator engagement auth attaches header automatically on in-scope target
    const auth = buildPresetAuth('local-app', ws);
    auth.headers = { 'X-Test-Auth': 'operator-secret-42' };
    writeEngagementAuth(ws, auth);

    const res2 = await httpProbe.run({ url: `${base}/redirect`, follow_redirects: true }, ctx);
    assert.equal(res2.ok, true, res2.error?.message);
    const d2 = res2.data as HttpProbeData;
    assert.equal(d2.status, 200);
    assert.equal(d2.redirects.length, 1);
    assert.deepEqual(d2.engagement.authHeadersAttached, ['X-Test-Auth']);
    assert.equal(d2.securityHeaders.xFrameOptions, 'DENY');
    assert.equal(d2.cookies.length, 2);
    assert.match(d2.bodyPreview ?? '', /"authSeen":true/);

    // 3. use_engagement_auth: false suppresses auth headers cleanly (for testing unauthenticated access)
    const res3 = await httpProbe.run({ url: `${base}/final`, use_engagement_auth: false }, ctx);
    assert.equal(res3.ok, true);
    assert.match((res3.data as HttpProbeData).bodyPreview ?? '', /"authSeen":false/);

    // 4. Out-of-scope target is mechanically denied before any network call
    const res4 = await httpProbe.run({ url: 'https://out-of-scope.example.com/' }, ctx);
    assert.equal(res4.ok, false);
    assert.equal(res4.error?.code, 'scope_denied');
  } finally {
    setOfflineMode(false);
    resetEgressPolicyForTests();
    setEgressPolicy({ mode: 'observe', allow: [] });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(ws, { recursive: true, force: true });
  }
});

test('ops_dispatch: offline auditor dispatches cleanly without allow-network (filters osv_query)', async () => {
  const ws = tmpWs();
  const runtime = new OpsRuntime();
  try {
    const engStore = new EngagementStore(ws);
    const eng = engStore.start({ objective: 'Offline code audit', scope: '/srv/app', successCriteria: 'findings' });
    engStore.close();
    const deps = runtime.deps();
    const graphTool = makeOpsGraphTool(deps);
    let spawned = false;
    const fakeAgent: Tool<unknown> = {
      name: 'agent', description: 'fake', risk: 'exec', inputSchema: { parse: (x: unknown) => x } as never,
      async run() {
        spawned = true;
        return { ok: true, summary: 'started', data: { jobId: 'job-offline-auditor-1' }, meta: { tool: 'agent', durationMs: 1, risk: 'exec' } };
      },
    };
    const dispatch = makeOpsDispatchTool(deps, () => fakeAgent);
    const ctx = makeCtx(ws);
    const started = await dispatch.run({ action: 'start_run', engagement_id: eng.id, objective: 'Offline audit' }, ctx);
    assert.equal(started.ok, true, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    const planned = await graphTool.run({ action: 'plan_intent', run_id: runId, archetype: 'auditor', prompt: 'scan secrets & SAST', targets: ['/srv/app'] }, ctx);
    assert.equal(planned.ok, true, planned.error?.message);
    const res = await dispatch.run({ action: 'claim_and_spawn', run_id: runId }, ctx);
    assert.equal(res.ok, true, res.error?.message);
    assert.equal(spawned, true, 'offline auditor must dispatch instead of failing on osv_query');
  } finally {
    runtime.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

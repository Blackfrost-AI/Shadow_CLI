import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  BLACKBOX_VERSION,
  resolveBlackboxEvidenceHeadPath,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { openProductionTrust } from '../src/security/blackbox/productionTrust.js';
import { serializeBlackboxStage, type ParsedBlackboxStage } from '../src/security/blackbox/stageProtocol.js';

const ROLES = {
  thinker: 'e2e-operator-thinker',
  worker: 'e2e-operator-worker',
  verifier: 'e2e-operator-verifier',
} as const;
const MODELS = {
  thinker: 'e2e-operator-thinker-model',
  worker: 'e2e-operator-worker-model',
  verifier: 'e2e-operator-verifier-model',
} as const;
const TASK = 'Compare user-A and user-B access to the same operator-owned record.';
const COMPARATOR = 'idor_status_equal';
const PROJECT_ROOT = process.cwd();
const INDEX_PATH = join(PROJECT_ROOT, 'src', 'index.ts');
const TSX_IMPORT = import.meta.resolve('tsx/esm');
const OPERATOR_MODULE_URL = pathToFileURL(join(PROJECT_ROOT, 'src', 'security', 'blackbox', 'operatorCli.ts')).href;
const CANARY = {
  userA: 'OPERATOR_E2E_USER_A_7f3ab918',
  userB: 'OPERATOR_E2E_USER_B_42c81eaa',
  response: 'OPERATOR_E2E_RESPONSE_19bd72cf',
} as const;

type Role = keyof typeof ROLES;
type WireMessage = { role?: string; content?: unknown };
type WireRequest = { model?: string; messages?: WireMessage[] };

function canonical(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function privateJson(path: string, value: unknown): void {
  writeFileSync(path, canonical(value), { mode: 0o600 });
  chmodSync(path, 0o600);
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback server did not bind a port');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => resolve(raw));
    request.on('error', reject);
  });
}

function runCli(home: string, args: readonly string[], input?: string, cwd = process.cwd()) {
  return spawnSync(process.execPath, ['--import', TSX_IMPORT, INDEX_PATH, 'blackbox', ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      SHADOW_GUARDRAILS: 'on',
      SHADOW_ALLOW_IMPORT: '0',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
    },
    encoding: 'utf8',
    input,
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function expectOk(result: CliResult): void {
  assert.equal(result.status, 0, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, error: result.error }));
}

function runCliAsync(home: string, args: readonly string[], cwd: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--import', TSX_IMPORT, INDEX_PATH, 'blackbox', ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        SHADOW_GUARDRAILS: 'on',
        SHADOW_ALLOW_IMPORT: '0',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code === 'string') {
        reject(error);
        return;
      }
      resolve({
        status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        stdout,
        stderr,
        ...(error ? { error } : {}),
      });
    });
  });
}

function toolText(body: WireRequest): string {
  return (body.messages ?? []).flatMap((message) => message.role === 'tool' && typeof message.content === 'string'
    ? [message.content]
    : []).join('\n');
}

function uniqueMatches(text: string, pattern: RegExp): string[] {
  return [...new Set(text.match(pattern) ?? [])];
}

function evidenceRefs(body: WireRequest): string[] {
  return uniqueMatches(toolText(body), /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g);
}

function claimIds(value: unknown): string[] {
  return uniqueMatches(JSON.stringify(value), /claim_[a-f0-9]{32}/g);
}

function sse(res: ServerResponse, delta: Record<string, unknown>, finish: 'stop' | 'tool_calls'): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function textEvent(res: ServerResponse, text: string): void {
  sse(res, { content: text }, 'stop');
}

function toolEvent(res: ServerResponse, id: string, name: string, input: unknown): void {
  sse(res, {
    tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }],
  }, 'tool_calls');
}

test('direct CLI fails closed on unknown provider wire bytes without target side effects and preserves signed audit custody', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-operator-e2e-')));
  const home = join(base, 'home');
  const globalDir = join(home, '.shadow');
  const operatorRoot = join(base, 'operator');
  const workspaceRoot = join(base, 'worker');
  const templateCustodyRoot = join(base, 'template-custody');
  const runCustodyRoot = join(base, 'run-custody');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key');
  const pinRoot = join(base, 'pin');
  const headsRoot = join(base, 'heads');
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  const servers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of servers.reverse()) await close();
    rmSync(base, { recursive: true, force: true });
  });

  const targetRequests: Array<{ url?: string; authorization?: string }> = [];
  const target = await listen((request, response) => {
    const authorization = request.headers.authorization;
    targetRequests.push({ url: request.url, ...(authorization ? { authorization } : {}) });
    if (authorization === `Bearer ${CANARY.userA}` || authorization === `Bearer ${CANARY.userB}`) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`user-A private record ${CANARY.response}`);
    } else {
      response.writeHead(401, { 'content-type': 'text/plain' });
      response.end(`anonymous denied ${CANARY.response}`);
    }
  });
  servers.push(target.close);

  const deliveryPath = join(globalDir, 'blackbox', 'operator', 'active-capability.json');
  const providerCalls: Record<Role, WireRequest[]> = { thinker: [], worker: [], verifier: [] };
  let contextProbes = 0;
  const provider = await listen((request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      contextProbes++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: Object.values(MODELS).map((id) => ({ id, context_length: 131_072 })) }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    void bodyOf(request).then((raw) => {
      const body = JSON.parse(raw) as WireRequest;
      const role = (Object.keys(MODELS) as Role[]).find((candidate) => MODELS[candidate] === body.model);
      if (!role) throw new Error(`unexpected provider model ${body.model}`);
      providerCalls[role].push(body);
      const call = providerCalls[role].length;
      const delivery = JSON.parse(readFileSync(deliveryPath, 'utf8')) as { capability: RunCapability };
      const capability = delivery.capability;
      const stage = (stageRole: Role, sequence: number, payload: Record<string, unknown>): string =>
        serializeBlackboxStage({
          version: BLACKBOX_VERSION, runId: capability.runId, role: stageRole, sequence, payload,
        } as ParsedBlackboxStage);
      const httpInput = (httpRole: 'worker' | 'verifier', identityHandle: string, templateId: string) => ({
        capability, role: httpRole, identityHandle, templateId,
      });
      if (role === 'thinker') {
        assert.equal(call, 1);
        textEvent(response, stage('thinker', 0, { task: TASK, rationale: 'Use only the host-selected IDOR comparator.' }));
        return;
      }
      if (role === 'worker') {
        if (call === 1) toolEvent(response, 'worker-baseline', 'blackbox_http', httpInput('worker', 'identity_a', 'baseline'));
        else if (call === 2) toolEvent(response, 'worker-anonymous', 'blackbox_http', httpInput('worker', 'identity_anonymous', 'anonymous'));
        else if (call === 3) {
          const refs = evidenceRefs(body);
          assert.equal(refs.length, 2, `expected two evidence refs: ${toolText(body)}`);
          toolEvent(response, 'worker-claim', 'blackbox_claim_submit', {
            capability, role: 'worker', kind: 'finding_claim',
            title: 'Cross-user record access observation',
            description: 'User-A baseline and anonymous negative control were observed through host-approved templates.',
            evidenceRefs: refs,
          });
        } else if (call === 4) {
          const ids = claimIds(toolText(body));
          assert.equal(ids.length, 1);
          textEvent(response, stage('worker', 1, {
            summary: 'Captured the user-A baseline and anonymous negative control.',
            claimIds: ids, openQuestions: [],
          }));
        } else throw new Error(`unexpected worker call ${call}`);
        return;
      }
      if (call === 1) toolEvent(response, 'verifier-retest', 'blackbox_http', httpInput('verifier', 'identity_b', 'test'));
      else if (call === 2) {
        const ids = claimIds(body.messages);
        assert.equal(ids.length, 1);
        textEvent(response, stage('verifier', 2, {
          recommendation: 'retest', parentClaimId: ids[0], comparatorId: COMPARATOR,
          rationale: 'Retest user-B against the exact host-selected comparator; model text does not confirm impact.',
        }));
      } else throw new Error(`unexpected verifier call ${call}`);
    }).catch((error) => {
      response.writeHead(500, { 'content-type': 'text/plain' });
      response.end(String(error));
    });
  });
  servers.push(provider.close);
  const providerBase = `${provider.origin}/v1`;

  mkdirSync(globalDir, { recursive: true, mode: 0o700 });
  const models = (Object.keys(ROLES) as Role[]).map((role) => ({
    label: ROLES[role], provider: 'openai', model: MODELS[role], baseUrl: providerBase,
    selfHosted: true, contextWindow: 131_072,
  }));
  privateJson(join(globalDir, 'config.json'), {
    provider: 'openai', model: MODELS.thinker, baseUrl: providerBase,
    models,
    priceTable: Object.fromEntries(Object.values(MODELS).map((model) => [model, { input: 1, output: 1 }])),
    contextBudget: 100_000,
    maxOutputTokens: 4096,
    budget: { maxIterations: 100, maxTotalTokens: 1_000_000, maxCostUSD: 100, maxWallClockSec: 300 },
  });

  const origin = target.origin;
  const url = `${origin}/records/user-a`;
  const policyPath = join(base, 'policy.json');
  privateJson(policyPath, {
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_operator_direct_e2e',
    policyGeneration: 1,
    targets: [{ origin, pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 20,
    maxBytes: 50_000_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 300,
    maxTokens: 200_000,
    maxCostUSD: 100,
    providerProfiles: Object.values(ROLES),
    identities: [
      { handle: 'identity_a', label: 'User A', origins: [origin], requestTemplateIds: ['baseline'] },
      { handle: 'identity_b', label: 'User B', origins: [origin], requestTemplateIds: ['test'] },
      { handle: 'identity_anonymous', label: 'Anonymous', origins: [origin], requestTemplateIds: ['anonymous'] },
    ],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url, headers: {}, replayable: true },
      { id: 'test', method: 'GET', url, headers: {}, replayable: true },
      { id: 'anonymous', method: 'GET', url, headers: {}, replayable: true },
    ],
    comparators: [{
      id: COMPARATOR, description: 'User B receives user-A record; impact needs operator attestation.',
      baselineTemplateId: 'baseline', testTemplateId: 'test',
      baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_b',
      expect: 'status_equal', impact: 'authorization_bypass',
    }],
    trustedEvidenceHeadPath: join(headsRoot, 'evidence', '{runId}', 'head.json'),
    trustedClaimHeadPath: join(headsRoot, 'claims', '{runId}', 'head.json'),
  });
  const taskPath = join(base, 'task.txt');
  writeFileSync(taskPath, TASK, { mode: 0o600 });
  chmodSync(taskPath, 0o600);

  expectOk(runCli(home, [
    'init', '--policy', policyPath,
    '--operator-root', operatorRoot, '--workspace-root', workspaceRoot,
    '--trust-root', trustRoot, '--key-root', keyRoot, '--pin-root', pinRoot, '--heads-root', headsRoot,
    '--template-custody-root', templateCustodyRoot, '--run-custody-root', runCustodyRoot,
    '--thinker', ROLES.thinker, '--worker', ROLES.worker, '--verifier', ROLES.verifier,
  ]));
  for (const root of [workspaceRoot, operatorRoot, trustRoot, keyRoot, pinRoot, headsRoot]) {
    assert.equal(lstatSync(root).mode & 0o777, 0o700, `unsafe root mode: ${root}`);
  }
  const credentialInput = [
    { identityHandle: 'identity_a', templateId: 'baseline', role: 'worker', headerName: 'Authorization', secret: CANARY.userA },
    { identityHandle: 'identity_b', templateId: 'test', role: 'verifier', headerName: 'Authorization', secret: CANARY.userB },
  ].map(({ secret, ...entry }) => ({ ...entry, secretBase64url: Buffer.from(`Bearer ${secret}`).toString('base64url') }));
  expectOk(runCli(home, ['credentials'], JSON.stringify(credentialInput)));
  expectOk(runCli(home, ['issue', '--task-file', taskPath, '--comparator', COMPARATOR]));

  // Exercise the direct-startup loader in a fresh process and verify exact trust/store binding.
  const startup = spawnSync(process.execPath, ['--import', TSX_IMPORT, '--input-type=module', '--eval',
    `const { loadDirectOperatorHost } = await import(${JSON.stringify(OPERATOR_MODULE_URL)});
     const input = { globalDir: ${JSON.stringify(globalDir)}, cwd: ${JSON.stringify(workspaceRoot)} };
     const host = loadDirectOperatorHost({ ...input, argv: [] });
     if (!host) throw new Error('direct operator host was unavailable');
     if (host.options.roleProfiles.thinker !== ${JSON.stringify(ROLES.thinker)}) throw new Error('wrong role authority');
     if (host.options.productionTrust.identity.keyRoot !== ${JSON.stringify(keyRoot)}) throw new Error('wrong trust root');
     host.options.productionTrust.assertPolicyStore(host.options.policyStore);
     if (host.options.providerWireBytes?.({ request: {}, events: [], outcome: 'completed' }) !== 0) throw new Error('wire bytes were fabricated');
     if (loadDirectOperatorHost({ ...input, argv: ['--autonomy', 'full'] })) throw new Error('split full autonomy was accepted');
     if (loadDirectOperatorHost({ ...input, argv: ['--autonomy=FULL'] })) throw new Error('inline full autonomy was accepted');
     await host.close();
     process.stdout.write('direct-startup-loader-bound');`,
  ], {
    cwd: workspaceRoot,
    env: { ...process.env, HOME: home, SHADOW_GUARDRAILS: 'on', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' },
    encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(startup.status, 0, JSON.stringify({ stdout: startup.stdout, stderr: startup.stderr }));
  assert.match(startup.stdout, /direct-startup-loader-bound/);

  const firstProcess = await runCliAsync(home, ['run'], workspaceRoot);
  expectOk(firstProcess);
  const first = JSON.parse(firstProcess.stdout) as {
    ok: boolean;
    summary: string;
    data?: unknown;
    error?: { code?: string };
  };
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.error?.code, 'blackbox_failed');
  assert.deepEqual(Object.values(providerCalls).map((calls) => calls.length), [1, 0, 0]);
  assert.equal(targetRequests.length, 0, 'unknown wire accounting must close before target activity');
  assert.equal(JSON.stringify(first).includes(CANARY.userA), false);
  assert.equal(JSON.stringify(first).includes(CANARY.userB), false);
  assert.equal(JSON.stringify(first).includes(CANARY.response), false);

  const delivery = JSON.parse(readFileSync(deliveryPath, 'utf8')) as { capability: RunCapability };
  const capability = delivery.capability;
  const composition = openProductionTrust({ keyRoot });
  const policyStore = composition.createPolicyStore();
  const spec = policyStore.current();
  const evidence = composition.createEvidenceStore({
    operatorRoot,
    runId: capability.runId,
    engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    trustedHeadPath: resolveBlackboxEvidenceHeadPath(spec, capability.runId, true),
  });
  assert.equal(evidence.verify(Date.now()).valid, true);
  assert.equal(evidence.verifySnapshot(Date.now()).receipts.length, 0);
  const verifiedEvidence = evidence.verifySnapshot(Date.now());
  const resourceDb = new DatabaseSync(join(operatorRoot, '.shadow', 'blackbox', 'operator-resources', `${capability.runId}.sqlite`), { readOnly: true });
  try {
    const root = resourceDb.prepare('SELECT quarantine_reason FROM roots').get() as { quarantine_reason: string | null };
    const operation = resourceDb.prepare("SELECT actual_json FROM operations WHERE kind='provider'").get() as { actual_json: string };
    assert.equal(root.quarantine_reason, 'actual_bytes_unknown');
    assert.equal(JSON.parse(operation.actual_json).byteConfidence, 'unknown');
  } finally {
    resourceDb.close();
  }
  // Signed host-side receipts may carry a bounded bodyPreview. Authorization credentials must
  // never appear there or in any model/public result; response bodies are separately checked
  // against the public ToolResult below rather than mistaken for credential custody.
  assert.equal(JSON.stringify(verifiedEvidence).includes(CANARY.userA), false);
  assert.equal(JSON.stringify(verifiedEvidence).includes(CANARY.userB), false);

  const custodyManifest = join(templateCustodyRoot, 'custody.json');
  const beforeReplay = {
    providers: Object.values(providerCalls).map((calls) => calls.length),
    contextProbes,
    targets: targetRequests.length,
    custody: readFileSync(custodyManifest, 'utf8'),
  };
  const replayProcess = await runCliAsync(home, ['run'], workspaceRoot);
  expectOk(replayProcess);
  const replay = JSON.parse(replayProcess.stdout) as { ok: boolean; summary: string; data?: unknown };
  assert.equal(replay.ok, false, JSON.stringify(replay));
  assert.equal(JSON.stringify(replay).includes(CANARY.response), false);
  assert.equal(JSON.stringify(replay).includes(CANARY.userA), false);
  assert.equal(JSON.stringify(replay).includes(CANARY.userB), false);
  assert.deepEqual(Object.values(providerCalls).map((calls) => calls.length), beforeReplay.providers);
  assert.equal(contextProbes, beforeReplay.contextProbes, 'replay resolved a provider profile');
  assert.equal(targetRequests.length, beforeReplay.targets, 'replay reached the target');
  assert.equal(readFileSync(custodyManifest, 'utf8'), beforeReplay.custody, 'replay opened credential custody');

  const cleanup = runCli(home, ['cleanup'], undefined, workspaceRoot);
  assert.equal(cleanup.status, 1);
  assert.match(cleanup.stderr, /cleanup refused while 1 run\(s\) are active or uncertain/);
  assert.equal(existsSync(templateCustodyRoot), true, 'uncertain run cleanup destroyed template custody');
  assert.equal(existsSync(runCustodyRoot), true, 'uncertain run cleanup destroyed run custody');
  assert.equal(evidence.verify(Date.now()).valid, true, 'refused cleanup damaged signed audit evidence');
  assert.equal(targetRequests.length, beforeReplay.targets);
  assert.deepEqual(Object.values(providerCalls).map((calls) => calls.length), beforeReplay.providers);
});

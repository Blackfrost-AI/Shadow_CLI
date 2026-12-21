import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { makeConductorDispatcher } from '../src/agent/conductorDispatcher.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import { parseConductorCommandInput } from '../src/app/teamTurn.js';
import type { RunCapability } from '../src/security/blackbox/contract.js';
import type { Tool, ToolContext, ToolResult } from '../src/tools/types.js';
import { ok } from '../src/tools/types.js';

const ctx = { workspaceRoot: '/unused', signal: new AbortController().signal, dryRun: false, log: () => {} } as ToolContext;
const capability: RunCapability = {
  version: 'blackbox-v1', runId: `run_${'a'.repeat(32)}`, engagementId: 'engagement_test',
  policyGeneration: 1, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
  issuedAt: 1, expiresAt: 9_999_999_999_999, maxDepth: 0, publicKeyId: 'key', signature: 'aa',
};

function legacyFixture() {
  const calls: ConductorInput[] = [];
  const legacy = {
    name: 'conductor', description: 'legacy', risk: 'read', inputSchema: z.any(),
    run: async (input: ConductorInput): Promise<ToolResult<ConductorResult>> => {
      calls.push(input);
      return ok('conductor', 'read', 0, 'legacy', {} as ConductorResult);
    },
  } as Tool<ConductorInput, ConductorResult>;
  return { legacy, calls };
}

const blackboxEnvelope = () => ({
  version: 'blackbox-v1', capability, task: 'audit the host projection', comparatorIds: ['cmp'],
});

test('TUI raw blackbox input reaches only the injected host handler', async () => {
  const envelope = blackboxEnvelope();
  const input = parseConductorCommandInput(`--json ${JSON.stringify(envelope)}`);
  assert.deepEqual(input, envelope);
  const { legacy, calls } = legacyFixture();
  let received: unknown;
  const dispatcher = makeConductorDispatcher({
    legacy,
    blackbox: async (raw) => {
      received = raw;
      return ok('conductor', 'read', 0, 'hardened', { executionStatus: 'completed' });
    },
  });
  const result = await dispatcher.run(input, ctx);
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.summary, 'hardened');
  assert.deepEqual(received, envelope);
  assert.equal(calls.length, 0);
});

test('TUI explicit blackbox without a host returns blackbox_unavailable and never falls back', async () => {
  const input = parseConductorCommandInput(`--json ${JSON.stringify(blackboxEnvelope())}`);
  const { legacy, calls } = legacyFixture();
  const result = await makeConductorDispatcher({ legacy }).run(input, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'blackbox_unavailable');
  assert.equal(calls.length, 0);
});

test('versionless and explicit legacy-v1 retain legacy parsing and dispatch', async () => {
  const versionless = parseConductorCommandInput('--json {"prompt":"one","unknown":"stripped"}');
  const explicit = parseConductorCommandInput('--json {"version":"legacy-v1","prompt":"two"}');
  assert.equal('version' in versionless, false);
  assert.equal((versionless as ConductorInput).maxRounds, 2);
  assert.equal('unknown' in versionless, false);
  assert.deepEqual(explicit, { version: 'legacy-v1', prompt: 'two' });
  const { legacy, calls } = legacyFixture();
  const dispatcher = makeConductorDispatcher({ legacy });
  assert.equal((await dispatcher.run(versionless, ctx)).ok, true);
  assert.equal((await dispatcher.run(explicit, ctx)).ok, true);
  assert.deepEqual(calls.map((input) => input.prompt), ['one', 'two']);
  assert.equal(calls.every((input) => !('version' in input)), true);
});

test('every explicit version bypasses legacy TUI parsing, including invalid versions', async () => {
  for (const version of ['blackbox', 'v2', null, '', 42]) {
    const envelope = { version, prompt: { raw: true } };
    const input = parseConductorCommandInput(`--json ${JSON.stringify(envelope)}`);
    assert.deepEqual(input, envelope);
    const { legacy, calls } = legacyFixture();
    const result = await makeConductorDispatcher({ legacy }).run(input, ctx);
    assert.equal(result.ok, false);
    assert.equal(calls.length, 0);
  }
});

test('terminal registration composes the raw dispatcher with the injectable host seam', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(source, /makeConductorDispatcher\(\{\s*legacy: legacyConductor,\s*\.\.\.\(host\.blackbox \? \{ blackbox: host\.blackbox \} : \{\}\),\s*\}\)/);
  assert.match(source, /conductor\.inputSchema = terminalConductorInputSchema/);
  assert.match(source, /version: z\.unknown\(\)\.optional\(\)/);
  assert.doesNotMatch(source, /new BlackboxRuntime/);
});

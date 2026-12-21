import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { makeConductorDispatcher } from '../src/agent/conductorDispatcher.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import type { Tool, ToolContext, ToolResult } from '../src/tools/types.js';
import { ok } from '../src/tools/types.js';
import type { RunCapability } from '../src/security/blackbox/contract.js';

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

test('versionless and explicit legacy calls use legacy without a version field leak', async () => {
  const { legacy, calls } = legacyFixture();
  const dispatcher = makeConductorDispatcher({ legacy });
  const first = await dispatcher.run({ prompt: 'one' }, ctx);
  const second = await dispatcher.run({ version: 'legacy-v1', prompt: 'two' }, ctx);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(calls.map((input) => input.prompt), ['one', 'two']);
  assert.equal('version' in calls[0]!, false);
  assert.equal('version' in calls[1]!, false);
});

test('unknown and ambiguous versions fail before legacy parsing or invocation', async () => {
  const { legacy, calls } = legacyFixture();
  const dispatcher = makeConductorDispatcher({ legacy });
  for (const version of ['blackbox', 'v2', null, '', 42]) {
    const result = await dispatcher.run({ version, prompt: 'not legacy' }, ctx);
    assert.equal(result.ok, false);
  }
  assert.equal(calls.length, 0);
});

test('explicit blackbox without a host handler never falls back to legacy', async () => {
  const { legacy, calls } = legacyFixture();
  const dispatcher = makeConductorDispatcher({ legacy });
  const result = await dispatcher.run({ version: 'blackbox-v1', capability, task: 'task', comparatorIds: ['cmp'] }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'blackbox_unavailable');
  assert.equal(calls.length, 0);
});

test('blackbox handler errors and invalid hardened input never invoke legacy', async () => {
  const { legacy, calls } = legacyFixture();
  let hardenedCalls = 0;
  const dispatcher = makeConductorDispatcher({
    legacy,
    blackbox: async () => { hardenedCalls++; throw new Error('hardened failure'); },
  });
  const failed = await dispatcher.run({ version: 'blackbox-v1', capability, task: 'task', comparatorIds: ['cmp'] }, ctx);
  assert.equal(failed.ok, false);
  assert.equal(failed.error?.code, 'blackbox_failed');
  const invalid = await dispatcher.run({ version: 'blackbox-v1', task: 'missing capability' }, ctx);
  assert.equal(invalid.ok, false);
  assert.equal(hardenedCalls, 1);
  assert.equal(calls.length, 0);
});

test('hardened dry-run never invokes the runtime handler or legacy fallback', async () => {
  const { legacy, calls } = legacyFixture();
  let hardenedCalls = 0;
  const dispatcher = makeConductorDispatcher({
    legacy,
    blackbox: async () => { hardenedCalls++; return ok('conductor', 'read', 0, 'unexpected', {}); },
  });
  const result = await dispatcher.run(
    { version: 'blackbox-v1', capability, task: 'task', comparatorIds: ['cmp'] },
    { ...ctx, dryRun: true },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'dry_run_denied');
  assert.equal(hardenedCalls, 0);
  assert.equal(calls.length, 0);
});

test('a valid hardened call reaches only the hardened handler', async () => {
  const { legacy, calls } = legacyFixture();
  let received: unknown;
  const dispatcher = makeConductorDispatcher({
    legacy,
    blackbox: async (input) => {
      received = input;
      return ok('conductor', 'read', 0, 'hardened', { executionStatus: 'completed' });
    },
  });
  const result = await dispatcher.run({ version: 'blackbox-v1', capability, task: 'task', comparatorIds: ['cmp'] }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'hardened');
  assert.equal((received as { capability: RunCapability }).capability.runId, capability.runId);
  assert.equal(calls.length, 0);
});

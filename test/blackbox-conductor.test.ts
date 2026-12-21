import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBlackboxConductor } from '../src/agent/blackboxConductor.js';
import { makeBlackboxFixture } from './blackbox-runtime.test.js';
import type { ProviderEvent } from '../src/provider/provider.js';
import { serializeBlackboxStage } from '../src/security/blackbox/stageProtocol.js';

const findingId = `finding_${'1'.repeat(32)}`;

test('real-loop conductor separates completed execution from host verification and enforces exact role registries', async (t) => {
  const fixture = await makeBlackboxFixture();
  t.after(fixture.close);
  const result = await runBlackboxConductor(fixture.runtime, { task: 'Operator task', comparatorIds: ['cmp_host'] });

  assert.equal(result.executionStatus, 'completed', JSON.stringify(result.denials));
  assert.equal(result.verificationStatus, 'observation_reproduced', 'The model refute opinion must not override the reproduced host comparator.');
  assert.equal(result.evidenceHead?.receiptCount, 3);
  assert.equal(fixture.fetches(), 3);
  assert.equal(fixture.providers.verifier.calls.length, 2, 'verifier performs an independent real-loop retest');
  assert.deepEqual(result.roster.map((entry) => entry.providerProfile), ['thinker-approved', 'worker-approved', 'verifier-approved']);
  assert.equal(result.roster.some((entry) => entry.providerProfile === 'model-cannot-route-this'), false);

  const expected = {
    thinker: ['blackbox_evidence_projection'],
    worker: ['blackbox_http', 'blackbox_claim_submit'],
    verifier: ['blackbox_http', 'blackbox_evidence_read'],
  } as const;
  for (const role of ['thinker', 'worker', 'verifier'] as const) {
    assert.ok(fixture.providers[role].calls.length > 0, `${role} used a real AgentLoop provider`);
    for (const request of fixture.providers[role].calls) {
      assert.deepEqual(request.tools.map((tool) => tool.name).sort(), [...expected[role]].sort());
      assert.equal(request.tools.some((tool) => /shell|source|web|mcp|agent|read_file|grep|glob/.test(tool.name)), false);
      assert.equal(JSON.stringify(request.messages).includes('"receipts":['), false, 'raw broker data is not appended outside summaryOnly projections');
    }
  }
  assert.equal(result.resourceUsage.costConfidence, 'known');
  assert.ok(result.resourceUsage.requests >= 8, 'provider attempts and HTTP hops are both settled');
});

test('denied cross-role tool call causes no target traffic and no provider failover', async (t) => {
  let workerCalls = 0;
  const fixture = await makeBlackboxFixture({
    scripts: {
      worker: (request) => {
        workerCalls++;
        if (workerCalls === 1) {
          return [
            { type: 'tool_call', call: { id: 'forbidden-shell', name: 'run_shell', input: { command: 'echo should-not-run' } } },
            { type: 'usage', inputTokens: 2, outputTokens: 1 },
            { type: 'done', stopReason: 'tool_use' },
          ];
        }
        const stage = serializeBlackboxStage({ version: 'blackbox-v1', runId: fixtureCapability(request), role: 'worker', sequence: 1, payload: { summary: 'unexpected retry', claimIds: [], openQuestions: [] } });
        return [{ type: 'text', delta: stage }, { type: 'done', stopReason: 'end_turn' }];
      },
    },
  });
  t.after(fixture.close);
  const result = await runBlackboxConductor(fixture.runtime, { task: 'Operator task', comparatorIds: ['cmp_host'] });
  assert.equal(result.executionStatus, 'denied');
  assert.equal(result.verificationStatus, 'not_requested');
  assert.equal(workerCalls, 1, 'denial aborts the stage instead of retrying or failing over');
  assert.equal(fixture.providers.verifier.calls.length, 0);
  assert.equal(fixture.fetches(), 0);
});

function fixtureCapability(request: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }): string {
  const text = JSON.stringify(request.messages);
  const match = text.match(/run_[a-f0-9]{32}/);
  assert.ok(match, 'host capability reached the real provider request');
  return match[0];
}

test('malformed verifier output cannot advance verification', async (t) => {
  const fixture = await makeBlackboxFixture({
    scripts: {
      verifier: (): ProviderEvent[] => [{ type: 'text', delta: '{"verificationStatus":"security_impact_verified"}' }, { type: 'done', stopReason: 'end_turn' }],
    },
  });
  t.after(fixture.close);
  const result = await runBlackboxConductor(fixture.runtime, { task: 'Operator task', comparatorIds: ['cmp_host'] });
  assert.equal(result.executionStatus, 'denied');
  assert.equal(result.verificationStatus, 'not_requested');
  assert.notEqual(result.verificationStatus, 'security_impact_verified');
  assert.equal(findingId.length, 40);
});

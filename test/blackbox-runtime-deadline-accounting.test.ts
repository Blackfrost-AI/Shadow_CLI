import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Budget } from '../src/agent/budget.js';
import { estimateTokensFromMessages, type Provider, type ProviderEvent } from '../src/provider/provider.js';
import { zeroUsage } from '../src/security/blackbox/resources.js';
import type { BlackboxProviderActualUsage, BlackboxRuntimeOptions } from '../src/security/blackbox/runtime.js';
import { serializeBlackboxStage } from '../src/security/blackbox/stageProtocol.js';
import { makeBlackboxFixture } from './blackbox-runtime.test.js';

class PendingStreamProvider implements Provider {
  readonly name = 'pending-stream';
  readonly allowAutomaticFallback = false;
  signal: AbortSignal | undefined;
  returnCalled = false;
  readonly secondNextStarted: Promise<void>;
  private markSecondNextStarted!: () => void;
  private releaseSecondNext!: () => void;

  constructor() {
    this.secondNextStarted = new Promise((resolve) => { this.markSecondNextStarted = resolve; });
  }

  releasePendingUsage(): void { this.releaseSecondNext(); }

  send(request: Parameters<Provider['send']>[0]): AsyncIterable<ProviderEvent> {
    this.signal = request.signal;
    let calls = 0;
    const iterator: AsyncIterator<ProviderEvent> = {
      next: () => {
        calls++;
        if (calls === 1) return Promise.resolve({ done: false, value: { type: 'usage', inputTokens: 2, outputTokens: 1 } });
        if (calls === 2) {
          this.markSecondNextStarted();
          return new Promise((resolve) => {
            this.releaseSecondNext = () => resolve({ done: false, value: { type: 'usage', inputTokens: 50, outputTokens: 50 } });
          });
        }
        return new Promise(() => {});
      },
      return: () => {
        this.returnCalled = true;
        return Promise.resolve({ done: true, value: undefined });
      },
    };
    return { [Symbol.asyncIterator]: () => iterator };
  }

  estimateTokens(messages: Parameters<Provider['estimateTokens']>[0]): number { return estimateTokensFromMessages(messages); }
}

test('capability expiry aborts an in-flight provider stream and settles cancelled usage conservatively', async (t) => {
  let clock = 0;
  const pending = new PendingStreamProvider();
  const fixture = await makeBlackboxFixture({
    configure: (current) => {
      clock = current.capability.issuedAt;
      const resolveProfile = current.resolveProfile;
      return {
        ...current,
        now: () => clock,
        resolveProfile: async (reference, role) => {
          const profile = await resolveProfile(reference, role);
          return role === 'thinker' ? { ...profile, client: pending } : profile;
        },
      };
    },
  });
  t.after(fixture.close);
  const running = fixture.runtime.runStage('thinker', 0, { task: 'host task' });
  const rejection = assert.rejects(running, (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'run_deadline_exceeded');
    return true;
  });
  await pending.secondNextStarted;
  clock = fixture.capability.expiresAt;
  pending.releasePendingUsage();
  await rejection;
  assert.equal(pending.signal?.aborted, true);
  assert.equal(pending.returnCalled, true);
  const root = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.root;
  const snapshot = fixture.resources.snapshot(root);
  assert.equal(snapshot.settled.outputTokens, 2048n, 'late usage cannot make partial actuals look complete');
  assert.equal(snapshot.settled.costConfidence, 'unknown');
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
});

test('deadline is reauthorized between AgentLoop iterations', async (t) => {
  let clock = 0;
  let calls = 0;
  let estimates = 0;
  const fixture = await makeBlackboxFixture({
    configure: (current) => {
      clock = current.capability.issuedAt;
      const submitClaim = current.data.submitClaim.bind(current.data);
      const estimate = current.accounting.estimate.bind(current.accounting);
      return {
        ...current,
        now: () => clock,
        accounting: {
          ...current.accounting,
          estimate: (input) => { estimates++; return estimate(input); },
        },
        data: {
          ...current.data,
          submitClaim: async (input, binding) => {
            const recorded = await submitClaim(input, binding);
            clock = current.capability.expiresAt;
            return recorded;
          },
        },
      };
    },
    scripts: {
      worker: () => {
        calls++;
        return [
          { type: 'tool_call', call: { id: 'claim', name: 'blackbox_claim_submit', input: {
            capability: fixture.capability, role: 'worker', kind: 'finding_claim', findingId: `finding_${'1'.repeat(32)}`,
            title: 'finding', description: 'description', receiptIds: [],
          } } },
          { type: 'usage', inputTokens: 2, outputTokens: 1 },
          { type: 'done', stopReason: 'tool_use' },
        ];
      },
    },
  });
  t.after(fixture.close);
  await assert.rejects(fixture.runtime.runStage('worker', 1, { task: 'host task' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'run_deadline_exceeded');
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(fixture.providers.worker.calls.length, 1);
  assert.equal(estimates, 1, 'the loop boundary fires before another provider guard/estimate');
});

test('failed dispatch without a usage event uses maxOutputTokens and unknown cost quarantine', async (t) => {
  let actualInput: Parameters<BlackboxRuntimeOptions['accounting']['actual']>[0] | undefined;
  const fixture = await makeBlackboxFixture({
    configure: (current) => ({
      ...current,
      accounting: {
        ...current.accounting,
        actual: (input) => {
          actualInput = input;
          return { ...zeroUsage(), requests: 1n, costConfidence: 'known' };
        },
      },
    }),
    scripts: { thinker: () => [{ type: 'error', recoverable: false, code: 'provider_failed', message: 'failed' }] },
  });
  t.after(fixture.close);
  await assert.rejects(fixture.runtime.runStage('thinker', 0, { task: 'host task' }));
  assert.equal(actualInput?.observed.usageReported, false);
  const root = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.root;
  const snapshot = fixture.resources.snapshot(root);
  assert.equal(snapshot.settled.outputTokens, 2048n);
  assert.equal(snapshot.settled.costConfidence, 'unknown');
  assert.match(snapshot.quarantineReason ?? '', /actual_cost_unknown/);
});

test('cache and reasoning usage retain their axes and accrue cache-inclusive cost to the original root', async (t) => {
  const rootBudget = new Budget({ maxIterations: 0 }, 'root', {}, Date.now());
  let observedReasoning: number | undefined;
  const fixture = await makeBlackboxFixture({
    configure: (current) => ({
      ...current,
      rootBudget,
      accounting: {
        ...current.accounting,
        actual: ({ observed, dispatched }): BlackboxProviderActualUsage => {
          observedReasoning = observed.reasoningTokens;
          return {
            ...zeroUsage(),
            inputTokens: BigInt(observed.inputTokens ?? 0),
            outputTokens: BigInt(observed.outputTokens ?? 0),
            requests: dispatched ? 1n : 0n,
            costMicros: 2n,
            cacheReadCostMicros: 3n,
            cacheWriteCostMicros: 5n,
          };
        },
      },
    }),
    scripts: {
      thinker: (request) => {
        const envelope = serializeBlackboxStage({
          version: 'blackbox-v1', runId: fixture.capability.runId, role: 'thinker', sequence: 0,
          payload: { task: 'host task', providerProfile: 'model-cannot-route-this' },
        });
        void request;
        return [
          { type: 'text', delta: envelope },
          { type: 'usage', inputTokens: 2, outputTokens: 7, cacheReadTokens: 11, cacheWriteTokens: 13, reasoningTokens: 4 },
          { type: 'done', stopReason: 'end_turn' },
        ];
      },
    },
  });
  t.after(fixture.close);
  await fixture.runtime.runStage('thinker', 0, { task: 'host task' });
  const root = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.root;
  const snapshot = fixture.resources.snapshot(root);
  assert.equal(snapshot.settled.inputTokens, 2n);
  assert.equal(snapshot.settled.outputTokens, 7n, 'reasoning is a subset, not additional output');
  assert.equal(snapshot.settled.costMicros, 10n);
  assert.equal(observedReasoning, 4);
  const rootSnapshot = rootBudget.resourceSnapshot(Date.now());
  assert.equal(rootSnapshot.subagentInputTokens, 2);
  assert.equal(rootSnapshot.subagentOutputTokens, 7);
  assert.equal(rootSnapshot.subagentCacheReadTokens, 11);
  assert.equal(rootSnapshot.subagentCacheWriteTokens, 13);
  assert.equal(rootSnapshot.subagentCostUSD, 0.00001);
});

test('legacy cache accounting cannot be reported as known and unknown actual cost quarantines', async (t) => {
  const fixture = await makeBlackboxFixture({
    scripts: {
      thinker: (request) => {
        const envelope = serializeBlackboxStage({
          version: 'blackbox-v1', runId: fixture.capability.runId, role: 'thinker', sequence: 0,
          payload: { task: 'host task', providerProfile: 'model-cannot-route-this' },
        });
        void request;
        return [
          { type: 'text', delta: envelope },
          { type: 'usage', inputTokens: 2, outputTokens: 1, cacheReadTokens: 9 },
          { type: 'done', stopReason: 'end_turn' },
        ];
      },
    },
  });
  t.after(fixture.close);
  await assert.rejects(fixture.runtime.runStage('thinker', 0, { task: 'host task' }), /accounting|denied|fault/i);
  const root = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.root;
  const snapshot = fixture.resources.snapshot(root);
  assert.equal(snapshot.settled.costConfidence, 'unknown');
  assert.match(snapshot.quarantineReason ?? '', /actual_cost_unknown/);
});

test('original root wall-clock headroom bounds the run without replacing the root budget', async (t) => {
  const realNow = Date.now();
  let clock = realNow;
  const rootBudget = new Budget({ maxIterations: 0, maxWallClockSec: 60 }, 'root', {}, realNow - 59_000);
  const fixture = await makeBlackboxFixture({
    configure: (current) => {
      clock = current.capability.issuedAt;
      return { ...current, rootBudget, now: () => clock };
    },
  });
  t.after(fixture.close);
  clock = fixture.capability.issuedAt + 2000;
  await assert.rejects(fixture.runtime.runStage('thinker', 0, { task: 'host task' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'run_deadline_exceeded');
    return true;
  });
  assert.equal(fixture.providers.thinker.calls.length, 0);
  assert.equal((fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.rootBudget, rootBudget);
});

test('the original root automatic backstop also bounds the absolute run deadline', async (t) => {
  let clock = 0;
  const rootBudget = new Budget({ maxIterations: 0 }, 'root', {}, Date.now() - 59_000, 60);
  const fixture = await makeBlackboxFixture({
    configure: (current) => {
      clock = current.capability.issuedAt;
      return { ...current, rootBudget, now: () => clock };
    },
  });
  t.after(fixture.close);
  clock = fixture.capability.issuedAt + 2000;
  await assert.rejects(fixture.runtime.runStage('thinker', 0, { task: 'host task' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'run_deadline_exceeded');
    return true;
  });
  assert.equal(fixture.providers.thinker.calls.length, 0);
});

test('completed subscription cache usage is known zero-cost without API cache prices', async (t) => {
  const rootBudget = new Budget({ maxIterations: 0 }, 'root', {}, Date.now());
  const fixture = await makeBlackboxFixture({
    configure: (current) => ({ ...current, rootBudget }),
    scripts: {
      thinker: (request) => {
        const envelope = serializeBlackboxStage({
          version: 'blackbox-v1', runId: fixture.capability.runId, role: 'thinker', sequence: 0,
          payload: { task: 'host task', providerProfile: 'model-cannot-route-this' },
        });
        void request;
        return [
          { type: 'text', delta: envelope },
          { type: 'usage', inputTokens: 2, outputTokens: 1, cacheReadTokens: 9, cacheWriteTokens: 3, billing: 'subscription' },
          { type: 'done', stopReason: 'end_turn' },
        ];
      },
    },
  });
  t.after(fixture.close);
  await fixture.runtime.runStage('thinker', 0, { task: 'host task' });
  const root = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.root;
  const snapshot = fixture.resources.snapshot(root);
  assert.equal(snapshot.settled.costMicros, 0n);
  assert.equal(snapshot.settled.costConfidence, 'known');
  assert.equal(snapshot.quarantineReason, null);
  const rootSnapshot = rootBudget.resourceSnapshot(Date.now());
  assert.equal(rootSnapshot.subagentCacheReadTokens, 9);
  assert.equal(rootSnapshot.subagentCacheWriteTokens, 3);
  assert.equal(rootSnapshot.subagentCostUSD, 0);
});


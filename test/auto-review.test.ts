import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoReview, AutoReviewLimits } from '../src/safety/autoReview.js';
import type { Provider } from '../src/provider/provider.js';

function fakeProvider(text: string): Provider {
  return {
    name: 'fake',
    estimateTokens: () => 1,
    async *send() {
      yield { type: 'text', delta: text } as never;
      yield { type: 'done', stopReason: 'end_turn' } as never;
    },
  } as unknown as Provider;
}

test('autoReview parses APPROVE/DENY/ASK verdicts', async () => {
  const r1 = await autoReview({ tool: 'run_shell', risk: 'exec', preview: '$ npm test' }, fakeProvider('APPROVE | routine test run'), 'm');
  assert.equal(r1.verdict, 'approve');
  const r2 = await autoReview({ tool: 'run_shell', risk: 'exec', preview: '$ rm -rf /' }, fakeProvider('DENY | destructive'), 'm');
  assert.equal(r2.verdict, 'deny');
  const r3 = await autoReview({ tool: 'run_shell', risk: 'exec', preview: '$ npm publish' }, fakeProvider('ASK | outward-facing'), 'm');
  assert.equal(r3.verdict, 'ask');
});

test('autoReview falls back to ask when the provider fails or output is unparseable', async () => {
  const broken = {
    name: 'x',
    estimateTokens: () => 1,
    async *send() {
      yield { type: 'done', stopReason: 'end_turn' } as never;
      throw new Error('down');
    },
  } as unknown as Provider;
  assert.equal((await autoReview({ tool: 't', risk: 'exec', preview: 'p' }, broken, 'm')).verdict, 'ask');
  assert.equal((await autoReview({ tool: 't', risk: 'exec', preview: 'p' }, fakeProvider('gibberish'), 'm')).verdict, 'ask');
});

test('AutoReviewLimits demotes to ask after 3 consecutive denials and after 10 in 50', () => {
  const limits = new AutoReviewLimits();
  for (let i = 0; i < 2; i++) limits.record('deny');
  assert.equal(limits.saturated(), false);
  limits.record('deny');
  assert.equal(limits.saturated(), true, '3 consecutive denials saturate');
  limits.record('approve');
  assert.equal(limits.saturated(), false);
  const window = new AutoReviewLimits();
  for (let i = 0; i < 10; i++) window.record('deny');
  assert.equal(window.saturated(), true, '10 in window saturates');
});

test('autoReview demotes a verdict to ask when limits are saturated', async () => {
  const limits = new AutoReviewLimits();
  for (let i = 0; i < 3; i++) limits.record('deny');
  const r = await autoReview(
    { tool: 'run_shell', risk: 'exec', preview: '$ ls' },
    fakeProvider('APPROVE | fine'),
    'm',
    undefined,
    limits,
  );
  assert.equal(r.verdict, 'ask');
});

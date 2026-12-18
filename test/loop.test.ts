import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { AgentLoop, type LoopDeps } from '../src/agent/loop.js';
import { Budget } from '../src/agent/budget.js';
import { Context } from '../src/agent/context.js';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ScriptedApprovalGate, AutoApproveGate } from '../src/agent/approval.js';
import { MockProvider } from '../src/provider/mock.js';
import type { Provider, ProviderEvent, ResponsesReasoningItem } from '../src/provider/provider.js';
import { buildResponsesBody } from '../src/provider/responses.js';
import { hydrateContext, serializeContext } from '../src/state/snapshot.js';
import type { Tool } from '../src/tools/types.js';
import { ok } from '../src/tools/types.js';
import type { AutonomyLevel } from '../src/safety/permissions.js';

function buildLoop(
  provider: Provider,
  tools: Tool[],
  gate: { request: (...a: never[]) => Promise<never> } | import('../src/agent/approval.js').ApprovalGate,
  opts: {
    autonomy?: AutonomyLevel;
    maxIterations?: number;
    signal?: AbortSignal;
    parallelTools?: boolean;
    autoClassifier?: boolean;
    models?: LoopDeps['models'];
    fallbackModel?: string;
    resolveFallback?: LoopDeps['resolveFallback'];
    sleep?: LoopDeps['sleep'];
    model?: string;
    priorStopReason?: LoopDeps['priorStopReason'];
  } = {},
): { loop: AgentLoop; events: LoopEvent[]; context: Context; budget: Budget } {
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const bus = new EventBus();
  const events: LoopEvent[] = [];
  bus.on((e) => events.push(e));
  const budget = new Budget(
    { maxIterations: opts.maxIterations ?? 25 },
    'mock',
    { mock: { input: 1, output: 1 } },
    Date.now(),
  );
  const context = new Context({ contextBudget: 1_000_000, triggerRatio: 0.75, keepLastTurns: 6 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'do the thing' }] });
  const deps: LoopDeps = {
    provider,
    registry,
    gate: gate as import('../src/agent/approval.js').ApprovalGate,
    bus,
    budget,
    context,
    signal: opts.signal ?? new AbortController().signal,
    model: opts.model ?? 'mock',
    priorStopReason: opts.priorStopReason,
    system: 'test',
    maxOutputTokens: 1024,
    workspaceRoot: process.cwd(),
    dryRun: false,
    maxToolResultChars: 16384,
    contextBudget: 1_000_000,
    parallelTools: opts.parallelTools,
    autoClassifier: opts.autoClassifier,
    models: opts.models,
    fallbackModel: opts.fallbackModel,
    resolveFallback: opts.resolveFallback,
    // Tests must not depend on real timer delays; the retry event still carries the honest delayMs.
    sleep: opts.sleep ?? (async () => {}),
  };
  return { loop: new AgentLoop(deps, opts.autonomy ?? 'full'), events, context, budget };
}

function echoTool(onRun: (msg: string) => void): Tool<{ msg: string }, { echoed: string }> {
  return {
    name: 'echo',
    description: 'echoes a message',
    risk: 'read',
    inputSchema: z.object({ msg: z.string() }),
    run: async (input) => {
      onRun(input.msg);
      return ok('echo', 'read', 1, `echoed: ${input.msg}`, { echoed: input.msg });
    },
  };
}

test('runs reason→act→observe and terminates with the final answer', async () => {
  let ranWith = '';
  const provider = new MockProvider([
    [
      { type: 'text', delta: 'Let me check. ' },
      { type: 'tool_call', call: { id: 't1', name: 'echo', input: { msg: 'hi' } } },
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'Done.' },
      { type: 'usage', inputTokens: 12, outputTokens: 3 },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool((m) => (ranWith = m))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(ranWith, 'hi', 'tool executed with the requested input');
  assert.equal(res.finalAnswer, 'Done.');
  assert.equal(res.stopReason, 'end_turn');
  const ended = events.find((e) => e.type === 'tool_end');
  assert.ok(ended && ended.type === 'tool_end' && ended.result.ok);
});

test('tool findings preserve their originating call even when titles and bodies repeat', async () => {
  const findings = [
    { title: 'Matches', body: 'fixture.ts:4:1 match', severity: 'info' as const },
    { title: 'Limited results', body: 'More matches were omitted.', severity: 'warn' as const },
  ];
  const tools: Tool[] = ['search_one', 'search_two'].map((name) => ({
    name, description: 'Finding provenance fixture', risk: 'read', inputSchema: z.object({}),
    run: async () => {
      const result = ok(name, 'read', 1, 'Search completed', {});
      result.meta.findings = findings;
      return result;
    },
  }));
  const { loop, events } = buildLoop(new MockProvider([]), tools, new AutoApproveGate());
  const calls = [
    { id: 'first-search', name: 'search_one', input: {} },
    { id: 'second-search', name: 'search_two', input: {} },
  ];
  for (const call of calls) assert.equal((await loop.runToolCall(call)).ok, true);

  assert.deepEqual(events.filter((event) => event.type === 'finding'), calls.flatMap((call) =>
    findings.map((finding) => ({ type: 'finding', ...finding, toolCallId: call.id, toolName: call.name })),
  ));
  const emitted = events.filter((event) => event.type === 'tool_end' || event.type === 'finding');
  assert.deepEqual(emitted.map((event) => event.type), [
    'tool_end', 'finding', 'finding', 'tool_end', 'finding', 'finding',
  ], 'findings follow their own tool result without changing the existing event sequence');
});

test('a clean empty end_turn retries twice, charges every attempt, then accepts a real answer', async () => {
  let sends = 0;
  const provider: Provider = {
    name: 'empty-then-answer',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'usage', inputTokens: 5, outputTokens: sends === 3 ? 2 : 0 };
      if (sends === 3) yield { type: 'text', delta: 'Recovered answer.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events, budget } = buildLoop(provider, [], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(sends, 3, 'initial request plus two bounded retries');
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.finalAnswer, 'Recovered answer.');
  assert.deepEqual(
    events
      .filter((e) => e.type === 'retry')
      .map((e) => (e.type === 'retry' ? [e.attempt, e.reason] : null)),
    [
      [1, 'empty response'],
      [2, 'empty response'],
    ],
  );
  const spent = budget.snapshot(Date.now());
  assert.equal(spent.iterations, 3, 'empty responses consume the normal iteration budget');
  assert.equal(spent.inputTokens, 15, 'usage from every empty attempt is retained');
  assert.equal(spent.outputTokens, 2);
});

test('empty end_turn sends a corrective nudge once plus a bounded increasing backoff, then recovers', async () => {
  let sends = 0;
  const provider: Provider = {
    name: 'empty-nudge',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'usage', inputTokens: 5, outputTokens: 0 };
      if (sends === 3) yield { type: 'text', delta: 'Recovered.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events, context } = buildLoop(provider, [], new AutoApproveGate(), { sleep: async () => {} });
  const res = await loop.run();

  assert.equal(sends, 3);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.finalAnswer, 'Recovered.');

  // The corrective nudge is appended to the user history EXACTLY once per recovery sequence,
  // and only after we actually retried — never leaked into the final accepted turn as noise.
  const nudges = context
    .messages()
    .filter((m) => m.role === 'user')
    .filter((m) =>
      Array.isArray(m.content) &&
      (m.content as Array<{ type: string; text?: string }>).some(
        (b) => b.type === 'text' && /previous response was empty/i.test(b.text ?? ''),
      ),
    );
  assert.equal(nudges.length, 1, 'exactly one corrective nudge per recovery sequence');

  // Bounded backoff is honestly reported on every retry and strictly increases.
  const retries = events.filter((e) => e.type === 'retry' && e.reason === 'empty response');
  assert.equal(retries.length, 2);
  const delays = retries.map((r) => (r.type === 'retry' ? r.delayMs : -1));
  assert.ok(delays.every((d) => d > 0), 'each retry reports a bounded non-zero backoff delay');
  assert.ok(delays[0]! < delays[1]!, 'backoff increases between consecutive attempts');
});

test('the corrective nudge resets between separate empty-response recovery sequences', async () => {
  let sends = 0;
  const provider: Provider = {
    name: 'empty-twice-recover-twice',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'usage', inputTokens: 5, outputTokens: 0 };
      // Seq 1: sends 1,2 empty; send 3 recovers via a substantive tool call.
      if (sends === 3) {
        yield { type: 'tool_call', call: { id: 't1', name: 'echo', input: { msg: 'recover' } } };
      }
      // Seq 2: sends 4,5 empty; send 6 recovers with a final answer.
      if (sends === 6) yield { type: 'text', delta: 'Second answer.' };
      yield { type: 'done', stopReason: sends === 3 ? 'tool_use' : 'end_turn' };
    },
  };
  const { loop, context } = buildLoop(provider, [echoTool(() => {})], new AutoApproveGate(), {
    sleep: async () => {},
  });
  const res = await loop.run();

  assert.equal(sends, 6);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.finalAnswer, 'Second answer.');
  const nudges = context
    .messages()
    .filter((m) => m.role === 'user')
    .filter((m) =>
      Array.isArray(m.content) &&
      (m.content as Array<{ type: string; text?: string }>).some(
        (b) => b.type === 'text' && /previous response was empty/i.test(b.text ?? ''),
      ),
    );
  assert.equal(nudges.length, 2, 'a fresh corrective nudge is sent for each recovery sequence');
});

test('provider reasoning wire state is attached only to a successfully committed assistant turn', async () => {
  const provider = new MockProvider([
    [
      { type: 'thinking', delta: 'private reasoning' },
      { type: 'reasoning_block', text: 'private reasoning', field: 'reasoning_content' },
      { type: 'text', delta: 'Visible answer.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, context } = buildLoop(provider, [], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(res.stopReason, 'end_turn');
  const assistant = context.messages().find((m) => m.role === 'assistant');
  assert.deepEqual(assistant?.providerReasoning, {
    text: 'private reasoning',
    field: 'reasoning_content',
    model: 'mock',
  });
});

test('three consecutive clean empty end_turn responses fail actionably without committing a blank turn', async () => {
  let sends = 0;
  const provider: Provider = {
    name: 'always-empty',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'usage', inputTokens: 4, outputTokens: 0 };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events, context, budget } = buildLoop(provider, [], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(sends, 3, 'empty-response recovery is bounded to three total requests');
  assert.equal(res.stopReason, 'provider_error');
  assert.equal(res.finalAnswer, '');
  assert.equal(events.filter((e) => e.type === 'retry' && e.reason === 'empty response').length, 2);
  const errors = events.filter((e) => e.type === 'error');
  assert.equal(errors.length, 1);
  assert.ok(errors[0]?.type === 'error');
  assert.match(errors[0].message, /empty response after 3 attempts/i);
  // P1A-08 honest diagnosis: the endpoint DID answer, so the old "check the model name and
  // endpoint" misdiagnosis is gone; an unknown non-reasoner gets the served-model-id steer.
  assert.match(errors[0].message, /model id matches what this server actually serves/i);
  assert.equal(context.messages().filter((m) => m.role === 'assistant').length, 0, 'blank assistant turns are not persisted');
  const spent = budget.snapshot(Date.now());
  assert.equal(spent.iterations, 3);
  assert.equal(spent.inputTokens, 12);
});

test('an empty max_tokens turn keeps max_tokens handling and is not retried as an empty response', async () => {
  let sends = 0;
  const provider: Provider = {
    name: 'empty-max-tokens',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'done', stopReason: 'max_tokens' };
    },
  };
  const { loop, events } = buildLoop(provider, [], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(sends, 1);
  assert.equal(res.stopReason, 'max_tokens');
  assert.equal(res.finalAnswer, '');
  assert.equal(events.some((e) => e.type === 'retry' && e.reason === 'empty response'), false);
});

test('reasoning-only max_tokens does not reuse visible progress from an earlier tool turn', async () => {
  const provider = new MockProvider([
    [
      { type: 'text', delta: 'The handoff is not at the run root. Let me locate it.' },
      { type: 'tool_call', call: { id: 'locate', name: 'echo', input: { msg: 'search' } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'thinking', delta: 'private reasoning that consumes the remaining output budget' },
      { type: 'done', stopReason: 'max_tokens' },
    ],
  ]);
  const { loop, events, context } = buildLoop(provider, [echoTool(() => {})], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(res.stopReason, 'max_tokens');
  assert.equal(res.finalAnswer, '', 'the terminal turn emitted no visible answer');
  assert.ok(
    events.some((event) => event.type === 'error' && /output-token cap before producing an answer/i.test(event.message)),
    'the empty max_tokens diagnostic is not bypassed by earlier progress text',
  );
  const stop = events.find((event) => event.type === 'stop');
  assert.ok(stop && stop.type === 'stop');
  assert.equal(stop.finalAnswer, '', 'headless callers see an empty max_tokens stop and exit non-zero');
  assert.ok(
    context.messages().some(
      (message) =>
        message.role === 'assistant' &&
        message.content.some(
          (block) => block.type === 'text' && block.text === 'The handoff is not at the run root. Let me locate it.',
        ),
    ),
    'earlier visible progress remains in conversation history for audit and resume',
  );
});

test('non-provider ceilings still retain earlier visible progress across tool turns', async () => {
  const provider = new MockProvider([
    [
      { type: 'text', delta: 'I found one useful partial result.' },
      { type: 'tool_call', call: { id: 'inspect', name: 'echo', input: { msg: 'inspect' } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
  ]);
  const { loop } = buildLoop(provider, [echoTool(() => {})], new AutoApproveGate(), { maxIterations: 1 });
  const res = await loop.run();

  assert.equal(res.stopReason, 'max_iterations');
  assert.equal(
    res.finalAnswer,
    'I found one useful partial result.',
    'the cumulative progress value remains available to host-imposed ceiling stops',
  );
});

test('a denied tool returns a recoverable result and the loop still terminates', async () => {
  let ran = false;
  const provider = new MockProvider([
    [
      { type: 'tool_call', call: { id: 't1', name: 'echo', input: { msg: 'x' } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'ok, skipped.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(
    provider,
    [echoTool(() => (ran = true))],
    new ScriptedApprovalGate(['deny']),
    { autonomy: 'manual' },
  );
  const res = await loop.run();

  assert.equal(ran, false, 'denied tool must not run');
  assert.equal(res.finalAnswer, 'ok, skipped.');
  assert.ok(events.some((e) => e.type === 'tool_denied'));
});

test('hitting maxIterations stops with a partial-progress reason', async () => {
  // A provider that always asks for a tool → the loop only ends on the budget cap.
  const alwaysTool: Provider = {
    name: 'always',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      yield { type: 'tool_call', call: { id: 't', name: 'echo', input: { msg: 'loop' } } };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  const { loop } = buildLoop(alwaysTool, [echoTool(() => {})], new AutoApproveGate(), {
    maxIterations: 3,
  });
  const res = await loop.run();
  assert.equal(res.stopReason, 'max_iterations');
});

test('unknown tool name returns recoverable unknown_tool and the loop continues', async () => {
  const provider = new MockProvider([
    [
      { type: 'tool_call', call: { id: 'u1', name: 'nonexistent_gizmo', input: { probe: true } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'continuing after unknown tool.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool(() => {})], new AutoApproveGate());
  const res = await loop.run();

  const ended = events.find((e) => e.type === 'tool_end');
  assert.ok(ended && ended.type === 'tool_end');
  assert.equal(ended.result.ok, false);
  assert.equal(ended.result.error?.code, 'unknown_tool');
  assert.match(ended.result.summary, /unknown tool: nonexistent_gizmo/);
  assert.equal(ended.result.error?.recoverable, true);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.finalAnswer, 'continuing after unknown tool.');
});

test('invalid tool input is returned to the model as a recoverable error (no crash)', async () => {
  let ran = false;
  const provider = new MockProvider([
    [
      // missing required `msg`
      { type: 'tool_call', call: { id: 't1', name: 'echo', input: { wrong: 1 } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'corrected.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool(() => (ran = true))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(ran, false, 'tool with invalid input must not run');
  assert.equal(res.finalAnswer, 'corrected.');
  const ended = events.find((e) => e.type === 'tool_end');
  assert.ok(ended && ended.type === 'tool_end' && !ended.result.ok);
});

test('an unrepairable tool-call JSON is fed back and the model retries (no silent stop)', async () => {
  let ranWith = '';
  const provider = new MockProvider([
    // turn 0: the model tried to call a tool but the args were unrepairable JSON.
    [
      { type: 'error', recoverable: true, code: 'bad_tool_json', message: 'tool "echo" arguments were not valid JSON' },
      { type: 'done', stopReason: 'tool_use' },
    ],
    // turn 1: after the corrective feedback, a valid call.
    [
      { type: 'tool_call', call: { id: 't1', name: 'echo', input: { msg: 'recovered' } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'done.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool((m) => (ranWith = m))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(ranWith, 'recovered', 'loop continued past the bad-JSON turn and ran the corrected call');
  assert.equal(res.stopReason, 'end_turn');
  assert.ok(events.some((e) => e.type === 'retry'), 'a retry event was emitted for the bad JSON');
});

test('a recoverable provider error is surfaced EXACTLY ONCE (regression: it printed twice)', async () => {
  // The double-print bug: the loop emitted a provider error at the stream-event site (case
  // 'error') AND again at turn cleanup (the `turn.providerError && !finalAnswer` branch), so the
  // HUD showed every provider error twice. The cleanup branch must STOP without re-emitting.
  const provider = new MockProvider([
    [
      { type: 'error', recoverable: true, code: 'http_400', message: 'max_tokens=16000 cannot be greater than max_model_len=8192' },
      { type: 'done', stopReason: 'end_turn' }, // empty turn → the providerError cleanup branch fires
    ],
  ]);
  const { loop, events } = buildLoop(provider, [], new AutoApproveGate());
  const res = await loop.run();

  const errs = events.filter((e) => e.type === 'error');
  assert.equal(errs.length, 1, 'the provider error is emitted ONCE, not twice');
  assert.match((errs[0] as { message: string }).message, /http_400/, 'it is the provider error');
  assert.equal(res.stopReason, 'provider_error', 'the turn still stops with the provider_error reason');
});

test('a NON-recoverable provider error is surfaced EXACTLY ONCE and stops cleanly (regression: it used to throw + double-render)', async () => {
  // Before: the `case 'error'` handler emitted an `'error'` bus event AND threw for a
  // non-recoverable error. The bus event rendered it once; the throw escaped loop.run() into
  // runOne's catch (TUI) / the REPL catch (headless) and rendered the SAME message a SECOND
  // time, and crashed --task/--web runs that had no catch. Now the error is rendered ONLY by the
  // bus event; the loop run() RESOLVES with the provider_error stop reason.
  const provider = new MockProvider([
    [
      { type: 'error', recoverable: false, code: 'http_502', message: 'upstream blew up' },
      { type: 'done', stopReason: 'end_turn' }, // empty turn → providerError cleanup branch fires
    ],
  ]);
  const { loop, events } = buildLoop(provider, [], new AutoApproveGate());
  // Must RESOLVE, not reject — the whole point: a non-recoverable provider error must never throw.
  const res = await loop.run();

  const errs = events.filter((e) => e.type === 'error');
  assert.equal(errs.length, 1, 'the provider error is emitted ONCE, not twice');
  assert.match((errs[0] as { message: string }).message, /http_502/, 'it is the provider error');
  assert.equal(res.stopReason, 'provider_error', 'stops cleanly with the provider_error reason');
});

test('a provider error after partial text preserves that text once and discards every tool call from the failed turn', async () => {
  let ran = 0;
  const provider = new MockProvider([
    [
      { type: 'text', delta: 'Partial answer.' },
      { type: 'reasoning_block', text: 'incomplete private reasoning', field: 'reasoning_content' },
      { type: 'tool_call', call: { id: 'unsafe-partial-call', name: 'echo', input: { msg: 'must not run' } } },
      { type: 'error', recoverable: false, code: 'http_502', message: 'stream failed after partial output' },
      { type: 'done', stopReason: 'tool_use' },
    ],
  ]);
  const { loop, events, context } = buildLoop(provider, [echoTool(() => (ran += 1))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(res.stopReason, 'provider_error');
  assert.equal(res.finalAnswer, 'Partial answer.');
  assert.equal(ran, 0, 'a tool call from a failed stream must never execute');
  assert.equal(events.some((e) => e.type === 'tool_start'), false);
  assert.equal(
    events.filter((e) => e.type === 'text').map((e) => (e.type === 'text' ? e.delta : '')).join(''),
    'Partial answer.',
    'stream events preserve the partial text exactly once',
  );
  assert.equal(
    events.filter((e) => e.type === 'assistant_done').length,
    0,
    'assistant_done is suppressed because the provider error already closed the streamed row',
  );
  const assistantTurns = context.messages().filter((m) => m.role === 'assistant');
  assert.equal(assistantTurns.length, 1, 'partial text is persisted as one assistant turn');
  assert.deepEqual(assistantTurns[0]?.content, [{ type: 'text', text: 'Partial answer.' }]);
  assert.equal(assistantTurns[0]?.interrupted, true, 'failed partial turns are explicitly marked interrupted');
  assert.equal(assistantTurns[0]?.providerReasoning, undefined, 'incomplete provider reasoning is never replayed');
  assert.equal(
    context.messages().some((m) => m.content.some((b) => b.type === 'tool_use')),
    false,
    'no tool_use from the incomplete provider turn reaches history',
  );
});

test('repeated unrepairable tool JSON terminates (bounded repair attempts, no infinite loop)', async () => {
  const alwaysBad: Provider = {
    name: 'badjson',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      yield { type: 'error', recoverable: true, code: 'bad_tool_json', message: 'nope' };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  const { loop, events } = buildLoop(alwaysBad, [echoTool(() => {})], new AutoApproveGate(), {
    maxIterations: 25,
  });
  const res = await loop.run();
  const retries = events.filter((e) => e.type === 'retry').length;
  assert.equal(retries, 3, 'bounded to exactly 3 repair attempts');
  assert.equal(res.stopReason, 'fatal_tool_error', 'gives up cleanly after exhausting repairs');
});

test('recoverable nameless_tool_call errors ride the corrective ladder, NOT a provider error (P1A-07)', async () => {
  // A stream that omits the function name is recoverable — the fix is a corrective resend, not a
  // poisoned turn. Repeated nameless calls must behave exactly like repeated bad JSON: bounded
  // repair retries, then a clean fatal_tool_error stop (never a silent provider_error stop).
  const alwaysNameless: Provider = {
    name: 'nameless',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      yield { type: 'error', recoverable: true, code: 'nameless_tool_call', message: 'tool call streamed without a name' };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  const { loop, events } = buildLoop(alwaysNameless, [echoTool(() => {})], new AutoApproveGate(), {
    maxIterations: 25,
  });
  const res = await loop.run();
  const retries = events.filter((e) => e.type === 'retry').length;
  assert.equal(retries, 3, 'nameless calls are bounded to exactly 3 repair attempts like bad JSON');
  assert.equal(res.stopReason, 'fatal_tool_error', 'terminates via the corrective ladder, not a provider error');
});

test('a nameless call prompts a corrective resend and the retry succeeds (P1A-07)', async () => {
  let ranWith = '';
  const provider = new MockProvider([
    [
      { type: 'error', recoverable: true, code: 'nameless_tool_call', message: 'tool call streamed without a name' },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'tool_call', call: { id: 't1', name: 'echo', input: { msg: 'retry' } } },
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'Done.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events, context } = buildLoop(provider, [echoTool((m) => (ranWith = m))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(ranWith, 'retry', 'the corrective retry was executed after the nameless error');
  assert.equal(res.finalAnswer, 'Done.');
  assert.ok(events.some((e) => e.type === 'retry'), 'a corrective retry was scheduled');
  // The corrective nudge must be HONEST for a nameless call: it instructs re-sending WITH the
  // tool name, not the misleading "invalid JSON" phrasing used for malformed-args calls.
  const corrective = context
    .messages()
    .filter((m) => m.role === 'user')
    .map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
    .find((t) => t.includes('tool name'));
  assert.ok(corrective, 'the corrective message surfaces the missing tool name to the model');
  assert.match(corrective as string, /WITH the tool name/, 'tells the model to re-send WITH a name');
});

test('mixed turn: one nameless error + two valid calls → both execute, the broken one is fed back (P1A-07 AC1)', async () => {
  const ran: string[] = [];
  const provider = new MockProvider([
    [
      { type: 'tool_call', call: { id: 't1', name: 'echo', input: { msg: 'first' } } },
      { type: 'error', recoverable: true, code: 'nameless_tool_call', message: 'tool call streamed without a name' },
      { type: 'tool_call', call: { id: 't2', name: 'echo', input: { msg: 'second' } } },
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'Done.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events, context } = buildLoop(provider, [echoTool((m) => ran.push(m))], new AutoApproveGate());
  const res = await loop.run();

  assert.deepEqual(ran, ['first', 'second'], 'valid sibling calls executed despite the nameless one');
  assert.equal(res.finalAnswer, 'Done.');
  assert.equal(res.stopReason, 'end_turn', 'the turn continues — no provider_error poisoning');
  // The broken sibling is fed back in the SAME turn's results so the model can re-send it.
  const feedback = context
    .messages()
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.content)
    .map((b) => (b.type === 'text' ? b.text : ''))
    .find((t) => t.includes('could not be run'));
  assert.ok(feedback, 'the mixed-turn note reaches the model');
  assert.match(feedback as string, /Re-send those calls correctly/);
  assert.equal(events.some((e) => e.type === 'stop' && e.reason === 'provider_error'), false);
});

test('empty×3 on a known reasoner names the output budget, not the endpoint (P1A-08)', async () => {
  const empty: Provider = {
    name: 'empty',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events } = buildLoop(empty, [], new AutoApproveGate(), { model: 'deepseek-r1' });
  await loop.run();
  const err = events.find((e) => e.type === 'error' && /empty response after 3 attempts/i.test(e.message));
  assert.ok(err && err.type === 'error', 'terminal empty-response error emitted');
  assert.match(err.message, /output budget/i, 'reasoning models get the budget diagnosis');
  assert.match(err.message, /maxOutputTokens/, 'the concrete fix is named');
  assert.doesNotMatch(err.message, /model name/i, 'no wrong-endpoint misdiagnosis');
});

test('empty×3 right after a max_tokens stop names the budget even on an unknown model (P1A-08)', async () => {
  const empty: Provider = {
    name: 'empty',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events } = buildLoop(empty, [], new AutoApproveGate(), {
    model: 'my-vllm-alias',
    priorStopReason: 'max_tokens',
  });
  await loop.run();
  const err = events.find((e) => e.type === 'error' && /empty response after 3 attempts/i.test(e.message));
  assert.ok(err && err.type === 'error');
  assert.match(err.message, /previous turn already stopped at the output-token cap/i);
  assert.match(err.message, /maxOutputTokens/);

  // Control: an unknown model with NO prior length stop keeps the endpoint-mismatch wording.
  const { loop: loop2, events: events2 } = buildLoop(empty, [], new AutoApproveGate(), { model: 'my-vllm-alias' });
  await loop2.run();
  const err2 = events2.find((e) => e.type === 'error' && /empty response after 3 attempts/i.test(e.message));
  assert.ok(err2 && err2.type === 'error');
  assert.match(err2.message, /model id matches what this server actually serves/i);
  assert.doesNotMatch(err2.message, /output budget/i);
});

test('the nameless-call retry HUD label is honest — not the JSON wording (P1A-07)', async () => {
  const provider = new MockProvider([
    [
      { type: 'error', recoverable: true, code: 'nameless_tool_call', message: 'tool call streamed without a name' },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'Done.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool(() => {})], new AutoApproveGate());
  await loop.run();
  const retry = events.find((e) => e.type === 'retry');
  assert.ok(retry && retry.type === 'retry');
  assert.equal(retry.reason, 'tool call missing its name');
});

test('loop guard: identical repeated calls stop executing, then terminate a model that ignores the guard', async () => {
  let ran = 0;
  let turns = 0;
  const sameCall: Provider = {
    name: 'stuck',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      turns += 1;
      yield { type: 'tool_call', call: { id: 't', name: 'echo', input: { msg: 'same' } } };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  const { loop, events } = buildLoop(sameCall, [echoTool(() => (ran += 1))], new AutoApproveGate(), {
    maxIterations: 10,
  });
  const res = await loop.run();
  assert.equal(ran, 2, 'first two identical calls run; the 3rd+ are guarded, not executed');
  assert.ok(events.some((e) => e.type === 'tool_denied'), 'loop guard surfaces as tool_denied');
  assert.equal(res.stopReason, 'fatal_tool_error', 'persistent repeats terminate before the iteration cap');
  assert.equal(turns, 6, 'the model gets a bounded final recovery turn, then the sixth repeat is fatal');
  assert.ok(
    events.some((e) => e.type === 'tool_denied' && /persisted after loop guard/.test(e.reason)),
    'the fatal guard reason is visible',
  );
});

test('loop guard: repeated identical unknown-tool calls stop the run and list the real tools', async () => {
  // F04-05: the unknown-tool early return used to skip the loop guard entirely, so a model
  // hallucinating the SAME unknown name spun all the way to maxIterations. Alternating names
  // is a changing signature, so the guard never trips and only the iteration cap bounds it.
  const cases: Array<{ names: string[]; stop: string; turns: number }> = [
    { names: ['ghost_gizmo'], stop: 'fatal_tool_error', turns: 3 }, // same name every turn → 3rd strike stops the run
    { names: ['ghost_a', 'ghost_b'], stop: 'max_iterations', turns: 4 }, // alternating names → cap, not the guard
  ];
  for (const c of cases) {
    let turn = 0;
    const hallucinator: Provider = {
      name: 'hallucinator',
      estimateTokens: () => 0,
      async *send(): AsyncIterable<ProviderEvent> {
        const name = c.names[turn % c.names.length];
        turn += 1;
        yield { type: 'tool_call', call: { id: `u${turn}`, name, input: { probe: true } } };
        yield { type: 'done', stopReason: 'tool_use' };
      },
    };
    const { loop, events } = buildLoop(hallucinator, [echoTool(() => {})], new AutoApproveGate(), {
      maxIterations: 4,
    });
    const res = await loop.run();
    assert.equal(res.stopReason, c.stop, `${c.names.join('/')}: expected stop reason ${c.stop}`);
    assert.equal(turn, c.turns, `${c.names.join('/')}: iteration count stayed small`);
    if (c.stop === 'fatal_tool_error') {
      assert.ok(
        events.some((e) => e.type === 'tool_denied' && /loop guard/.test(e.reason)),
        'the guard trip surfaces as tool_denied',
      );
      const ends = events.filter((e) => e.type === 'tool_end');
      const last = ends[ends.length - 1];
      assert.ok(last && last.type === 'tool_end' && !last.result.ok);
      assert.equal(last.result.error?.recoverable, false, 'the 3rd strike is non-recoverable');
      assert.match(last.result.error?.message ?? '', /Available tools: echo/, 'the stop result lists the registered tool names');
    }
  }
});

test('a complete answer or capped reasoning cannot dispatch an example from thinking', async () => {
  for (const stopReason of ['end_turn', 'max_tokens'] as const) {
    const visible = stopReason === 'end_turn' ? 'The answer is 42.' : '';
    const provider = new MockProvider([
      [
        {
          type: 'thinking',
          delta: 'Considered <tool_call>{"name":"echo","arguments":{"msg":"example"}}</tool_call> but skipped it.',
        },
        { type: 'text', delta: visible },
        { type: 'done', stopReason },
      ],
    ]);
    const runs: string[] = [];
    const { loop, events, budget } = buildLoop(
      provider,
      [echoTool((m) => runs.push(m))],
      new AutoApproveGate(),
    );
    const result = await loop.run();
    assert.equal(result.stopReason, stopReason);
    assert.equal(result.finalAnswer, visible);
    assert.equal(budget.snapshot(Date.now()).iterations, 1);
    assert.deepEqual(runs, []);
    assert.ok(!events.some((e) => e.type === 'tool_start'));
  }
});

test('recovers a tool call emitted ONLY in the thinking/reasoning stream (qwen-class strand)', async () => {
  // The "stops mid-thinking" bug: a thinking model (a local reasoning model / RED-APEX-class) emits the
  // Hermes/Qwen <tool_call> XML inside its REASONING stream, with no content and no native
  // tool call. The old recovery only sniffed turn.text, so the call was stranded.
  let ranWith = '';
  const provider = new MockProvider([
    [
      {
        type: 'thinking',
        delta:
          'Let me inspect.\n<tool_call><function=echo><parameter=msg>from-thinking</parameter></function></tool_call>',
      },
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'done', stopReason: 'end_turn' },
    ],
    [
      { type: 'text', delta: 'Done.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool((m) => (ranWith = m))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(ranWith, 'from-thinking', 'the call stranded in the reasoning stream was recovered and executed');
  assert.equal(res.finalAnswer, 'Done.');
  const ended = events.find((e) => e.type === 'tool_end');
  assert.ok(ended && ended.type === 'tool_end' && ended.result.ok);
  // The recovered span is stripped from the SURFACED reasoning, leaving the prose intact.
  const reasoning = events.find((e) => e.type === 'reasoning_done');
  assert.ok(reasoning && reasoning.type === 'reasoning_done');
  assert.equal(reasoning.text, 'Let me inspect.', 'recovered call stripped from surfaced reasoning; prose preserved');
});

test('recovers a clean TEXT tool call even when a separate native attempt was malformed (badJsonMsg set)', async () => {
  // The old `!turn.badJsonMsg` guard blocked text recovery whenever any native attempt was
  // malformed — stranding a perfectly clean text call. toolCalls.length===0 already prevents
  // double-executing a real native call, so the guard was over-broad.
  let ranWith = '';
  const provider = new MockProvider([
    [
      { type: 'text', delta: 'call:echo{"msg":"clean-text"}' },
      { type: 'error', recoverable: true, code: 'bad_tool_json', message: 'tool "echo" arguments were not valid JSON' },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'text', delta: 'Done.' },
      { type: 'done', stopReason: 'end_turn' },
    ],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool((m) => (ranWith = m))], new AutoApproveGate());
  const res = await loop.run();

  assert.equal(ranWith, 'clean-text', 'the clean text call was recovered despite the malformed native attempt');
  assert.equal(res.finalAnswer, 'Done.');
  assert.ok(events.some((e) => e.type === 'tool_end' && e.result.ok));
});

test('aborting mid-stream interrupts promptly (the mechanism behind ESC)', async () => {
  const controller = new AbortController();
  const slow: Provider = {
    name: 'slow',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      for (let i = 0; i < 500; i++) {
        yield { type: 'text', delta: 'x' };
        await new Promise((r) => setTimeout(r, 4));
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events } = buildLoop(slow, [], new AutoApproveGate(), {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 60);
  const res = await loop.run();

  const consumed = events.filter((e) => e.type === 'text').length;
  assert.equal(res.stopReason, 'interrupted', 'reports interrupted, not end_turn');
  assert.ok(consumed < 500, `stopped early — consumed ${consumed} of 500 stream deltas`);
});

test('steering an in-flight model preserves text only and discards incomplete reasoning and tool intent', async () => {
  let ready!: () => void;
  const streamReady = new Promise<void>((resolve) => (ready = resolve));
  let ran = 0;
  const provider: Provider = {
    name: 'steer-partial',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      yield { type: 'thinking', delta: 'private scratch' };
      yield { type: 'thinking_block', thinking: 'private scratch', signature: 'signed-but-incomplete' };
      yield { type: 'reasoning_block', text: 'provider-private', field: 'reasoning_content' };
      yield { type: 'text', delta: 'Useful partial.' };
      yield { type: 'tool_call', call: { id: 'unsafe', name: 'echo', input: { msg: 'do not run' } } };
      ready();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
  const { loop, events, context } = buildLoop(
    provider,
    [echoTool(() => (ran += 1))],
    new AutoApproveGate(),
  );

  const running = loop.run();
  await streamReady;
  loop.requestSteer();
  const res = await running;

  assert.equal(res.stopReason, 'interrupted');
  assert.equal(ran, 0, 'incomplete tool intent is never executed');
  assert.deepEqual(context.messages().filter((m) => m.role === 'assistant'), [
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Useful partial.' }],
      interrupted: true,
    },
  ]);
  assert.equal(
    context.messages().some((m) => m.content.some((b) => b.type === 'tool_use' || b.type === 'tool_result')),
    false,
    'an incomplete native tool call leaves no protocol fragments in history',
  );
  assert.equal(events.some((e) => e.type === 'assistant_done'), false, 'partial stream is not closed as a complete answer');
  assert.equal(events.some((e) => e.type === 'reasoning_done'), false, 'incomplete private reasoning is not surfaced or replayed');
});

test('steering sanitizes a partial textual tool call instead of recovering or executing it', async () => {
  let ready!: () => void;
  const streamReady = new Promise<void>((resolve) => (ready = resolve));
  let ran = 0;
  const provider: Provider = {
    name: 'steer-text-tool',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      yield { type: 'text', delta: 'I started checking.\n<tool_call>{"name":"echo","arguments":{"msg":"unsafe"}}' };
      ready();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
  const { loop, context } = buildLoop(provider, [echoTool(() => (ran += 1))], new AutoApproveGate());

  const running = loop.run();
  await streamReady;
  loop.requestSteer();
  await running;

  assert.equal(ran, 0);
  assert.deepEqual(context.messages().filter((m) => m.role === 'assistant'), [
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'I started checking.' }],
      interrupted: true,
    },
  ]);
});

test('steering during a tool lets the active call settle, skips later calls, and stops before another model request', async () => {
  let sends = 0;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => (firstStarted = resolve));
  let firstFinished = false;
  let secondRan = false;
  const slowFirst: Tool<Record<string, never>, { done: boolean }> = {
    name: 'slow_first',
    description: 'finishes one already-started side effect',
    risk: 'read',
    inputSchema: z.object({}),
    async run() {
      firstStarted();
      await new Promise((resolve) => setTimeout(resolve, 80));
      firstFinished = true;
      return ok('slow_first', 'read', 80, 'first finished', { done: true });
    },
  };
  const second: Tool<Record<string, never>, { done: boolean }> = {
    name: 'second',
    description: 'must be skipped after steering',
    risk: 'read',
    inputSchema: z.object({}),
    async run() {
      secondRan = true;
      return ok('second', 'read', 1, 'second ran', { done: true });
    },
  };
  const provider: Provider = {
    name: 'tool-steer',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'tool_call', call: { id: 'first', name: 'slow_first', input: {} } };
      yield { type: 'tool_call', call: { id: 'second', name: 'second', input: {} } };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  const hardAbort = new AbortController();
  const { loop, context } = buildLoop(provider, [slowFirst, second], new AutoApproveGate(), {
    signal: hardAbort.signal,
    parallelTools: false,
  });

  const running = loop.run();
  await started;
  loop.requestSteer();
  const res = await running;

  assert.equal(hardAbort.signal.aborted, false, 'steering does not hard-abort an active tool');
  assert.equal(firstFinished, true, 'the already-running call settles before the loop releases');
  assert.equal(secondRan, false, 'a not-yet-started serial call is skipped');
  assert.equal(sends, 1, 'no follow-up provider request starts before the pending user message');
  assert.equal(res.stopReason, 'interrupted');
  const results = context.messages().flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
  assert.equal(results.length, 2, 'every committed tool_use remains paired');
  assert.equal(results.find((b) => b.type === 'tool_result' && b.toolCallId === 'first')?.ok, true);
  const skipped = results.find((b) => b.type === 'tool_result' && b.toolCallId === 'second');
  assert.equal(skipped?.ok, false);
  if (skipped?.type === 'tool_result') assert.match(skipped.content, /new message/i);
});

test('steering WITH TEXT during a tool continues the turn and lands after the tool_result pairing', async () => {
  // The user's core complaint: sending a message while work is in flight stopped everything. With
  // text attached the turn must CONTINUE — the tool settles, its result is committed (keeping the
  // tool_use/tool_result pair intact), the steer is injected AFTER that pairing, and a new provider
  // request runs inside the same turn.
  let sends = 0;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => (firstStarted = resolve));
  let firstFinished = false;
  let secondRan = false;
  let promptOnSecondRequest = '';
  const slowFirst: Tool<Record<string, never>, { done: boolean }> = {
    name: 'slow_first',
    description: 'finishes one already-started side effect',
    risk: 'read',
    inputSchema: z.object({}),
    async run() {
      firstStarted();
      await new Promise((resolve) => setTimeout(resolve, 80));
      firstFinished = true;
      return ok('slow_first', 'read', 80, 'first finished', { done: true });
    },
  };
  const second: Tool<Record<string, never>, { done: boolean }> = {
    name: 'second',
    description: 'must be skipped after steering',
    risk: 'read',
    inputSchema: z.object({}),
    async run() {
      secondRan = true;
      return ok('second', 'read', 1, 'second ran', { done: true });
    },
  };
  const provider: Provider = {
    name: 'tool-steer-text',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      sends += 1;
      if (sends === 1) {
        yield { type: 'tool_call', call: { id: 'first', name: 'slow_first', input: {} } };
        yield { type: 'tool_call', call: { id: 'second', name: 'second', input: {} } };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      promptOnSecondRequest = req.messages
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join('\n');
      yield { type: 'text', delta: 'Continuing with your new instruction.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const hardAbort = new AbortController();
  const { loop, context, events } = buildLoop(provider, [slowFirst, second], new AutoApproveGate(), {
    signal: hardAbort.signal,
    parallelTools: false,
  });

  const running = loop.run();
  await started;
  assert.equal(loop.requestSteer('also check /etc/hosts'), true, 'text steer is accepted');
  const res = await running;

  assert.equal(hardAbort.signal.aborted, false, 'steering never hard-aborts');
  assert.equal(firstFinished, true, 'the already-running call settles');
  assert.equal(secondRan, false, 'a not-yet-started serial call is still skipped');
  // The turn CONTINUED: a second provider request ran inside the same run() call.
  assert.equal(sends, 2, 'the turn continues with a fresh request instead of ending');
  assert.equal(res.stopReason, 'end_turn');
  assert.match(promptOnSecondRequest, /also check \/etc\/hosts/, 'steer text reached the model');

  // Every committed tool_use is paired — the steer was NOT injected mid-pair.
  const msgs = context.messages();
  const results = msgs.flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
  assert.equal(results.length, 2, 'both tool_use blocks keep a tool_result');
  assert.equal(results.find((b) => b.type === 'tool_result' && b.toolCallId === 'first')?.ok, true);
  assert.equal(
    results.find((b) => b.type === 'tool_result' && b.toolCallId === 'second')?.ok,
    false,
    'the skipped call is recorded as skipped, not silently dropped',
  );

  // The steer text sits AFTER the last tool_result in history: pairing survives injection.
  const lastResultIdx = msgs.findLastIndex((m) => m.content.some((b) => b.type === 'tool_result'));
  const steerIdx = msgs.findIndex((m) =>
    m.content.some((b) => b.type === 'text' && b.text === 'also check /etc/hosts'),
  );
  assert.ok(steerIdx > lastResultIdx, 'steer lands after the tool_result it followed');
  assert.equal(events.filter((e) => e.type === 'steer_applied').length, 1, 'announced once');
});

test('steering an error-frame unwind suppresses fallback and remains an interrupt', async () => {
  let errorSeen!: () => void;
  const sawError = new Promise<void>((resolve) => (errorSeen = resolve));
  let sends = 0;
  let fallbackActivations = 0;
  const provider: Provider = {
    name: 'error-then-wait',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'error', recoverable: true, code: '529', message: 'provider overloaded' };
      errorSeen();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
  const { loop } = buildLoop(provider, [], new AutoApproveGate(), {
    models: [
      { label: 'primary', provider: 'mock', model: 'mock', fallback: 'backup' },
      { label: 'backup', provider: 'mock', model: 'backup' },
    ],
    fallbackModel: 'backup',
    resolveFallback: async () => {
      fallbackActivations += 1;
      return { provider, model: 'backup' };
    },
  });

  const running = loop.run();
  await sawError;
  loop.requestSteer();
  const result = await running;

  assert.equal(result.stopReason, 'interrupted');
  assert.equal(sends, 1, 'the obsolete turn never sends a fallback request');
  assert.equal(fallbackActivations, 0, 'fallback activation is skipped after steering');
});

test('steering during automatic compaction stops before the ordinary provider request', async () => {
  let compacting!: () => void;
  const compactStarted = new Promise<void>((resolve) => (compacting = resolve));
  let sends = 0;
  const provider: Provider = {
    name: 'must-not-send',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'text', delta: 'stale' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, context } = buildLoop(provider, [], new AutoApproveGate());
  const before = structuredClone(context.messages());
  context.maybeSummarize = async (_provider, _model, _force, signal) => {
    compacting();
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    return false;
  };

  const running = loop.run();
  await compactStarted;
  loop.requestSteer();
  const result = await running;

  assert.equal(result.stopReason, 'interrupted');
  assert.equal(sends, 0, 'no normal completion starts after the compaction abort');
  assert.deepEqual(context.messages(), before, 'the interrupted compaction leaves history atomic');
});

test('steering or hard abort during classifier work never starts the tool', async () => {
  for (const mode of ['steer', 'hard-abort'] as const) {
    let classifierEntered!: () => void;
    const classifierStarted = new Promise<void>((resolve) => (classifierEntered = resolve));
    let sends = 0;
    let toolRuns = 0;
    const provider: Provider = {
      name: `classifier-${mode}`,
      estimateTokens: () => 0,
      async *send(req): AsyncIterable<ProviderEvent> {
        sends += 1;
        if (sends === 1) {
          yield { type: 'tool_call', call: { id: 'classified', name: 'echo', input: { msg: mode } } };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
        classifierEntered();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        if (!req.signal?.aborted) {
          yield { type: 'text', delta: 'ALLOW | safe' };
          yield { type: 'done', stopReason: 'end_turn' };
        }
      },
    };
    const hardAbort = new AbortController();
    const { loop, context } = buildLoop(
      provider,
      [echoTool(() => (toolRuns += 1))],
      new AutoApproveGate(),
      { autoClassifier: true, signal: hardAbort.signal, parallelTools: false },
    );

    const running = loop.run();
    await classifierStarted;
    if (mode === 'steer') loop.requestSteer();
    else hardAbort.abort();
    const result = await running;

    assert.equal(result.stopReason, 'interrupted', mode);
    assert.equal(toolRuns, 0, `${mode}: tool.run was never invoked`);
    const paired = context.messages().flatMap((m) => m.content).find(
      (b) => b.type === 'tool_result' && b.toolCallId === 'classified',
    );
    assert.ok(paired && paired.type === 'tool_result' && !paired.ok, `${mode}: tool_use remains paired`);
  }
});

test('Responses opaque reasoning survives a tool turn and serialized resume without transcript leakage', async () => {
  const item: ResponsesReasoningItem = {
    type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'Inspect the file.' }],
    encrypted_content: 'opaque-resume-fixture', status: 'completed',
  };
  let observedSecondTurn = false;
  const provider = new MockProvider([
    [
      { type: 'thinking', delta: 'Inspect the file.' },
      { type: 'response_reasoning_item', item },
      { type: 'tool_call', call: { id: 'call_fixture', name: 'echo', input: { msg: 'safe' } } },
      { type: 'done', stopReason: 'tool_use' },
    ],
    (messages) => {
      const assistant = messages.find((message) => message.role === 'assistant');
      assert.deepEqual(assistant?.responsesReasoning, { model: 'mock', items: [item] });
      observedSecondTurn = true;
      return [{ type: 'text', delta: 'Finished.' }, { type: 'done', stopReason: 'end_turn' }];
    },
  ]);
  const { loop, context, events } = buildLoop(provider, [echoTool(() => {})], new AutoApproveGate());
  assert.equal((await loop.run()).stopReason, 'end_turn');
  assert.equal(observedSecondTurn, true);
  assert.equal(JSON.stringify(events).includes(item.encrypted_content!), false, 'opaque wire state never goes onto the event bus');
  const restored = hydrateContext(JSON.parse(JSON.stringify(serializeContext(context))), {
    contextBudget: 1_000_000, triggerRatio: 0.75, keepLastTurns: 6,
  });
  const body = buildResponsesBody({
    model: 'mock', system: 'fixture', tools: [], messages: restored.messages(), maxOutputTokens: 1024,
  }, 'mock', true, { chatgptPlan: true });
  const input = body.input as Array<Record<string, unknown>>;
  const reasoningIndex = input.findIndex((entry) => entry.type === 'reasoning');
  const callIndex = input.findIndex((entry) => entry.type === 'function_call');
  const resultIndex = input.findIndex((entry) => entry.type === 'function_call_output');
  assert.ok(reasoningIndex >= 0 && reasoningIndex < callIndex && callIndex < resultIndex);
  assert.equal(input[reasoningIndex]?.encrypted_content, 'opaque-resume-fixture');
});

test('failed Responses turns discard opaque continuation state and tool intent', async () => {
  let toolRuns = 0;
  const provider = new MockProvider([[
    { type: 'response_reasoning_item', item: { type: 'reasoning', id: 'rs_partial', summary: [], encrypted_content: 'discard-this' } },
    { type: 'tool_call', call: { id: 'partial_call', name: 'echo', input: { msg: 'do not run' } } },
    { type: 'text', delta: 'Partial prose.' },
    { type: 'error', code: 'subscription_sharing_usage_limit_exceeded', recoverable: false, message: 'Plan limit.' },
    { type: 'done', stopReason: 'end_turn' },
  ]]);
  const { loop, context } = buildLoop(provider, [echoTool(() => toolRuns++)], new AutoApproveGate());
  assert.equal((await loop.run()).stopReason, 'provider_error');
  assert.equal(toolRuns, 0);
  assert.equal(context.messages().some((message) => message.responsesReasoning), false);
  assert.equal(context.messages().some((message) => message.content.some((block) => block.type === 'tool_use')), false);
});

test('explicit account providers suppress automatic fallback for both error frames and throws', async () => {
  for (const throws of [false, true]) {
    let sends = 0;
    let fallbacks = 0;
    const provider: Provider = {
      name: 'account-fixture', allowAutomaticFallback: false, estimateTokens: () => 0,
      async *send(): AsyncIterable<ProviderEvent> {
        sends++;
        if (throws) throw new Error('http_503: unavailable');
        yield { type: 'error', code: 'http_503', message: 'Unavailable.', recoverable: false };
        yield { type: 'done', stopReason: 'end_turn' };
      },
    };
    const { loop, events } = buildLoop(provider, [], new AutoApproveGate(), {
      models: [
        { label: 'primary', provider: 'mock', model: 'mock', fallback: 'paid' },
        { label: 'paid', provider: 'openai', model: 'paid-model' },
      ],
      fallbackModel: 'paid',
      resolveFallback: async () => {
        fallbacks++;
        return { provider: new MockProvider(), model: 'paid-model' };
      },
    });
    if (throws) await assert.rejects(loop.run(), /http_503/);
    else assert.equal((await loop.run()).stopReason, 'provider_error');
    assert.equal(sends, 1);
    assert.equal(fallbacks, 0);
    assert.equal(events.some((event) => event.type === 'model_fallback'), false);
  }
});

test('plan capability errors naming token caps do not trigger overflow retries', async () => {
  let sends = 0;
  const provider: Provider = {
    name: 'plan-fixture', allowAutomaticFallback: false, estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends++;
      yield { type: 'error', recoverable: false, code: 'subscription_sharing_unsupported_capability', message: 'Unsupported parameter max_output_tokens.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop } = buildLoop(provider, [], new AutoApproveGate());
  assert.equal((await loop.run()).stopReason, 'provider_error');
  assert.equal(sends, 1);
});

// ── Steering: a queued message with TEXT continues the turn instead of ending it ──────────────

test('steering with text injects it at the next boundary and CONTINUES the same turn', async () => {
  // Request 1 streams text, then blocks until the steer aborts it.
  let ready!: () => void;
  const streamReady = new Promise<void>((resolve) => (ready = resolve));
  let sends = 0;
  let promptOnSecondRequest = '';
  const provider: Provider = {
    name: 'steer-continue',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      sends += 1;
      if (sends === 1) {
        yield { type: 'text', delta: 'Looking into it.' };
        ready();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      promptOnSecondRequest = req.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
        .join('\n');
      yield { type: 'text', delta: 'Steered: checking the other path.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events, context } = buildLoop(provider, [], new AutoApproveGate());

  const running = loop.run();
  await streamReady;
  assert.equal(loop.requestSteer('also check /etc/hosts'), true, 'text steer is accepted');
  const res = await running;

  // The turn did not end — it continued with a fresh request in the SAME run.
  assert.equal(sends, 2, 'a second provider request is made inside the same turn');
  assert.equal(res.stopReason, 'end_turn');
  assert.match(res.finalAnswer, /Steered:/);
  assert.match(promptOnSecondRequest, /also check \/etc\/hosts/, 'the steer text reached the model');
  // Announced exactly once, and the text is in history exactly once (no host re-delivery).
  assert.equal(events.filter((e) => e.type === 'steer_applied').length, 1);
  const occurrences = context
    .messages()
    .flatMap((m) => m.content)
    .filter((b) => b.type === 'text' && b.text === 'also check /etc/hosts').length;
  assert.equal(occurrences, 1, 'steer text appears in history exactly once');
});

test('a bare interrupt still stops the turn (ESC / no text) — the escape is unchanged', async () => {
  let ready!: () => void;
  const streamReady = new Promise<void>((resolve) => (ready = resolve));
  let sends = 0;
  const provider: Provider = {
    name: 'steer-bare',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'text', delta: 'Working.' };
      ready();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
  const { loop, events } = buildLoop(provider, [], new AutoApproveGate());
  const running = loop.run();
  await streamReady;
  assert.equal(loop.requestSteer(), false, 'bare interrupt takes no text');
  const res = await running;
  assert.equal(res.stopReason, 'interrupted');
  assert.equal(sends, 1, 'no further request is made');
  assert.equal(events.some((e) => e.type === 'steer_applied'), false);
});

test('steer does not poison later requests: the pre-steer abort latch is gone', async () => {
  // Regression for the one-way latch: modelSignal was built once with AbortSignal.any(), so after
  // ONE steer every later request arrived pre-aborted and the turn could only end.
  let steerDone = false;
  let sends = 0;
  const provider: Provider = {
    name: 'steer-latch',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      sends += 1;
      if (!steerDone) {
        steerDone = true;
        yield { type: 'text', delta: 'Start.' };
        // Abort ourselves while the loop is mid-request.
        setImmediate(() => loop.requestSteer('narrow it to reads only'));
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      // Oversized input, held inside the request, proves THIS request was not born aborted.
      assert.equal(req.signal?.aborted, false, 'later requests must not inherit the steer abort');
      yield { type: 'text', delta: 'Narrowed.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop } = buildLoop(provider, [], new AutoApproveGate(), {});
  const res = await loop.run();
  assert.equal(sends, 2);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.finalAnswer, 'Narrowed.');
});

test('a second steer while one is pending is refused, so each message gets its own reply', async () => {
  let ready!: () => void;
  const streamReady = new Promise<void>((resolve) => (ready = resolve));
  let sends = 0;
  let saw = '';
  const provider: Provider = {
    name: 'steer-multi',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      sends += 1;
      if (sends === 1) {
        ready();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      saw = req.messages.at(-1)!.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      yield { type: 'text', delta: 'ok' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const { loop, events, context } = buildLoop(provider, [], new AutoApproveGate());
  const running = loop.run();
  await streamReady;
  // The first steer is accepted and its text is in flight for injection.
  assert.equal(loop.requestSteer('first'), true, 'first steer is accepted and carries its text');
  // The second is REFUSED rather than folded in. Folding two messages into one injected turn
  // would answer them as a single message, so the second user message would never get its own
  // reply. Returning false hands delivery back to the host's FIFO, which runs it as the next turn
  // in submission order.
  assert.equal(loop.requestSteer('second'), false, 'second steer is refused, not folded in');
  await running;
  assert.equal(saw, 'first', 'only the accepted steer is injected');
  // Two user messages total: the original prompt, plus exactly ONE injected steer. The refused
  // second steer must not add a third.
  assert.equal(context.messages().filter((m) => m.role === 'user').length, 2, 'one injected user message');
  assert.equal(events.filter((e) => e.type === 'steer_applied').length, 1, 'one event, for host FIFO dedupe');
});

test('a capped batch pairs every slot with a failure and only runs the complete reissue', async () => {
  const runs: string[] = [];
  const provider = new MockProvider([
    [
      { type: 'tool_call', call: { id: 'first', name: 'echo', input: { msg: 'partial' } } },
      { type: 'tool_call', call: { id: 'second', name: 'echo', input: {} } },
      { type: 'done', stopReason: 'max_tokens' },
    ],
    (messages) => {
      const pairs = messages.at(-1)!.content;
      assert.deepEqual(pairs.map((b) => b.type === 'tool_result' && b.toolCallId), ['first', 'second']);
      for (const b of pairs) {
        assert.ok(b.type === 'tool_result' && !b.ok);
        assert.match(b.content, /not executed.*output token limit/i);
      }
      return [
        { type: 'tool_call', call: { id: 'new', name: 'echo', input: { msg: 'complete' } } },
        { type: 'done', stopReason: 'tool_use' },
      ];
    },
    [{ type: 'text', delta: 'done' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const { loop, events } = buildLoop(provider, [echoTool((m) => runs.push(m))], new AutoApproveGate());
  assert.equal((await loop.run()).stopReason, 'end_turn');
  assert.deepEqual(runs, ['complete']);
  assert.equal(events.filter((e) => e.type === 'tool_denied').length, 2);
});

test('repeated truncation exhausts the repair budget without dispatching or orphaning calls', async () => {
  let requests = 0;
  let runs = 0;
  const provider = new MockProvider([() => [
    { type: 'tool_call', call: { id: String(++requests), name: 'echo', input: { msg: 'partial' } } },
    { type: 'done', stopReason: 'max_tokens' },
  ]], true);
  const { loop, context } = buildLoop(provider, [echoTool(() => runs++)], new AutoApproveGate());
  assert.equal((await loop.run()).stopReason, 'max_tokens');
  assert.equal(requests, 4);
  assert.equal(runs, 0);
  const last = context.messages().at(-1)!.content[0]!;
  assert.ok(last.type === 'tool_result' && last.toolCallId === '4' && !last.ok);
});

test('a cap or refusal cannot promote a printed tool call or trigger JSON repair', async () => {
  for (const stopReason of ['refusal', 'max_tokens'] as const) {
    const provider = new MockProvider([[
      { type: 'text', delta: 'call:echo{"msg":"example"}' },
      { type: 'error', code: 'bad_tool_json', message: 'missing arguments', recoverable: true },
      { type: 'done', stopReason },
    ]]);
    const { loop, events } = buildLoop(provider, [echoTool(() => assert.fail())], new AutoApproveGate());
    assert.equal((await loop.run()).stopReason, stopReason);
    assert.equal(events.some((e) => e.type === 'tool_start' || e.type === 'retry'), false);
  }
});

test('mixed batches charge one repair per turn and keep the successful sibling results', async () => {
  let requests = 0;
  const runs: string[] = [];
  const provider = new MockProvider([() => [
    { type: 'tool_call', call: { id: String(++requests), name: 'echo', input: { msg: String(requests) } } },
    { type: 'error', code: 'bad_tool_json', message: 'invalid arguments', recoverable: true },
    { type: 'error', code: 'nameless_tool_call', message: 'no tool name', recoverable: true },
    { type: 'done', stopReason: 'tool_use' },
  ]], true);
  const { loop, context, events } = buildLoop(provider, [echoTool((m) => runs.push(m))], new AutoApproveGate());
  assert.equal((await loop.run()).stopReason, 'fatal_tool_error');
  assert.deepEqual(runs, ['1', '2', '3', '4']);
  assert.equal(events.filter((e) => e.type === 'retry').length, 3);
  const blocks = context.messages().flatMap((m) => m.content);
  assert.equal(blocks.filter((b) => b.type === 'tool_result' && b.ok).length, 4);
  assert.equal(blocks.filter((b) => b.type === 'text' && b.text.includes('Re-send')).length, 3);
});

const thinkingTrip = {
  type: 'error', code: 'repetition_loop', recoverable: true, loopChannel: 'thinking',
  message: 'Stopped repeated reasoning.',
} as const;

test('a local reasoning loop gets one charged recovery request with a temporary note and no failed output', async () => {
  const first: ProviderEvent[] = [
    { type: 'thinking', delta: 'discarded trace' },
    { type: 'reasoning_block', field: 'reasoning_content', text: 'discarded trace' },
    { type: 'usage', inputTokens: 10, outputTokens: 25 },
    thinkingTrip,
  ];
  let sends = 0;
  const provider: Provider = {
    name: 'mock', estimateTokens: () => 10,
    async *send(req) {
      sends++;
      assert.equal(req.model, 'mock');
      assert.equal(req.messages.some((m) => m.loopGuard), sends === 2);
      assert.doesNotMatch(JSON.stringify(req.messages), /discarded trace/);
      if (sends === 1) {
        yield* first;
      } else if (sends === 2) {
        assert.match(JSON.stringify(req.messages.at(-1)), /Do not restate the plan/);
        yield { type: 'tool_call', call: { name: 'echo', id: 'ok', input: { msg: 'hello' } } };
        yield { type: 'done', stopReason: 'tool_use' };
      } else {
        yield { type: 'text', delta: 'Finished.' };
        yield { type: 'done', stopReason: 'end_turn' };
      }
    },
  };
  const runs: string[] = [];
  const { loop, budget, events, context } = buildLoop(provider, [echoTool((m) => runs.push(m))], new AutoApproveGate());
  const result = await loop.run();
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.finalAnswer, 'Finished.');
  assert.equal(sends, 3);
  assert.deepEqual(runs, ['hello']);
  assert.equal(budget.snapshot(Date.now()).iterations, 3);
  assert.equal(budget.snapshot(Date.now()).totalTokens, 35);
  assert.equal(events.filter((e) => e.type === 'finding' && e.title === 'Reasoning loop stopped').length, 1);
  assert.ok(!events.some((e) => e.type === 'error' || e.type === 'reasoning_done'));
  assert.deepEqual(events.filter((e) => e.type === 'resource_usage').map((e) => e.record.isRetry), [false, true, false]);
  assert.doesNotMatch(JSON.stringify(context.messages()), /discarded trace|Do not restate the plan/);
});

test('a second reasoning loop or empty retry stops with one error, with no fallback or recovery chain', async () => {
  for (const retry of [thinkingTrip, { type: 'done', stopReason: 'end_turn' } as const,
    { type: 'error', code: 'http_503', message: 'Unavailable.', recoverable: true } as const]) {
    const provider = new MockProvider([[thinkingTrip], [retry]]);
    const { loop, events, budget, context } = buildLoop(provider, [], new AutoApproveGate(), {
      models: [{ provider: 'openai', model: 'alternative', label: 'alternative' }],
      fallbackModel: 'alternative',
      resolveFallback: async () => { throw new Error('must not switch providers on the recovery request'); },
    });
    assert.equal((await loop.run()).stopReason, 'provider_error');
    assert.equal(budget.snapshot(Date.now()).iterations, 2);
    assert.equal(events.filter((e) => e.type === 'error').length, 1);
    assert.ok(!events.some((e) => e.type === 'model_fallback'));
    assert.equal(context.messages().filter((m) => m.role === 'assistant').length, 0);
  }
});

test('repetition retry excludes partial answers and tools, remote errors, disallowed providers and exhausted budgets', async () => {
  const cases: Array<{ before?: ProviderEvent; error?: ProviderEvent; limit?: number; disallowed?: boolean }> = [
    { before: { type: 'text', delta: 'Partial text' } },
    { before: { type: 'thinking', delta: 'partial', mixedOutput: true } },
    { before: { type: 'tool_call_partial', id: '1', name: 'echo', jsonDelta: '' } },
    { before: { type: 'tool_call', call: { name: 'echo', id: '1', input: { msg: 'never' } } } },
    { before: { type: 'error', code: 'bad_tool_json', message: 'bad call', recoverable: true } },
    { error: { ...thinkingTrip, loopChannel: undefined } },
    { error: { ...thinkingTrip, loopChannel: 'tool_args' } },
    { error: { ...thinkingTrip, loopChannel: 'text' } },
    { error: { ...thinkingTrip, recoverable: false } },
    { limit: 1 }, { disallowed: true },
  ];
  for (const { before, error, limit, disallowed } of cases) {
    const provider = new MockProvider([[...(before ? [before] : []), error ?? thinkingTrip]]);
    if (disallowed) Object.assign(provider, { allowAutomaticFallback: false });
    const { loop, events, budget } = buildLoop(provider, [echoTool(() => assert.fail('unexpected dispatch'))], new AutoApproveGate(), { maxIterations: limit });
    assert.equal((await loop.run()).stopReason, 'provider_error');
    assert.equal(budget.snapshot(Date.now()).iterations, 1);
    assert.ok(!events.some((e) => e.type === 'tool_start' || (e.type === 'finding' && e.title === 'Reasoning loop stopped')));
    assert.ok(events.some((e) => e.type === 'error' && e.message.includes('repetition_loop')));
  }
});

test('cancelling a thinking-only loop before retry prevents the second request', async () => {
  let sends = 0;
  const controller = new AbortController();
  const provider: Provider = {
    name: 'mock', estimateTokens: () => 1,
    async *send() {
      sends++;
      yield thinkingTrip;
      controller.abort();
    },
  };
  const { loop, events } = buildLoop(provider, [], new AutoApproveGate(), { signal: controller.signal });
  assert.equal((await loop.run()).stopReason, 'interrupted');
  assert.equal(sends, 1);
  assert.ok(!events.some((event) => event.type === 'error' || event.type === 'tool_start'));
});

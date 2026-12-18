import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { AgentLoop, type LoopDeps } from '../src/agent/loop.js';
import { Context } from '../src/agent/context.js';
import { Budget } from '../src/agent/budget.js';
import { AutoApproveGate } from '../src/agent/approval.js';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { fail, ok } from '../src/tools/types.js';
import { verificationFailure, VERIFICATION_FAILED } from '../src/tools/verification.js';
import { toOpenAIMessages } from '../src/provider/openai.js';
import type { Provider, ProviderEvent } from '../src/provider/provider.js';

type Action = 'a' | 'b' | 'read' | 'write' | 'other' | 'changed' | number;
const check = (action: Action) =>
  typeof action === 'number' || action === 'other' || action === 'changed';

async function replay(
  actions: Action[],
  opts: {
    changingReads?: boolean;
    loopGuard2?: LoopDeps['loopGuard2'];
    notifyAt?: number;
  } = {},
) {
  const registry = new ToolRegistry();
  const bus = new EventBus();
  const events: LoopEvent[] = [];
  bus.on((e) => events.push(e));
  const context = new Context({ contextBudget: 1000000, triggerRatio: 0.75, keepLastTurns: 6 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'fixture' }] });
  const wire: number[] = [];
  let n = 0;
  const provider: Provider = {
    name: 'mock',
    estimateTokens: () => 1,
    async *send(req): AsyncIterable<ProviderEvent> {
      const messages = toOpenAIMessages(req, 'mock', {
        preserveProviderReasoning: true,
        reasoningRoundtrip: 'turn',
      });
      wire.push(messages.filter((m) => m.role === 'assistant' && m.reasoning_content).length);
      const action = actions[n++];
      if (action === undefined) {
        yield { type: 'text', delta: 'Stopped to report the blocker.' };
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      const name = check(action) ? 'run_shell' : action === 'read' ? 'read_file' : 'multi_edit';
      const input = check(action)
        ? {
            command: `pytest ${action === 'other' ? 'other' : 'suite'} -q 2>&1 | tail -${typeof action === 'number' ? action : 20}`,
          }
        : { arg: action };
      yield { type: 'reasoning_block', field: 'reasoning_content', text: 'plan ' + n };
      yield { type: 'tool_call', call: { id: 'c' + n, name, input } };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  for (const name of ['multi_edit', 'read_file', 'run_shell']) {
    registry.register({
      name,
      risk: 'read',
      description: 'in-memory fixture',
      inputSchema: z.object({ command: z.string().optional(), arg: z.string().optional() }),
      async run({ arg, command }) {
        if (command) {
          const stdout = `=== ${actions[n - 1] === 'changed' ? 2 : 3} failed, 5 passed in 0.0${n}s ===`;
          const message = verificationFailure(command, stdout, '');
          assert.ok(message);
          return {
            ...fail(name, 'read', 0, VERIFICATION_FAILED, message),
            data: { stdout, stderr: '', exitCode: 0 },
          };
        }
        if (arg === 'read')
          return ok(name, 'read', 0, opts.changingReads ? String(n) : 'unchanged');
        if (arg === 'write') return ok(name, 'read', 0, 'edit applied');
        return fail(name, 'read', 0, 'no_match', 'no changes for ' + arg);
      },
    });
  }
  const loop = new AgentLoop(
    {
      provider,
      registry,
      gate: new AutoApproveGate(),
      bus,
      context,
      loopGuard2: opts.loopGuard2,
      budget: new Budget({ maxIterations: 25 }, 'mock', {}, Date.now()),
      signal: new AbortController().signal,
      model: 'mock',
      system: 'fixture',
      maxOutputTokens: 1024,
      workspaceRoot: process.cwd(),
      dryRun: false,
      maxToolResultChars: 16384,
      contextBudget: 1000000,
      pendingNotifications: {
        size: () => (opts.notifyAt === n ? 1 : 0),
        drain: () => (opts.notifyAt === n ? ['new information'] : []),
      },
    },
    'full',
  );
  const res = await loop.run();
  const results = context.messages().filter((m) => m.content.some((b) => b.type === 'tool_result'));
  const notices = events.filter((e) => e.type === 'finding' && e.title === 'Alternating tool loop');
  return { res, results, notices, events, wire };
}

test('two alternating failed actions get a warning then a paired stop, and stale reasoning drops on the warning', async () => {
  const { res, results, wire, notices } = await replay(['a', 'b', 'a', 'b', 'a', 'b', 'write']);
  assert.equal(res.stopReason, 'fatal_tool_error');
  assert.equal(results.length, 6);
  assert.equal(results[3]!.loopGuard, true);
  assert.equal(results[5]!.loopGuard, true);
  assert.equal(wire[3], 3);
  assert.equal(wire[4], 0);
  assert.ok(notices.length >= 2);
  for (const [i, result] of results.entries()) {
    const b = result.content[0]!;
    assert.ok(b.type === 'tool_result' && !b.ok && b.toolCallId === 'c' + (i + 1));
  }
});

test('unchanged reads and a failed edit can alternate, while changed results and new input interrupt a cycle', async () => {
  const actions: Action[] = ['a', 'read', 'a', 'read', 'a', 'read'];
  assert.equal((await replay(actions)).res.stopReason, 'fatal_tool_error');
  assert.equal((await replay(actions, { changingReads: true })).notices.length, 0);
  assert.equal((await replay(actions, { notifyAt: 3 })).notices.length, 0);
  assert.equal((await replay(actions, { loopGuard2: { nudge: 0, fatal: 0 } })).notices.length, 0);
  const progress = await replay(['a', 'read', 'a', 'write', 'a', 'read']);
  assert.equal(progress.res.stopReason, 'end_turn');
  assert.equal(progress.notices.length, 0);
});

test('failed checks with a changed preview and an unsuccessful edit prompt a correction, never a hard stop on counts alone', async () => {
  const { res, notices, results, wire } = await replay([30, 'a', 'read', 25, 'b', 20, 'write']);
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(notices.length, 2);
  assert.equal(results[3]!.loopGuard, true);
  assert.equal(wire[4], 0);
  assert.equal(wire[5], 1);
  assert.ok(
    results[3]!.content.some((b) => b.type === 'text' && b.text.includes('No successful edit')),
  );
  for (const actions of [
    [30, 'a', 'changed'],
    [30, 'a', 'other'],
    [30, 'a', 'write', 20],
    [20, 25],
  ] as Action[][]) {
    assert.equal((await replay(actions)).notices.length, 0);
  }
});

test('the single-call guard marks a reasoning boundary without dropping tool pairs or blocking recovery', async () => {
  const { res, wire, results } = await replay(['a', 'a', 'a', 'write']);
  assert.deepEqual(wire, [0, 1, 2, 0, 1]);
  assert.equal(results[2]!.loopGuard, true);
  assert.equal(res.stopReason, 'end_turn');
});

test('the cumulative guard counts refusals through attempt six, even across changing output widths', async () => {
  const { res, results, notices, wire, events } = await replay([
    'a',
    10,
    'a',
    11,
    'a',
    12,
    'a',
    13,
    'a',
    14,
    'a',
  ]);
  assert.equal(res.stopReason, 'fatal_tool_error');
  assert.equal(events.filter((e) => e.type === 'tool_denied').length, 3);
  assert.equal(results[6]!.loopGuard, true);
  assert.equal(wire[7], 0);
  assert.ok(notices.length >= 3);
  assert.equal(results.length, 11);
});

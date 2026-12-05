import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { redactString, getSecretScanRules } from '../src/util/redact.js';
import { attachBgAgentDelivery, formatTaskNotification } from '../src/agent/busListeners.js';
import { AgentLoop, type LoopDeps } from '../src/agent/loop.js';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { Budget } from '../src/agent/budget.js';
import { Context } from '../src/agent/context.js';
import { AutoApproveGate } from '../src/agent/approval.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { Tool } from '../src/tools/types.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';

function makeTool(
  name: string,
  risk: 'read' | 'write',
  runImpl: (input: { arg: string }) => string,
): Tool<{ arg: string }> {
  return {
    name,
    description: `mock ${name}`,
    risk,
    inputSchema: z.object({ arg: z.string() }),
    async run(input) {
      return {
        ok: true,
        summary: runImpl(input),
        meta: { tool: name, durationMs: 1, risk },
      };
    },
  };
}

function makeDeps(overrides: Partial<LoopDeps> & { provider: Provider; registry: ToolRegistry }): LoopDeps {
  const bus = overrides.bus ?? new EventBus();
  const context =
    overrides.context ??
    new Context({ contextBudget: 1_000_000, triggerRatio: 0.75, keepLastTurns: 6 });
  if (context.messages().length === 0) {
    context.pinTask({ role: 'user', content: [{ type: 'text', text: 'do the task' }] });
  }
  return {
    gate: new AutoApproveGate(),
    bus,
    budget: new Budget({ maxIterations: 30 }, 'mock', { mock: { input: 1, output: 1 } }, Date.now()),
    context,
    signal: new AbortController().signal,
    model: 'mock',
    system: 'test',
    maxOutputTokens: 1024,
    workspaceRoot: process.cwd(),
    dryRun: false,
    maxToolResultChars: 16384,
    contextBudget: 1_000_000,
    sleep: async () => {},
    ...overrides,
  };
}

test('redactString does not mangle task-notification while still redacting real sk- keys', () => {
  const notif = formatTaskNotification({
    taskId: 'agent_1',
    fromSubagent: 'general-purpose',
    status: 'partial',
    stopReason: 'max_iterations',
    answer: 'INCOMPLETE — hit ceiling. Results will arrive as task-notification.',
  });
  const cleaned = redactString(notif);
  assert.ok(cleaned.includes('<task-notification '), `opening tag mangled: ${cleaned}`);
  assert.ok(cleaned.includes('</task-notification>'), `closing tag mangled: ${cleaned}`);
  assert.ok(cleaned.includes('task-notification.'), `prose mangled: ${cleaned}`);
  assert.ok(!cleaned.includes('ta[REDACTED]'), `must not produce ta[REDACTED]: ${cleaned}`);

  for (const sample of [
    'sk-proj-abcdefghijkl123456',
    'OPENAI_API_KEY=sk-ant-api03-1234567890ab',
    '"sk-or-v1-abcdef1234567890"',
    'token: sk-live-1234567890abcdef',
  ]) {
    const out = redactString(sample);
    assert.ok(out.includes('[REDACTED]'), `real sk- key missed: ${sample} -> ${out}`);
    assert.ok(!out.includes('123456'), `raw key survived: ${sample} -> ${out}`);
  }

  const rule = getSecretScanRules().find((r) => r.id === 'provider-api-key');
  assert.ok(rule, 'provider-api-key rule exists');
  assert.equal(notif.match(rule.pattern), null, 'secret scan rule must not flag task-notification');
  assert.notEqual('key=sk-live-abcdefghijklmnop'.match(rule.pattern), null, 'secret scan rule still flags real key');
});

test('mid-turn pendingNotifications drains at paired tool boundary so active parent sees max_iterations immediately', async () => {
  const bus = new EventBus();
  const context = new Context({ contextBudget: 1_000_000, triggerRatio: 0.75, keepLastTurns: 6 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'run bg agents' }] });
  const pendingNotifications = attachBgAgentDelivery(bus, context);

  let turn = 0;
  let sawNotificationOnTurn2 = false;
  let toolResultsFirstOnTurn2 = false;
  const registry = new ToolRegistry();
  registry.register(
    makeTool('read_file', 'read', () => {
      // Simulate background sub-agent hitting max_iterations while parent's tool is running.
      bus.emit({
        type: 'task_notification',
        taskId: 'agent_bg_1',
        fromSubagent: 'general-purpose',
        status: 'partial',
        stopReason: 'max_iterations',
        answer: 'INCOMPLETE — sub-agent stopped by max_iterations (80/80).',
      });
      return 'file contents';
    }),
  );

  const provider: Provider = {
    name: 'mid-turn-notif',
    estimateTokens: () => 0,
    async *send(req): AsyncIterable<ProviderEvent> {
      turn += 1;
      if (turn === 1) {
        yield { type: 'tool_call', call: { id: 'c1', name: 'read_file', input: { arg: 'a.ts' } } };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      const lastMsg = req.messages[req.messages.length - 1];
      if (lastMsg && lastMsg.role === 'user') {
        const blocks = lastMsg.content;
        toolResultsFirstOnTurn2 = blocks[0]?.type === 'tool_result';
        const texts = blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
        sawNotificationOnTurn2 =
          texts.includes('<task-notification ') &&
          texts.includes('agent_bg_1') &&
          texts.includes('max_iterations');
      }
      yield { type: 'text', delta: 'Saw sub-agent hit max_iterations; taking over.' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };

  const loop = new AgentLoop(makeDeps({ provider, registry, bus, context, pendingNotifications }), 'full');
  const res = await loop.run();
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(turn, 2, 'parent received notification on turn 2 without waiting for turn end');
  assert.equal(toolResultsFirstOnTurn2, true, 'tool_result stays before appended notification text');
  assert.equal(sawNotificationOnTurn2, true, 'parent saw intact <task-notification> mid-turn');
  assert.equal(pendingNotifications.size(), 0, 'queue was drained mid-turn');
});

test('loop guard v3a breaks repeating succeeding multi-tool polling batches (nudge at 4, fatal at 8)', async () => {
  let execCount = 0;
  const registry = new ToolRegistry();
  registry.register(makeTool('read_file', 'read', ({ arg }) => { execCount += 1; return `ok:${arg}`; }));
  registry.register(makeTool('grep', 'read', ({ arg }) => { execCount += 1; return `match:${arg}`; }));
  registry.register(makeTool('glob', 'read', ({ arg }) => { execCount += 1; return `glob:${arg}`; }));

  const bus = new EventBus();
  const denials: string[] = [];
  bus.on((e: LoopEvent) => {
    if (e.type === 'tool_denied') denials.push(e.reason);
  });

  let sends = 0;
  const provider: Provider = {
    name: 'polling-batch',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      sends += 1;
      yield { type: 'tool_call', call: { id: `r_${sends}`, name: 'read_file', input: { arg: 'status' } } };
      yield { type: 'tool_call', call: { id: `g_${sends}`, name: 'grep', input: { arg: 'cargo' } } };
      yield { type: 'tool_call', call: { id: `l_${sends}`, name: 'glob', input: { arg: '*' } } };
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };

  const loop = new AgentLoop(makeDeps({ provider, registry, bus }), 'full');
  const res = await loop.run();
  assert.equal(res.stopReason, 'fatal_tool_error', 'runaway parallel polling batch terminates cleanly');
  assert.equal(sends, 8, 'nudges on turns 4..7 and stops on turn 8');
  assert.equal(execCount, 9, 'only the first 3 batches (9 calls) actually executed; turns 4..8 were refused');
  assert.ok(denials.some((r) => /repeated identical tool batch/.test(r)), 'emitted batch loop guard denial');
});

test('loop guard v3b breaks interleaved identical-output read polls and resets on a succeeding write', async () => {
  let readExecs = 0;
  let writeDone = false;
  const registry = new ToolRegistry();
  registry.register(makeTool('read_file', 'read', ({ arg }) => { readExecs += 1; return `same:${arg}`; }));
  registry.register(makeTool('grep', 'read', ({ arg }) => `other:${arg}`));
  registry.register(makeTool('write_file', 'write', () => { writeDone = true; return 'written'; }));

  // Part 1: write between reads resets the counter, so 3 reads -> write -> 3 reads all execute cleanly.
  let step1 = 0;
  const providerWithWrite: Provider = {
    name: 'read-write-read',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      step1 += 1;
      if (step1 === 1 || step1 === 3 || step1 === 5 || step1 === 7 || step1 === 9) {
        yield { type: 'tool_call', call: { id: `rf_${step1}`, name: 'read_file', input: { arg: 'foo.ts' } } };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      if (step1 === 2 || step1 === 4 || step1 === 8) {
        yield { type: 'tool_call', call: { id: `gr_${step1}`, name: 'grep', input: { arg: `q${step1}` } } };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      if (step1 === 6) {
        yield { type: 'tool_call', call: { id: 'wf_6', name: 'write_file', input: { arg: 'foo.ts' } } };
        yield { type: 'done', stopReason: 'tool_use' };
        return;
      }
      yield { type: 'text', delta: 'done' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const res1 = await new AgentLoop(makeDeps({ provider: providerWithWrite, registry }), 'full').run();
  assert.equal(res1.stopReason, 'end_turn');
  assert.equal(writeDone, true);
  assert.equal(readExecs, 5, 'succeeding write cleared read-poll count so post-write reads executed');

  // Part 2: interleaved read_file(same) <-> grep(unique) with NO writes nudges at 4th read and fatals at 8th.
  let readExecs2 = 0;
  const registry2 = new ToolRegistry();
  registry2.register(makeTool('read_file', 'read', () => { readExecs2 += 1; return 'unchanged body'; }));
  registry2.register(makeTool('grep', 'read', ({ arg }) => `varied:${arg}`));
  let step2 = 0;
  const providerLoop: Provider = {
    name: 'interleaved-read-loop',
    estimateTokens: () => 0,
    async *send(): AsyncIterable<ProviderEvent> {
      step2 += 1;
      if (step2 % 2 === 1) {
        yield { type: 'tool_call', call: { id: `r_${step2}`, name: 'read_file', input: { arg: 'same.ts' } } };
      } else {
        yield { type: 'tool_call', call: { id: `g_${step2}`, name: 'grep', input: { arg: `p_${step2}` } } };
      }
      yield { type: 'done', stopReason: 'tool_use' };
    },
  };
  const res2 = await new AgentLoop(makeDeps({ provider: providerLoop, registry: registry2 }), 'full').run();
  assert.equal(res2.stopReason, 'fatal_tool_error', 'interleaved identical-output read loop stops cleanly');
  assert.equal(readExecs2, 3, 'only 3 identical reads executed; attempts 4..8 were refused');
});

test('compaction summarizer requests >= 8192 maxOutputTokens and effort low so thinking models do not starve', async () => {
  const ctx = new Context({ contextBudget: 1000, triggerRatio: 0.5, keepLastTurns: 1 });
  ctx.pinTask({ role: 'user', content: [{ type: 'text', text: 'initial objective' }] });
  for (let i = 0; i < 6; i++) {
    ctx.append({ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(400) }] });
    ctx.append({ role: 'user', content: [{ type: 'text', text: 'y'.repeat(400) }] });
  }
  let capturedReq: CompletionRequest | undefined;
  const provider: Provider = {
    name: 'thinking-compactor',
    estimateTokens: (msgs) => msgs.reduce((n, m) => n + JSON.stringify(m).length / 4, 0),
    async *send(req): AsyncIterable<ProviderEvent> {
      capturedReq = req;
      yield { type: 'thinking', delta: 'brief summary reasoning...' };
      yield { type: 'text', delta: '1. TASK — initial objective\n2. ALREADY DONE — test\n3. DECISIONS & FACTS — none\n4. CURRENT WORK — test\n5. NEXT STEP — continue' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const outcome = await ctx.maybeSummarize(provider, 'PermaFrost', true);
  assert.equal(outcome, 'summarized');
  assert.ok(capturedReq, 'summarizer request sent');
  assert.ok(capturedReq.maxOutputTokens >= 8192, `expected >= 8192 maxOutputTokens, got ${capturedReq.maxOutputTokens}`);
  assert.equal(capturedReq.effort, 'low', 'compaction summarizer should use low effort');
});

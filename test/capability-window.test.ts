import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AgentLoop, type LoopDeps } from '../src/agent/loop.js';
import { Budget } from '../src/agent/budget.js';
import { Context } from '../src/agent/context.js';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { TodoList } from '../src/agent/todo.js';
import { makeTodoTool } from '../src/tools/todo.js';
import type { ApprovalGate, ApprovalRequest } from '../src/agent/approval.js';
import { AutoApproveGate } from '../src/agent/approval.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { makeToolSearch } from '../src/tools/toolSearch.js';
import { ok, type Tool } from '../src/tools/types.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import type { AutonomyLevel } from '../src/safety/permissions.js';
import type { PermissionRule } from '../src/safety/rules.js';

class CaptureProvider implements Provider {
  readonly name = 'capture';
  readonly promptCaching = true;
  readonly requests: CompletionRequest[] = [];
  private sendIndex = 0;
  constructor(private readonly turns: ProviderEvent[][]) {}
  estimateTokens(): number { return 1; }
  async *send(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(structuredClone(request));
    const turn = this.turns[Math.min(this.sendIndex++, this.turns.length - 1)] ?? [];
    for (const event of turn) yield event;
  }
}

const envelopeSchema = z.object({ name: z.string(), input: z.record(z.unknown()) });

function deferredEnvelope(): Tool {
  // The production loop must recognize this narrow envelope and route it internally. This
  // fail-closed fallback ensures the test cannot pass by executing the envelope as a real tool.
  return {
    name: 'deferred_invoke',
    description: 'Invoke a discovered deferred tool through the host admission path.',
    risk: 'read',
    inputSchema: envelopeSchema,
    async run() { return ok('deferred_invoke', 'read', 0, 'host bridge unavailable'); },
  };
}

function targetTool(name = 'hidden_target', deferred = true): Tool<{ value: string }, { value: string }> {
  return {
    name,
    description: 'deferred target fixture',
    risk: 'write',
    deferred,
    inputSchema: z.object({ value: z.string() }),
    async run(input) { return ok(name, 'write', 1, `ran:${input.value}`, { value: input.value }); },
  };
}

function buildLoop(options: {
  provider: Provider;
  tools: Tool[];
  autonomy?: AutonomyLevel;
  gate?: ApprovalGate;
  capabilityWindow?: unknown;
  facts?: () => string;
  todoList?: TodoList;
  permissionRules?: PermissionRule[];
  hooks?: LoopDeps['hooks'];
  signal?: AbortSignal;
}) {
  const registry = new ToolRegistry();
  for (const tool of options.tools) registry.register(tool);
  const bus = new EventBus();
  const events: LoopEvent[] = [];
  bus.on((event) => events.push(event));
  const context = new Context({ contextBudget: 1_000_000, triggerRatio: 0.9, keepLastTurns: 6 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'task' }] });
  const deps = {
    provider: options.provider,
    registry,
    gate: options.gate ?? new AutoApproveGate(),
    bus,
    budget: new Budget({ maxIterations: 20 }, 'mock', { mock: { input: 1, output: 1 } }, Date.now()),
    context,
    signal: options.signal ?? new AbortController().signal,
    model: 'mock',
    system: 'stable-system',
    maxOutputTokens: 1024,
    workspaceRoot: process.cwd(),
    dryRun: false,
    maxToolResultChars: 16_384,
    contextBudget: 1_000_000,
    capabilityWindow: options.capabilityWindow,
    factsProvider: options.facts,
    todoList: options.todoList,
    permissionRules: options.permissionRules,
    hooks: options.hooks,
    sleep: async () => {},
  } as LoopDeps;
  return {
    loop: new AgentLoop(deps, options.autonomy ?? 'full'),
    registry,
    events,
    context,
    deps,
  };
}

function callTurn(name: string, input: unknown): ProviderEvent[] {
  return [
    { type: 'tool_call', call: { id: `call-${name}`, name, input } },
    { type: 'done', stopReason: 'tool_use' },
  ];
}
const finalTurn: ProviderEvent[] = [
  { type: 'text', delta: 'done' },
  { type: 'done', stopReason: 'end_turn' },
];

test('deferred invocation executes the canonical target through direct model admission', async () => {
  let runs = 0;
  const target = targetTool();
  const originalRun = target.run;
  target.run = async (input, ctx) => { runs++; return originalRun(input, ctx); };
  const provider = new CaptureProvider([
    callTurn('deferred_invoke', { name: 'hidden_target', input: { value: 'safe' } }),
    finalTurn,
  ]);
  const { loop, events } = buildLoop({ provider, tools: [target, deferredEnvelope()] });
  const result = await loop.run();

  assert.equal(result.stopReason, 'end_turn');
  assert.equal(runs, 1, 'the target, not the envelope fallback, executes');
  const end = events.find((event) => event.type === 'tool_end');
  assert.ok(end && end.type === 'tool_end');
  assert.equal(end.call.name, 'hidden_target', 'audit identifies the actual target');
  assert.equal(end.result.ok, true);
});

test('direct and deferred invalid input both fail schema validation before execution', async () => {
  for (const deferred of [false, true]) {
    let runs = 0;
    const target = targetTool();
    const originalRun = target.run;
    target.run = async (input, ctx) => { runs++; return originalRun(input, ctx); };
    const provider = new CaptureProvider([
      deferred
        ? callTurn('deferred_invoke', { name: 'hidden_target', input: { value: 42 } })
        : callTurn('hidden_target', { value: 42 }),
      finalTurn,
    ]);
    const { loop, events } = buildLoop({ provider, tools: [target, deferredEnvelope()] });
    await loop.run();
    assert.equal(runs, 0);
    const end = events.find((event) => event.type === 'tool_end');
    assert.ok(end && end.type === 'tool_end');
    assert.equal(end.call.name, 'hidden_target');
    assert.equal(end.result.error?.code, 'invalid_input');
  }
});

test('direct and deferred denial request approval for the target, never the envelope', async () => {
  for (const deferred of [false, true]) {
    const approvals: ApprovalRequest[] = [];
    const gate: ApprovalGate = {
      async request(request) { approvals.push(request); return 'deny'; },
    };
    const provider = new CaptureProvider([
      deferred
        ? callTurn('deferred_invoke', { name: 'hidden_target', input: { value: 'secret' } })
        : callTurn('hidden_target', { value: 'secret' }),
      finalTurn,
    ]);
    const { loop, events } = buildLoop({
      provider,
      tools: [targetTool(), deferredEnvelope()],
      autonomy: 'manual',
      gate,
    });
    await loop.run();
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.call.name, 'hidden_target');
    const denied = events.find((event) => event.type === 'tool_denied');
    assert.ok(denied && denied.type === 'tool_denied');
    assert.equal(denied.call.name, 'hidden_target');
  }
});

test('deferred recursion is rejected and removed targets fail closed', async () => {
  for (const targetName of ['deferred_invoke', 'removed_target']) {
    const provider = new CaptureProvider([
      callTurn('deferred_invoke', { name: targetName, input: {} }),
      finalTurn,
    ]);
    const { loop, registry, events } = buildLoop({ provider, tools: [deferredEnvelope()] });
    if (targetName === 'removed_target') {
      registry.register(targetTool('removed_target'));
      registry.unregister(targetName, { reason: 'mcp-unregister' });
    }
    await loop.run();
    const end = events.find((event) => event.type === 'tool_end');
    assert.ok(end && end.type === 'tool_end');
    assert.equal(end.result.ok, false, 'the envelope fallback must never report success');
    assert.equal(
      end.result.error?.code,
      targetName === 'deferred_invoke' ? 'invalid_input' : 'unknown_tool',
    );
  }
});

test('pre_tool_use denial applies to the deferred target with the same audit identity', async () => {
  const provider = new CaptureProvider([
    callTurn('deferred_invoke', { name: 'hidden_target', input: { value: 'x' } }),
    finalTurn,
  ]);
  const { loop, events } = buildLoop({
    provider,
    tools: [targetTool(), deferredEnvelope()],
    hooks: { pre_tool_use: [{ command: '/bin/false' }] } as LoopDeps['hooks'],
  });
  await loop.run();
  const denied = events.find((event) => event.type === 'tool_denied');
  assert.ok(denied && denied.type === 'tool_denied');
  assert.equal(denied.call.name, 'hidden_target');
});

test('direct and deferred cancellation both return interrupted for the canonical target', async () => {
  for (const deferred of [false, true]) {
    const abort = new AbortController();
    const waiting: Tool = {
      name: 'waiting_target', description: 'waits', risk: 'exec', deferred: true,
      inputSchema: z.object({}),
      async run() { return new Promise(() => {}); },
    };
    const provider = new CaptureProvider([
      deferred
        ? callTurn('deferred_invoke', { name: 'waiting_target', input: {} })
        : callTurn('waiting_target', {}),
      finalTurn,
    ]);
    const { loop, events } = buildLoop({
      provider, tools: [waiting, deferredEnvelope()], signal: abort.signal,
    });
    const timer = setTimeout(() => abort.abort(), 5);
    await loop.run();
    clearTimeout(timer);
    const end = events.find((event) => event.type === 'tool_end');
    assert.ok(end && end.type === 'tool_end');
    assert.equal(end.call.name, 'waiting_target');
    assert.equal(end.result.error?.code, 'interrupted');
  }
});

test('schema-in-result discovery leaves a frozen declaration generation unchanged', async () => {
  const { CapabilityWindow } = await import('../src/agent/capabilityWindow.js');
  const registry = new ToolRegistry();
  registry.register(targetTool());
  const search = makeToolSearch(registry, { mode: 'schema-in-result' });
  registry.register(search);
  const window = new CapabilityWindow({ registry, stableSystem: 'stable-system' });
  const before = window.prepare({ provider: 'capture', model: 'mock' });
  await search.run(
    { query: 'hidden' },
    { workspaceRoot: process.cwd(), signal: new AbortController().signal, log: () => {}, dryRun: false } as never,
  );
  const after = window.prepare({ provider: 'capture', model: 'mock' });
  assert.equal(after.id, before.id);
  assert.equal(after.registryRevision, before.registryRevision);
  assert.deepEqual(after.toolSchemaProjection, before.toolSchemaProjection);
});

test('model, profile, and permission changes invalidate the frozen generation', async () => {
  const { CapabilityWindow } = await import('../src/agent/capabilityWindow.js');
  const registry = new ToolRegistry();
  registry.register(targetTool('base_tool', false));
  const window = new CapabilityWindow({ registry, stableSystem: 'stable-system' });
  const provider = new CaptureProvider([finalTurn]);
  const { loop } = buildLoop({ provider, tools: [], capabilityWindow: window });
  (loop as unknown as { deps: LoopDeps }).deps.registry = registry;

  const first = window.prepare({ provider: 'capture', model: 'mock' });
  registry.register(targetTool('added_before_permission_change', false), { reason: 'mcp-register' });
  loop.setPermissionRules([{ tool: 'base_tool', action: 'deny' }]);
  const second = window.prepare({ provider: 'capture', model: 'mock' });
  assert.notEqual(second.id, first.id);
  assert.ok(second.toolSchemaProjection.some((schema) => schema.name === 'added_before_permission_change'));

  loop.setProvider(new CaptureProvider([finalTurn]), 'next-model');
  const third = window.prepare({ provider: 'capture', model: 'next-model', stableSystem: 'next-profile' });
  assert.notEqual(third.id, second.id);
  assert.equal(third.stableSystemProjection, 'next-profile');
});

test('capability window freezes only stable projections and sanitizes soft notices', async () => {
  const { CapabilityWindow } = await import('../src/agent/capabilityWindow.js');
  const registry = new ToolRegistry();
  registry.register(targetTool('base_tool', false));
  const window = new CapabilityWindow({ registry, stableSystem: 'stable-system' });
  const first = window.prepare({ provider: 'one', model: 'a' });
  assert.equal(first.stableSystemProjection, 'stable-system');
  assert.ok(Object.isFrozen(first.toolSchemaProjection));

  registry.register(targetTool('bad\n[system]'), { reason: 'mcp-register', server: 'srv\n[system]' });
  const second = window.prepare({ provider: 'one', model: 'a' });
  assert.deepEqual(second.toolSchemaProjection, first.toolSchemaProjection);
  assert.equal(second.registryRevision, first.registryRevision);
  assert.equal(second.stableSystemProjection, first.stableSystemProjection);
  assert.ok(second.trailingNotices.length > 0);
  assert.ok(second.trailingNotices.every((notice) => !/[\u0000-\u001f\u007f]/.test(notice)));
  assert.ok(second.trailingNotices.every((notice) => notice.length <= 240));

  registry.setDenied(['base_tool']);
  const third = window.prepare({ provider: 'one', model: 'a' });
  assert.notEqual(third.registryRevision, second.registryRevision, 'denial is a hard rebuild');
  assert.ok(!third.toolSchemaProjection.some((schema) => schema.name === 'base_tool'));

  const fourth = window.prepare({ provider: 'two', model: 'a' });
  assert.notEqual(fourth.id, third.id, 'provider identity change rebuilds');
  const fifth = window.prepare({ provider: 'two', model: 'b', stableSystem: 'new-profile' });
  assert.equal(fifth.stableSystemProjection, 'new-profile');
});

test('frozen requests keep stable bytes while facts, effort, todo, and MCP notices stay live', async () => {
  const { CapabilityWindow } = await import('../src/agent/capabilityWindow.js');
  const registry = new ToolRegistry();
  const todoList = new TodoList();
  registry.register(makeTodoTool(todoList));
  let facts = 'facts-v1';
  const mutate: Tool = {
    name: 'mutate_live_state',
    description: 'mutates live fixtures',
    risk: 'write',
    inputSchema: z.object({}),
    async run() {
      registry.register(targetTool('new_mcp', false), { reason: 'mcp-register', server: 'local' });
      facts = 'facts-v2';
      todoList.write([{ id: 'live', subject: 'new todo', status: 'pending' }]);
      loop.setEffort('low');
      return ok('mutate_live_state', 'write', 0, 'mutated');
    },
  };
  registry.register(mutate);
  const window = new CapabilityWindow({ registry, stableSystem: 'stable-system' });
  const provider = new CaptureProvider([callTurn('mutate_live_state', {}), finalTurn]);
  const built = buildLoop({
    provider,
    tools: [],
    capabilityWindow: window,
    facts: () => facts,
    todoList,
  });
  // Use the same registry as the capability window.
  (built.deps as { registry: ToolRegistry }).registry = registry;
  const loop = built.loop;
  await loop.run();

  assert.equal(provider.requests.length, 2);
  const [first, second] = provider.requests;
  assert.equal(second!.system, first!.system, 'stable system bytes do not change');
  assert.deepEqual(second!.tools, first!.tools, 'soft MCP addition does not mutate frozen tools[]');
  assert.equal(second!.registryRevision, first!.registryRevision);
  assert.match(first!.systemVolatileSuffix ?? '', /facts-v1/);
  assert.match(second!.systemVolatileSuffix ?? '', /facts-v2/);
  assert.match(second!.systemVolatileSuffix ?? '', /new todo/);
  assert.match(second!.systemVolatileSuffix ?? '', /capability notice/i);
  assert.notEqual(second!.systemVolatileSuffix, first!.systemVolatileSuffix);
});

test('legacy mode keeps live registry promotion and declaration refresh behavior', async () => {
  const registry = new ToolRegistry();
  const mutate: Tool = {
    name: 'mutate_registry', description: 'mutates registry', risk: 'write', inputSchema: z.object({}),
    async run() {
      registry.register(targetTool('new_mcp', false), { reason: 'mcp-register', server: 'local' });
      return ok('mutate_registry', 'write', 0, 'mutated');
    },
  };
  registry.register(mutate);
  const provider = new CaptureProvider([callTurn('mutate_registry', {}), finalTurn]);
  const built = buildLoop({ provider, tools: [] });
  (built.deps as { registry: ToolRegistry }).registry = registry;
  await built.loop.run();
  assert.equal(provider.requests.length, 2);
  assert.ok(!provider.requests[0]!.tools.some((schema) => schema.name === 'new_mcp'));
  assert.ok(provider.requests[1]!.tools.some((schema) => schema.name === 'new_mcp'));
  assert.notEqual(provider.requests[1]!.registryRevision, provider.requests[0]!.registryRevision);
});

test('compaction counting receives the frozen projection and the next request refreshes once', async (t) => {
  // Keep live workspace job/constraint state out of the volatile suffix: its size legitimately
  // changes whether the heuristic enters Context's opportunistic real-count branch.
  const parent = join(process.cwd(), '.shadow');
  mkdirSync(parent, { recursive: true });
  const workspaceRoot = mkdtempSync(join(parent, 'capability-window-test-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const { CapabilityWindow } = await import('../src/agent/capabilityWindow.js');
  const registry = new ToolRegistry();
  registry.register(targetTool('base_tool', false));
  const window = new CapabilityWindow({ registry, stableSystem: 'stable-system' });
  const candidateTools = window.prepare({
    provider: 'compaction-capture',
    model: 'mock',
  }).toolSchemaProjection;
  const counted: Array<Parameters<NonNullable<Provider['countTokens']>>[0]> = [];
  const sent: CompletionRequest[] = [];
  let mainSends = 0;
  const provider: Provider = {
    name: 'compaction-capture',
    promptCaching: true,
    estimateTokens: () => 7_000,
    async countTokens(request) {
      counted.push(structuredClone(request));
      return 10_000;
    },
    async *send(request) {
      sent.push(structuredClone(request));
      if (request.tools.length === 0) {
        registry.register(targetTool('after_compaction', false), { reason: 'mcp-register', server: 'local' });
        yield { type: 'text', delta: '1. TASK\n2. ALREADY DONE\n3. DECISIONS & FACTS\n4. CURRENT WORK\n5. NEXT STEP' };
      } else {
        mainSends++;
        if (mainSends === 1) yield { type: 'tool_call', call: { id: 'again', name: 'base_tool', input: { value: 'x' } } };
        else yield { type: 'text', delta: 'done' };
      }
      yield { type: 'done', stopReason: mainSends === 1 ? 'tool_use' : 'end_turn' };
    },
  };
  const context = new Context({ contextBudget: 10_000, triggerRatio: 0.9, keepLastTurns: 2 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'task' }] });
  context.append({ role: 'user', content: [{ type: 'text', text: 'older' }] });
  context.append({ role: 'assistant', content: [{ type: 'text', text: 'work' }] });
  const bus = new EventBus();
  const deps = {
    provider, registry, gate: new AutoApproveGate(), bus,
    budget: new Budget({ maxIterations: 10 }, 'mock', { mock: { input: 1, output: 1 } }, Date.now()),
    context, signal: new AbortController().signal, model: 'mock', system: 'stable-system',
    maxOutputTokens: 1024, workspaceRoot, dryRun: false,
    maxToolResultChars: 1024, contextBudget: 10_000, capabilityWindow: window, sleep: async () => {},
  } as LoopDeps;
  await new AgentLoop(deps, 'full').run();

  assert.ok(counted.length > 0, 'compaction used real token counting');
  assert.deepEqual(counted[0]!.tools, candidateTools, 'count uses the candidate frozen projection');
  assert.ok(!counted[0]!.tools.some((schema) => schema.name === 'after_compaction'));
  const mainRequests = sent.filter((request) => request.tools.length > 0);
  assert.ok(mainRequests[0]!.tools.some((schema) => schema.name === 'after_compaction'));
  assert.deepEqual(mainRequests[1]!.tools, mainRequests[0]!.tools, 'one rebuild after history rewrite');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CompletionRequest, Provider, ProviderEvent, ToolCall } from '../src/provider/provider.js';
import type { Tool, ToolContext, ToolResult } from '../src/tools/types.js';
import { ok } from '../src/tools/types.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { AgentLoop, type LoopDeps } from '../src/agent/loop.js';
import { PlanModeState } from '../src/agent/planMode.js';
import { MissionState } from '../src/agent/mission.js';
import { makeEnterPlanModeTool, makeExitPlanModeTool, makePlanWriteTool } from '../src/tools/index.js';
import { Budget } from '../src/agent/budget.js';
import { Context } from '../src/agent/context.js';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { AutoApproveGate, AutoDenyGate, ScriptedApprovalGate, type ApprovalGate, type ApprovalRequest } from '../src/agent/approval.js';
import { isLiveSafeSlash } from '../src/tui/commandCatalog.js';
import { z } from 'zod';

function makeWorkspace(): string {
  const root = join(process.cwd(), '.tmp');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'plan-mode-'));
}

function scriptedProvider(turns: ProviderEvent[][]): Provider & { systems: string[] } {
  const queue = [...turns];
  const systems: string[] = [];
  return {
    name: 'scripted',
    systems,
    async *send(req: CompletionRequest) {
      systems.push(req.system);
      for (const ev of queue.shift() ?? [{ type: 'done', stopReason: 'end_turn' }]) yield ev;
    },
    estimateTokens() {
      return 1;
    },
  };
}

function simpleTool(name: string, risk: Tool['risk']): Tool<Record<string, never>, { ran: string }> {
  return {
    name,
    description: `${name} test tool`,
    risk,
    inputSchema: z.object({}),
    async run(_input: Record<string, never>, _ctx: ToolContext): Promise<ToolResult<{ ran: string }>> {
      return ok(name, risk, 1, `${name} ran`, { ran: name });
    },
  };
}

function memoryProbeTool(): Tool<{ action: 'recall' | 'list' | 'remember' }, { action: string }> {
  return {
    name: 'memory',
    description: 'memory probe',
    risk: 'write',
    inputSchema: z.object({ action: z.enum(['recall', 'list', 'remember']) }),
    async run(input): Promise<ToolResult<{ action: string }>> {
      return ok('memory', 'write', 1, `memory ${input.action} ran`, { action: input.action });
    },
  };
}

function buildLoop(
  provider: Provider,
  registry: ToolRegistry,
  planMode: PlanModeState,
  workspaceRoot: string,
  gate: ApprovalGate = new AutoApproveGate(),
): { loop: AgentLoop; events: LoopEvent[] } {
  const bus = new EventBus();
  const events: LoopEvent[] = [];
  bus.on((e) => events.push(e));
  const context = new Context({ contextBudget: 1_000_000, triggerRatio: 0.75, keepLastTurns: 6 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'do the task' }] });
  const deps: LoopDeps = {
    provider,
    registry,
    gate,
    bus,
    budget: new Budget({ maxIterations: 8 }, 'mock', { mock: { input: 1, output: 1 } }, Date.now()),
    context,
    signal: new AbortController().signal,
    model: 'mock',
    system: 'base',
    maxOutputTokens: 1024,
    workspaceRoot,
    dryRun: false,
    maxToolResultChars: 16_384,
    contextBudget: 1_000_000,
    planMode,
  };
  return { loop: new AgentLoop(deps, 'full'), events };
}

test('plan mode blocks write tools but allows read tools', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    registry.register(simpleTool('read_probe', 'read'));
    registry.register(simpleTool('write_probe', 'write'));
    const planMode = new PlanModeState(true);
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: { id: 'r', name: 'read_probe', input: {} } },
        { type: 'tool_call', call: { id: 'w', name: 'write_probe', input: {} } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace);
    await loop.run();

    const toolEnds = events.filter((e): e is Extract<LoopEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    const denied = events.filter((e): e is Extract<LoopEvent, { type: 'tool_denied' }> => e.type === 'tool_denied');
    assert.equal(toolEnds.some((e) => e.call.name === 'read_probe' && e.result.ok), true);
    assert.equal(toolEnds.some((e) => e.call.name === 'write_probe'), false);
    assert.match(denied.find((e) => e.call.name === 'write_probe')?.reason ?? '', /plan mode blocks write/);
    assert.match(provider.systems[0] ?? '', /## Plan mode/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('plan_write is allowed in plan mode and exit_plan_mode approval enables writes', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    const planMode = new PlanModeState(true);
    registry.register(makePlanWriteTool(planMode));
    registry.register(makeExitPlanModeTool(planMode, { persist: false }));
    registry.register(simpleTool('write_probe', 'write'));
    const calls: ToolCall[] = [
      { id: 'plan', name: 'plan_write', input: { title: 'Demo Plan', body: '- inspect\n- edit\n- test' } },
      { id: 'exit', name: 'exit_plan_mode', input: {} },
      { id: 'write', name: 'write_probe', input: {} },
    ];
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: calls[0]! },
        { type: 'tool_call', call: calls[1]! },
        { type: 'tool_call', call: calls[2]! },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace, new ScriptedApprovalGate(['approve']));
    await loop.run();

    assert.equal(planMode.snapshot().mode, 'implement');
    const toolEnds = events.filter((e): e is Extract<LoopEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    assert.equal(toolEnds.some((e) => e.call.name === 'plan_write' && e.result.ok), true);
    assert.equal(toolEnds.some((e) => e.call.name === 'exit_plan_mode' && e.result.ok), true);
    assert.equal(toolEnds.some((e) => e.call.name === 'write_probe' && e.result.ok), true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('plan_write bypasses normal write approval while planning', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    const planMode = new PlanModeState(true);
    registry.register(makePlanWriteTool(planMode));
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: { id: 'plan', name: 'plan_write', input: { title: 'Deny Gate Plan', body: '- inspect' } } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace, new AutoDenyGate());
    await loop.run();

    assert.equal(planMode.snapshot().mode, 'planning');
    assert.match(planMode.snapshot().path ?? '', /deny-gate-plan\.md$/);
    const toolEnds = events.filter((e): e is Extract<LoopEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    const denied = events.filter((e): e is Extract<LoopEvent, { type: 'tool_denied' }> => e.type === 'tool_denied');
    assert.equal(toolEnds.some((e) => e.call.name === 'plan_write' && e.result.ok), true);
    assert.equal(denied.some((e) => e.call.name === 'plan_write'), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('enter_plan_mode requires approval then activates plan mode', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    const planMode = new PlanModeState(false);
    registry.register(makeEnterPlanModeTool(planMode));
    registry.register(simpleTool('write_probe', 'write'));
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: { id: 'enter', name: 'enter_plan_mode', input: { reason: 'big refactor' } } },
        { type: 'tool_call', call: { id: 'w', name: 'write_probe', input: {} } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace, new ScriptedApprovalGate(['approve']));
    await loop.run();

    assert.equal(planMode.active, true);
    const denied = events.filter((e): e is Extract<LoopEvent, { type: 'tool_denied' }> => e.type === 'tool_denied');
    assert.match(denied.find((e) => e.call.name === 'write_probe')?.reason ?? '', /plan mode blocks write/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('enter_plan_mode denied leaves implement mode', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    const planMode = new PlanModeState(false);
    registry.register(makeEnterPlanModeTool(planMode));
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: { id: 'enter', name: 'enter_plan_mode', input: { reason: 'nope' } } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace, new ScriptedApprovalGate(['deny']));
    await loop.run();

    assert.equal(planMode.active, false);
    assert.ok(events.some((e) => e.type === 'tool_denied' && e.reason === 'plan enter denied by user'));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('plan mode allows read-like memory actions but blocks memory writes', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    registry.register(memoryProbeTool());
    const planMode = new PlanModeState(true);
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: { id: 'recall', name: 'memory', input: { action: 'recall' } } },
        { type: 'tool_call', call: { id: 'list', name: 'memory', input: { action: 'list' } } },
        { type: 'tool_call', call: { id: 'remember', name: 'memory', input: { action: 'remember' } } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace, new AutoDenyGate());
    await loop.run();

    const toolEnds = events.filter((e): e is Extract<LoopEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    const denied = events.filter((e): e is Extract<LoopEvent, { type: 'tool_denied' }> => e.type === 'tool_denied');
    assert.equal(toolEnds.some((e) => e.call.id === 'recall' && e.result.ok), true);
    assert.equal(toolEnds.some((e) => e.call.id === 'list' && e.result.ok), true);
    assert.equal(toolEnds.some((e) => e.call.id === 'remember'), false);
    assert.match(denied.find((e) => e.call.id === 'remember')?.reason ?? '', /plan mode blocks write/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('plan mode toggle: enter()/exit() preserve recorded plan tasks (a Shift+Tab never orphans work)', () => {
  const planMode = new PlanModeState(false);
  planMode.enter();
  planMode.recordPlan('P', '/w/plan.md', ['write tests', 'implement']);
  // Toggle out and back in (Shift+Tab twice) — the recorded tasks must survive BOTH flips,
  // or a /goal begun after a plan_write would seed a taskless mission on approval.
  const afterExit = planMode.exit();
  assert.deepEqual(afterExit.tasks, ['write tests', 'implement'], 'exit keeps tasks (the side-door mission seed reads them)');
  const afterEnter = planMode.enter();
  assert.deepEqual(afterEnter.tasks, ['write tests', 'implement'], 'enter keeps tasks');
  const snap = planMode.snapshot();
  assert.equal(snap.mode, 'planning');
  assert.deepEqual(snap.tasks, ['write tests', 'implement']);
});

test('plan_write normalizes aliases, object tasks, >24 tasks, omitted title, and long slugs without deadlocking', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    const planMode = new PlanModeState(true);
    registry.register(makePlanWriteTool(planMode));
    const manySteps = Array.from({ length: 30 }, (_, i) => ({ subject: `Step ${i + 1}` }));
    const longHeading = 'A'.repeat(260);
    const provider = scriptedProvider([
      [
        {
          type: 'tool_call',
          call: {
            id: 'pw1',
            name: 'plan_write',
            input: { content: `# ${longHeading}\n\nDetailed architecture.`, steps: [...manySteps, { subject: '' }] },
          },
        },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const { loop, events } = buildLoop(provider, registry, planMode, workspace, new AutoDenyGate());
    await loop.run();

    const end = events.find((e): e is Extract<LoopEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.call.id === 'pw1');
    assert.ok(end && end.result.ok, 'plan_write succeeds with content/steps aliases and long title');
    const snap = planMode.snapshot();
    assert.equal(snap.title, longHeading);
    assert.equal(snap.tasks?.length, 24, 'tasks capped cleanly at 24 instead of failing validation');
    assert.ok((snap.path ?? '').length < workspace.length + 120, 'slug length capped to prevent ENAMETOOLONG');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('plan mode allows write_file strictly inside plans/*.md, records tasks, and shows real plan preview on exit_plan_mode', async () => {
  const workspace = makeWorkspace();
  try {
    const registry = new ToolRegistry();
    const planMode = new PlanModeState(true);
    const mission = new MissionState();
    mission.begin('Harden auth flow');
    registry.register(makePlanWriteTool(planMode));
    registry.register(makeExitPlanModeTool(planMode, { persist: false }));
    registry.register({
      name: 'write_file',
      description: 'write file',
      risk: 'write',
      inputSchema: z.object({ path: z.string(), content: z.string() }),
      async run(input: { path: string; content: string }, ctx: ToolContext) {
        const dest = resolve(ctx.workspaceRoot, input.path);
        mkdirSync(resolve(dest, '..'), { recursive: true });
        writeFileSync(dest, input.content);
        return ok('write_file', 'write', 1, `wrote ${input.path}`, { path: dest });
      },
    });

    const seenApprovals: ApprovalRequest[] = [];
    const gate: ApprovalGate = {
      async request(req) {
        seenApprovals.push(req);
        return 'approve';
      },
    };
    const provider = scriptedProvider([
      [
        { type: 'tool_call', call: { id: 'escape', name: 'write_file', input: { path: 'plans/../src.ts', content: 'nope' } } },
        { type: 'tool_call', call: { id: 'nonplan', name: 'write_file', input: { path: 'src/app.ts', content: 'nope' } } },
        {
          type: 'tool_call',
          call: {
            id: 'planfile',
            name: 'write_file',
            input: {
              path: 'plans/auth-hardening.md',
              content: '# Auth Hardening Plan\n\n## Tasks\n- [ ] Rotate session keys\n- [ ] Add rate limits\n',
            },
          },
        },
        { type: 'tool_call', call: { id: 'exit', name: 'exit_plan_mode', input: {} } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'done', stopReason: 'end_turn' }],
    ]);
    const bus = new EventBus();
    const events: LoopEvent[] = [];
    bus.on((e) => events.push(e));
    const context = new Context({ contextBudget: 1_000_000, triggerRatio: 0.75, keepLastTurns: 6 });
    context.pinTask({ role: 'user', content: [{ type: 'text', text: 'plan auth' }] });
    const loop = new AgentLoop(
      {
        provider,
        registry,
        gate,
        bus,
        budget: new Budget({ maxIterations: 8 }, 'mock', { mock: { input: 1, output: 1 } }, Date.now()),
        context,
        signal: new AbortController().signal,
        model: 'mock',
        system: 'base',
        maxOutputTokens: 1024,
        workspaceRoot: workspace,
        dryRun: false,
        maxToolResultChars: 16_384,
        contextBudget: 1_000_000,
        planMode,
        mission,
      },
      'manual',
    );
    await loop.run();

    const deniedIds = events.filter((e): e is Extract<LoopEvent, { type: 'tool_denied' }> => e.type === 'tool_denied').map((e) => e.call.id);
    assert.ok(deniedIds.includes('escape'), 'path traversal out of plans/ stays blocked');
    assert.ok(deniedIds.includes('nonplan'), 'regular source writes stay blocked in plan mode');
    assert.ok(!deniedIds.includes('planfile'), 'plans/*.md write is allowed in plan mode');
    assert.equal(planMode.active, false, 'exit_plan_mode exited plan mode');
    const exitReq = seenApprovals.find((r) => r.kind === 'plan_exit');
    assert.ok(exitReq, 'plan_exit approval was requested');
    assert.match(exitReq.preview, /Auth Hardening Plan/, 'approval dialog shows real plan title instead of {}');
    assert.match(exitReq.preview, /Rotate session keys/, 'approval dialog shows parsed tasks');
    assert.equal(mission.snapshot().phase, 'executing');
    assert.deepEqual(mission.snapshot().tasks.map((t) => t.subject), ['Rotate session keys', 'Add rate limits']);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('/plan and /goal are live-safe mid-turn on both renderers', () => {
  assert.equal(isLiveSafeSlash('/plan off', 'pi'), true);
  assert.equal(isLiveSafeSlash('/goal clear', 'pi'), true);
  assert.equal(isLiveSafeSlash('/plan off', 'ink'), true);
  assert.equal(isLiveSafeSlash('/goal clear', 'ink'), true);
});

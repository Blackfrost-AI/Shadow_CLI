import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { Context } from '../src/agent/context.js';
import { SessionApprovals } from '../src/agent/approval.js';
import { Budget } from '../src/agent/budget.js';
import type { AgentSession } from '../src/agent/bootstrap.js';
import type { ShadowConfig } from '../src/config.js';
import type { Provider, ProviderEvent } from '../src/provider/provider.js';
import { createReadTracker } from '../src/tools/readTracker.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ok, type ToolContext, type ToolResult } from '../src/tools/types.js';
import {
  BLACKBOX_HOST_TOOL,
  assertBlackboxHostReadiness,
  makeBlackboxHostRuntime,
  makeBlackboxHostTool,
  type BlackboxHostHandle,
  type BlackboxHostInput,
} from '../src/web/blackboxHost.js';
import { WebApprovalGate } from '../src/web/approvalGate.js';
import { makeTurnRunner } from '../src/web/runTurn.js';
import {
  createSessionRegistry,
  type JailCapability,
  type WebSession,
} from '../src/web/registry.js';

const JAIL: JailCapability = { workspaceRoot: '/jail/root', additionalRoots: ['/jail/extra'] };
const envelope = (): BlackboxHostInput => ({ version: 'blackbox-v1', task: 'review projected evidence' });
const ctx = (): ToolContext => ({
  workspaceRoot: JAIL.workspaceRoot,
  additionalRoots: [...JAIL.additionalRoots],
  signal: new AbortController().signal,
  dryRun: false,
  log: () => {},
});

function fakeHandle() {
  const calls: BlackboxHostInput[] = [];
  const contexts: ToolContext[] = [];
  let closes = 0;
  let ready = true;
  const handle: BlackboxHostHandle = {
    handler: async (input, context) => {
      calls.push(input);
      contexts.push(context);
      return ok(BLACKBOX_HOST_TOOL, 'network', 0, 'hardened-ok', { executionStatus: 'completed' });
    },
    assertReady: () => { if (!ready) throw new Error('host dependency revoked'); },
    close: () => { closes++; },
  };
  return { handle, calls, contexts, closes: () => closes, revoke: () => { ready = false; } };
}

function scriptedProvider(input: unknown): Provider {
  let round = 0;
  return {
    name: 'mock',
    async *send(): AsyncGenerator<ProviderEvent> {
      if (round++ === 0) {
        yield { type: 'tool_call', call: { id: 'bb1', name: BLACKBOX_HOST_TOOL, input } };
        yield { type: 'done', stopReason: 'tool_use' };
      } else {
        yield { type: 'done', stopReason: 'end_turn' };
      }
    },
  } as unknown as Provider;
}

function fakeAgent(handle: BlackboxHostHandle | undefined, input: unknown) {
  const registry = new ToolRegistry();
  registry.register(makeBlackboxHostTool(handle));
  const cfg = {
    provider: 'mock', model: 'mock', models: [], maxIterations: 4,
    budget: { maxTotalTokens: 100_000, maxCostUSD: 100, maxWallClockSec: 60 },
    priceTable: {}, maxOutputTokens: 1024, contextBudget: 100_000,
    summarizeTriggerRatio: 0.9, keepLastTurns: 6, maxToolResultChars: 16_384,
    denylistExtra: [], sandbox: 'off', parallelTools: false,
  } as unknown as ShadowConfig;
  const agent = {
    cfg,
    provider: scriptedProvider(input),
    wireModel: 'mock',
    registry,
    context: new Context({ contextBudget: 100_000, triggerRatio: 0.9, keepLastTurns: 6 }),
    system: 'test',
    factsProvider: () => '',
    bg: { killAll: () => {} },
    wakeup: { clear: () => {} },
  } as unknown as AgentSession;
  return agent;
}

function fakeSession(agent: AgentSession) {
  const bus = new EventBus();
  const session = {
    id: 'web-bb-test',
    origin: 'web',
    displayPath: '/display/path',
    agent,
    jail: JAIL,
    bus,
    abort: new AbortController(),
    approvals: new SessionApprovals(),
    readTracker: createReadTracker(),
    pendingApprovals: new Map(),
    autonomy: () => 'auto-edit',
    model: () => 'mock',
  } as unknown as WebSession;
  return { session, bus };
}

async function until(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  if (!condition()) throw new Error('condition never became true');
}

test('valid blackbox-v1 is visibly unavailable and malformed/legacy versions never reach a host or legacy spy', async () => {
  const unavailable = await makeBlackboxHostTool().run(envelope(), ctx());
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error?.code, 'blackbox_unavailable');
  assert.match(unavailable.summary, /no legacy conductor was substituted/);

  const fake = fakeHandle();
  let legacyCalls = 0;
  const legacy = async (): Promise<ToolResult> => {
    legacyCalls++;
    return ok('conductor', 'read', 0, 'legacy');
  };
  const tool = makeBlackboxHostTool(fake.handle);
  for (const input of [
    { task: 'versionless' },
    { version: 'legacy-v1', task: 'legacy' },
    { version: 'blackbox', task: 'unknown' },
    { ...envelope(), capability: { signature: 'model-cannot-mint-authority' } },
  ]) {
    const result = await tool.run(input, ctx());
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'invalid_input');
  }
  assert.equal(fake.calls.length, 0);
  assert.equal(legacyCalls, 0, 'no legacy fallback exists or is invoked');
  assert.equal(typeof legacy, 'function');
});

test('injected fake hardened success uses WebApprovalGate and the real turn jail/abort/budget context', async () => {
  const fake = fakeHandle();
  const agent = fakeAgent(fake.handle, envelope());
  const { session, bus } = fakeSession(agent);
  const events: LoopEvent[] = [];
  bus.on((event) => events.push(event));

  const running = makeTurnRunner(() => JAIL, (s) => new WebApprovalGate(s))(session, 'go');
  await until(() => session.pendingApprovals.size === 1);
  const ask = events.find((event) => event.type === 'approval_request');
  assert.ok(ask && ask.type === 'approval_request');
  assert.equal(ask.tool, BLACKBOX_HOST_TOOL);
  assert.equal(ask.risk, 'network');
  assert.equal(JSON.stringify(ask).includes('capability'), false, 'host authority is not model/approval input');
  for (const pending of session.pendingApprovals.values()) pending.settle('approve');
  await running;

  assert.deepEqual(fake.calls, [envelope()]);
  assert.equal(fake.contexts.length, 1);
  const received = fake.contexts[0]!;
  assert.equal(received.workspaceRoot, JAIL.workspaceRoot);
  assert.deepEqual(received.additionalRoots, JAIL.additionalRoots);
  assert.equal(received.signal, session.abort!.signal);
  assert.ok(received.parentBudget instanceof Budget);
  assert.equal(received.rootBudget, received.parentBudget);
  const end = events.find((event) => event.type === 'tool_end');
  assert.ok(end && end.type === 'tool_end');
  assert.equal(end.result.ok, true);
  assert.equal(end.result.summary, 'hardened-ok');
});

test('WebApprovalGate denial prevents the hardened handler at default auto-edit', async () => {
  const fake = fakeHandle();
  const agent = fakeAgent(fake.handle, envelope());
  const { session, bus } = fakeSession(agent);
  const events: LoopEvent[] = [];
  bus.on((event) => events.push(event));

  const running = makeTurnRunner(() => JAIL, (s) => new WebApprovalGate(s))(session, 'go');
  await until(() => session.pendingApprovals.size === 1);
  for (const pending of session.pendingApprovals.values()) pending.settle('deny');
  await running;

  assert.equal(fake.calls.length, 0);
  assert.equal(events.some((event) => event.type === 'tool_denied'), true);
  assert.equal(events.some((event) => event.type === 'tool_start'), false);
});

test('live readiness failure and abort fail closed without invoking the handler', async () => {
  assert.throws(() => assertBlackboxHostReadiness(true, undefined), /no configured hardened host factory/);
  assert.doesNotThrow(() => assertBlackboxHostReadiness(false, undefined));
  const fake = fakeHandle();
  fake.revoke();
  const tool = makeBlackboxHostTool(fake.handle);
  const denied = await tool.run(envelope(), ctx());
  assert.equal(denied.error?.code, 'blackbox_failed');
  assert.equal(fake.calls.length, 0);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await tool.run(envelope(), { ...ctx(), signal: aborted.signal });
  assert.equal(cancelled.error?.code, 'cancelled');
  assert.equal(fake.calls.length, 0);
});

test('registry disposes host handles exactly once on normal close and close-during-lazy-build', async () => {
  const disposableAgent = () => ({
    bg: { killAll: () => {} }, wakeup: { clear: () => {} },
  } as unknown as AgentSession);

  const normal = fakeHandle();
  const normalRegistry = createSessionRegistry({
    builder: async () => ({ agent: disposableAgent(), mcp: [], jail: JAIL, blackboxHost: normal.handle }),
    runTurn: async () => {},
  });
  const normalSession = normalRegistry.create({ projectRoot: JAIL.workspaceRoot });
  await normalRegistry.submit(normalSession.id, 'build');
  await until(() => normalSession.status === 'idle');
  await normalRegistry.remove(normalSession.id);
  await normalSession.close();
  assert.equal(normal.closes(), 1);

  const late = fakeHandle();
  let releaseBuild!: () => void;
  const buildGate = new Promise<void>((resolve) => { releaseBuild = resolve; });
  const lateRegistry = createSessionRegistry({
    builder: async () => {
      await buildGate;
      return { agent: disposableAgent(), mcp: [], jail: JAIL, blackboxHost: late.handle };
    },
    runTurn: async () => {},
  });
  const lateSession = lateRegistry.create({ projectRoot: JAIL.workspaceRoot });
  await lateRegistry.submit(lateSession.id, 'build');
  await until(() => lateSession.status === 'initializing');
  const closing = lateSession.close();
  releaseBuild();
  await closing;
  assert.equal(late.closes(), 1, 'close() itself waits for late-build disposal');
  await lateSession.close();
  assert.equal(late.closes(), 1);
  assert.deepEqual(await lateRegistry.submit(lateSession.id, 'again'), { ok: false, code: 409, reason: 'closed' });
});

test('close is a permanent latch and waits for an active turn before allowing no resubmission', async () => {
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  let builds = 0;
  const registry = createSessionRegistry({
    builder: async () => {
      builds++;
      return {
        agent: { bg: { killAll: () => {} }, wakeup: { clear: () => {} }, sessionLog: { close: () => {} } } as unknown as AgentSession,
        mcp: [], jail: JAIL,
      };
    },
    runTurn: async () => { await turnGate; },
  });
  const session = registry.create({ projectRoot: JAIL.workspaceRoot });
  await registry.submit(session.id, 'first');
  await until(() => session.status === 'running');
  const closing = session.close();
  assert.deepEqual(await registry.submit(session.id, 'second'), { ok: false, code: 409, reason: 'closed' });
  releaseTurn();
  await closing;
  assert.deepEqual(await registry.submit(session.id, 'third'), { ok: false, code: 409, reason: 'closed' });
  assert.equal(builds, 1);
  assert.equal(session.status, 'closed');
});

test('managed host close drains an admitted handler before releasing factory resources', async () => {
  let finish!: (result: ToolResult) => void;
  let factoryCloses = 0;
  const pending = new Promise<ToolResult>((resolve) => { finish = resolve; });
  const runtime = makeBlackboxHostRuntime({
    handler: () => pending,
    assertReady: () => {},
    close: () => { factoryCloses++; },
  });
  const running = runtime.tool.run(envelope(), ctx());
  let closed = false;
  const closing = Promise.resolve(runtime.handle!.close()).then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(closed, false);
  assert.equal(factoryCloses, 0);
  finish(ok(BLACKBOX_HOST_TOOL, 'network', 0, 'done'));
  await running;
  await closing;
  assert.equal(factoryCloses, 1);
});

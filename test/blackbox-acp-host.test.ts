import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { Context } from '../src/agent/context.js';
import { SessionApprovals } from '../src/agent/approval.js';
import type { AgentSession } from '../src/agent/bootstrap.js';
import type { ShadowConfig } from '../src/config.js';
import type { Provider, ProviderEvent } from '../src/provider/provider.js';
import { createReadTracker } from '../src/tools/readTracker.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ok, type ToolContext } from '../src/tools/types.js';
import { AcpPermissionGate } from '../src/acp/gate.js';
import { RpcPeer } from '../src/acp/jsonrpc.js';
import { createAcpServer, type AcpServer } from '../src/acp/server.js';
import type { RequestPermissionParams, RequestPermissionResult } from '../src/acp/protocol.js';
import {
  BLACKBOX_HOST_TOOL,
  makeBlackboxHostTool,
  type BlackboxHostHandle,
  type BlackboxHostInput,
} from '../src/web/blackboxHost.js';
import { makeTurnRunner } from '../src/web/runTurn.js';
import {
  createSessionRegistry,
  type JailCapability,
  type WebSession,
} from '../src/web/registry.js';

const JAIL: JailCapability = { workspaceRoot: '/acp/jail', additionalRoots: ['/acp/extra'] };
const envelope = (): BlackboxHostInput => ({ version: 'blackbox-v1', task: 'review ACP projection' });
const selected = (optionId: string): RequestPermissionResult => ({ outcome: { outcome: 'selected', optionId } });

function fakeHandle() {
  const calls: BlackboxHostInput[] = [];
  const contexts: ToolContext[] = [];
  let closes = 0;
  const handle: BlackboxHostHandle = {
    handler: async (input, context) => {
      calls.push(input);
      contexts.push(context);
      return ok(BLACKBOX_HOST_TOOL, 'network', 0, 'acp-hardened-ok');
    },
    assertReady: () => {},
    close: () => { closes++; },
  };
  return { handle, calls, contexts, closes: () => closes };
}

function scriptedProvider(input: unknown): Provider {
  let round = 0;
  return {
    name: 'mock',
    async *send(): AsyncGenerator<ProviderEvent> {
      if (round++ === 0) {
        yield { type: 'tool_call', call: { id: 'acp-bb1', name: BLACKBOX_HOST_TOOL, input } };
        yield { type: 'done', stopReason: 'tool_use' };
      } else {
        yield { type: 'done', stopReason: 'end_turn' };
      }
    },
  } as unknown as Provider;
}

function fakeAgent(handle: BlackboxHostHandle, input: unknown): AgentSession {
  const registry = new ToolRegistry();
  registry.register(makeBlackboxHostTool(handle));
  const cfg = {
    provider: 'mock', model: 'mock', models: [], maxIterations: 4,
    budget: { maxTotalTokens: 100_000, maxCostUSD: 100, maxWallClockSec: 60 },
    priceTable: {}, maxOutputTokens: 1024, contextBudget: 100_000,
    summarizeTriggerRatio: 0.9, keepLastTurns: 6, maxToolResultChars: 16_384,
    denylistExtra: [], sandbox: 'off', parallelTools: false,
  } as unknown as ShadowConfig;
  return {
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
}

function fakeSession(agent: AgentSession) {
  const bus = new EventBus();
  const session = {
    id: 'acp-bb-test', origin: 'acp', displayPath: JAIL.workspaceRoot,
    agent, jail: JAIL, bus, abort: new AbortController(),
    approvals: new SessionApprovals(), readTracker: createReadTracker(),
    pendingApprovals: new Map(), autonomy: () => 'auto-edit', model: () => 'mock',
  } as unknown as WebSession;
  return { session, bus };
}

async function until(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  if (!condition()) throw new Error('condition never became true');
}

test('ACP explicit blackbox-v1 without a factory is unavailable and never falls back', async () => {
  const context: ToolContext = {
    workspaceRoot: JAIL.workspaceRoot, signal: new AbortController().signal,
    dryRun: false, log: () => {},
  };
  const result = await makeBlackboxHostTool().run(envelope(), context);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'blackbox_unavailable');
  assert.match(result.summary, /no legacy conductor was substituted/);
});

test('injected fake hardened success traverses AcpPermissionGate and the same turn context', async () => {
  const fake = fakeHandle();
  const { session, bus } = fakeSession(fakeAgent(fake.handle, envelope()));
  const events: LoopEvent[] = [];
  bus.on((event) => events.push(event));
  const asks: RequestPermissionParams[] = [];
  const gate = new AcpPermissionGate(session.id, async (params) => {
    asks.push(params);
    return selected('allow_once');
  });

  await makeTurnRunner(() => JAIL, () => gate)(session, 'go');

  assert.deepEqual(fake.calls, [envelope()]);
  assert.equal(asks.length, 1);
  assert.equal(asks[0]!.toolCall.title, BLACKBOX_HOST_TOOL);
  assert.deepEqual(asks[0]!.toolCall.rawInput, envelope());
  assert.equal(JSON.stringify(asks[0]).includes('capability'), false);
  assert.equal(fake.contexts[0]!.workspaceRoot, JAIL.workspaceRoot);
  assert.deepEqual(fake.contexts[0]!.additionalRoots, JAIL.additionalRoots);
  assert.equal(fake.contexts[0]!.signal, session.abort!.signal);
  assert.ok(fake.contexts[0]!.rootBudget);
  const end = events.find((event) => event.type === 'tool_end');
  assert.ok(end && end.type === 'tool_end' && end.result.ok);
  assert.equal(end.result.summary, 'acp-hardened-ok');
});

test('ACP editor rejection denies before the hardened handler or tool_start', async () => {
  const fake = fakeHandle();
  const { session, bus } = fakeSession(fakeAgent(fake.handle, envelope()));
  const events: LoopEvent[] = [];
  bus.on((event) => events.push(event));
  let asks = 0;
  const gate = new AcpPermissionGate(session.id, async () => {
    asks++;
    return selected('reject_once');
  });

  await makeTurnRunner(() => JAIL, () => gate)(session, 'go');

  assert.equal(asks, 1);
  assert.equal(fake.calls.length, 0);
  assert.equal(events.some((event) => event.type === 'tool_denied'), true);
  assert.equal(events.some((event) => event.type === 'tool_start'), false);
});

test('ACP RPC stdout stays JSON-only and server close disposes the lazy-built host once', async () => {
  const fake = fakeHandle();
  const lines: string[] = [];
  let server: AcpServer | null = null;
  const peer = new RpcPeer(
    (line) => lines.push(line),
    {
      request: (method, params) => server!.handleRequest(method, params),
      notification: (method, params) => server!.handleNotification(method, params),
    },
  );
  const registry = createSessionRegistry({
    builder: async () => ({
      agent: { bg: { killAll: () => {} }, wakeup: { clear: () => {} } } as unknown as AgentSession,
      mcp: [], jail: JAIL, blackboxHost: fake.handle,
    }),
    runTurn: async (session) => {
      session.bus.emit({ type: 'stop', reason: 'end_turn', finalAnswer: '' });
    },
  });
  server = createAcpServer({
    registry,
    version: 'test',
    bootConfig: { provider: 'mock', model: 'mock', models: [] },
    catalog: [],
    resolveJail: () => JAIL,
    notify: (method, params) => peer.notify(method, params),
    askPermission: async () => undefined,
  });

  let nextId = 1;
  const rpc = (method: string, params: unknown): number => {
    const id = nextId++;
    peer.feed(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return id;
  };
  const response = (id: number) => lines.map((line) => JSON.parse(line) as Record<string, any>)
    .find((message) => message.id === id && message.method === undefined);

  const newId = rpc('session/new', { cwd: JAIL.workspaceRoot });
  await until(() => Boolean(response(newId)));
  const sessionId = response(newId)!.result.sessionId as string;
  const promptId = rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'build' }] });
  await until(() => Boolean(response(promptId)));
  assert.equal(response(promptId)!.error, undefined);
  await server.close();
  await server.close();

  assert.equal(fake.closes(), 1);
  assert.ok(lines.length > 0);
  for (const line of lines) {
    const message = JSON.parse(line) as Record<string, unknown>;
    assert.equal(message.jsonrpc, '2.0', 'every stdout line is JSON-RPC, never a diagnostic');
  }
});

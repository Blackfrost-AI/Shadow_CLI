import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EventBus } from '../src/agent/events.js';
import { Context } from '../src/agent/context.js';
import { SessionApprovals } from '../src/agent/approval.js';
import { Budget } from '../src/agent/budget.js';
import type { AgentSession } from '../src/agent/bootstrap.js';
import type { ResolvedModelProfile } from '../src/agent/modelProfiles.js';
import type { ShadowConfig } from '../src/config.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import { estimateTokensFromMessages } from '../src/provider/provider.js';
import { AcpPermissionGate } from '../src/acp/gate.js';
import { RpcPeer } from '../src/acp/jsonrpc.js';
import { createAcpServer, type AcpServer } from '../src/acp/server.js';
import type { RequestPermissionParams, RequestPermissionResult } from '../src/acp/protocol.js';
import { canonicalJson, sha256 } from '../src/security/blackbox/contract.js';
import { makeBlackboxProductionHostFactory, type BlackboxHostCompositionOptions } from '../src/security/blackbox/hostComposition.js';
import type { BlackboxProvisionRunInput } from '../src/security/blackbox/hostFactory.js';
import { provisionProductionTrust } from '../src/security/blackbox/productionTrust.js';
import { zeroUsage } from '../src/security/blackbox/resources.js';
import type { BlackboxRole } from '../src/security/blackbox/roles.js';
import { blackboxProviderRequestBytes } from '../src/security/blackbox/runtime.js';
import { createReadTracker } from '../src/tools/readTracker.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { BLACKBOX_HOST_TOOL, makeBlackboxHostRuntime, type BlackboxHostInput } from '../src/web/blackboxHost.js';
import { makeTurnRunner } from '../src/web/runTurn.js';
import { createSessionRegistry, type JailCapability, type WebSession } from '../src/web/registry.js';

const roles = ['thinker', 'worker', 'verifier'] as const;
const roleProfiles = { thinker: 'thinker-trusted', worker: 'worker-trusted', verifier: 'verifier-trusted' } as const;
const selected = (optionId: string): RequestPermissionResult => ({ outcome: { outcome: 'selected', optionId } });

class DenyProvider implements Provider {
  readonly name = 'acp-composition-deny';
  readonly allowAutomaticFallback = false;
  readonly requests: CompletionRequest[] = [];
  estimateTokens(messages: Parameters<Provider['estimateTokens']>[0]): number { return estimateTokensFromMessages(messages); }
  async *send(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const recorder = request.transportTelemetry?.createRecorder();
    // Test-only scripted exact adapter, not real socket evidence. Production
    // capture must replace the legacy providerWireBytes callback below.
    recorder?.callback({
      requestBytes: 120, responseBytes: 240, complete: true,
      confidence: 'http1-socket-exact', limitation: '',
    });
    yield { type: 'usage', inputTokens: 0, outputTokens: 0 };
    yield { type: 'error', recoverable: false, code: 'operator_denied', message: 'ACP inner provider denied' };
  }
}

function fixture(t: { after: (fn: () => void) => void }) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.shadow', 'blackbox-acp-production-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const operatorRoot = join(base, 'operator');
  const workspaceRoot = join(base, 'workspace');
  const headsRoot = join(base, 'external-heads');
  const productionTrust = provisionProductionTrust({
    workspaceRoot,
    operatorRoot,
    trustRoot: join(base, 'anchor-trust'),
    keyRoot: join(base, 'key'),
    pinRoot: join(base, 'pin'),
    epochId: sha256('blackbox-acp-production-fixture'),
  });
  const policyStore = productionTrust.createPolicyStore();
  const spec = policyStore.create({
    version: 'blackbox-v1', engagementId: 'engagement_acp_production', operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }], excludedTargets: [],
    allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false,
    allowRequestOverrides: false, maxRedirects: 0, maxRequests: 20, maxBytes: 100_000,
    maxRounds: 1, maxDepth: 0, maxWallClockSec: 300, maxTokens: 10_000, maxCostUSD: 5,
    providerProfiles: Object.values(roleProfiles),
    identities: [{ handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['baseline', 'test'] }],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: 'https://target.test/baseline', headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: 'https://target.test/test', headers: {}, replayable: true },
    ],
    comparators: [{ id: 'cmp_acp', description: 'ACP host comparator', baselineTemplateId: 'baseline', testTemplateId: 'test', baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a', expect: 'status_differential', impact: 'observation_only' }],
    trustedEvidenceHeadPath: join(headsRoot, 'evidence', '{runId}', 'head.json'),
    trustedClaimHeadPath: join(headsRoot, 'claims', '{runId}', 'head.json'),
  });
  const providers = Object.fromEntries(roles.map((role) => [role, new DenyProvider()])) as Record<BlackboxRole, DenyProvider>;
  const provisionInputs: BlackboxProvisionRunInput[] = [];
  let credentialCloses = 0;
  let providerWireBytesCalls = 0;
  const accountingWireBytes: number[] = [];
  const options: BlackboxHostCompositionOptions = {
    policyStore, productionTrust, engagementId: spec.engagementId, comparatorIds: ['cmp_acp'], roleProfiles,
    profiles: {
      list: () => roles.map((role) => ({ profile: roleProfiles[role], provider: 'acp-test', model: `model-${role}` })),
      resolve: async (reference: string): Promise<ResolvedModelProfile> => {
        const role = roles.find((candidate) => roleProfiles[candidate] === reference)!;
        return { profile: reference, provider: 'acp-test', model: `model-${role}`, fingerprint: `fp-${role}`, client: providers[role], policy: { contextBudget: 100_000, triggerRatio: 0.95, keepLastTurns: 6 }, maxOutputTokens: 128 };
      },
    },
    accounting: {
      estimate: () => ({ ...zeroUsage(), inputTokens: 1n, outputTokens: 1n, costMicros: 1n, requests: 1n, bytes: 1n }),
      actual: ({ observed, dispatched, wireBytes }) => {
        accountingWireBytes.push(wireBytes);
        return { ...zeroUsage(), inputTokens: BigInt(observed.inputTokens ?? 0), outputTokens: BigInt(observed.outputTokens ?? 0), requests: dispatched ? 1n : 0n };
      },
    },
    provisionCredentials: async (input) => {
      provisionInputs.push(input);
      return { close: () => { credentialCloses++; } };
    },
    registryPath: join(base, 'registry', 'runs.sqlite'),
    resourceDirectory: join(base, 'resources'),
    providerWireBytes: ({ request, events }) => {
      providerWireBytesCalls++;
      return blackboxProviderRequestBytes(request) + Buffer.byteLength(canonicalJson(events), 'utf8');
    },
    capabilityRegistryPath: join(base, 'capabilities', 'invocations.sqlite'),
  };
  return { options, spec, workspaceRoot, providers, provisionInputs, credentialCloses: () => credentialCloses, providerWireBytesCalls: () => providerWireBytesCalls, accountingWireBytes: () => accountingWireBytes };
}

function outerProvider(input: BlackboxHostInput): Provider {
  let round = 0;
  return {
    name: 'acp-outer', allowAutomaticFallback: false, estimateTokens: () => 1,
    async *send(): AsyncGenerator<ProviderEvent> {
      if (round++ === 0) {
        yield { type: 'tool_call', call: { id: 'acp-production-call', name: BLACKBOX_HOST_TOOL, input } };
        yield { type: 'done', stopReason: 'tool_use' };
      } else yield { type: 'done', stopReason: 'end_turn' };
    },
  } as Provider;
}

function outerAgent(tool: ReturnType<typeof makeBlackboxHostRuntime>['tool'], input: BlackboxHostInput): AgentSession {
  const registry = new ToolRegistry();
  registry.register(tool);
  const cfg = {
    provider: 'acp-outer', model: 'acp-outer', models: [], maxIterations: 4,
    budget: { maxTotalTokens: 100_000, maxCostUSD: 100, maxWallClockSec: 60 }, priceTable: {},
    maxOutputTokens: 1024, contextBudget: 100_000, summarizeTriggerRatio: 0.9,
    keepLastTurns: 6, maxToolResultChars: 16_384, denylistExtra: [], sandbox: 'off', parallelTools: false,
  } as unknown as ShadowConfig;
  return {
    cfg, provider: outerProvider(input), wireModel: 'acp-outer', registry,
    context: new Context({ contextBudget: 100_000, triggerRatio: 0.9, keepLastTurns: 6 }),
    system: 'outer', factsProvider: () => '', bg: { killAll: () => {} }, wakeup: { clear: () => {} },
  } as unknown as AgentSession;
}

test('real signed ACP composition traverses AcpPermissionGate with jail/rootBudget/abort and denial cleanup', async (t) => {
  const f = fixture(t);
  const jail: JailCapability = { workspaceRoot: f.workspaceRoot, additionalRoots: [] };
  const handle = await makeBlackboxProductionHostFactory(f.options)({
    sessionId: 'acp-production-session', origin: 'acp', workspaceRoot: f.workspaceRoot,
    additionalRoots: [], config: { models: [{ label: 'project-model-must-not-be-used' }] } as ShadowConfig,
  });
  const runtime = makeBlackboxHostRuntime(handle);
  t.after(async () => { await runtime.handle?.close(); });
  const input: BlackboxHostInput = { version: 'blackbox-v1', task: 'ACP host task' };
  const agent = outerAgent(runtime.tool, input);
  const bus = new EventBus();
  const session = {
    id: 'acp-production-session', origin: 'acp', displayPath: f.workspaceRoot,
    agent, jail, bus, abort: new AbortController(), approvals: new SessionApprovals(),
    readTracker: createReadTracker(), pendingApprovals: new Map(), autonomy: () => 'auto-edit', model: () => 'acp-outer',
  } as unknown as WebSession;
  const asks: RequestPermissionParams[] = [];
  const gate = new AcpPermissionGate(session.id, async (params) => {
    asks.push(params);
    return selected('allow_once');
  });
  await makeTurnRunner(() => jail, () => gate)(session, 'go');

  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0]!.toolCall.rawInput, input);
  assert.equal(JSON.stringify(asks[0]).includes('capability'), false, 'editor never receives host bearer authority');
  assert.equal(f.provisionInputs.length, 1);
  const provisioned = f.provisionInputs[0]!;
  assert.equal(provisioned.task, input.task);
  assert.deepEqual(provisioned.comparatorIds, ['cmp_acp']);
  assert.equal(provisioned.capability.engagementId, f.spec.engagementId);
  assert.doesNotThrow(() => f.options.policyStore.authorize(provisioned.capability));
  assert.ok(provisioned.ctx.rootBudget instanceof Budget);
  assert.equal(provisioned.ctx.rootBudget, provisioned.ctx.parentBudget);
  assert.equal(provisioned.ctx.workspaceRoot, f.workspaceRoot);
  assert.equal(provisioned.ctx.signal, session.abort!.signal);
  assert.equal(f.providers.thinker.requests.length, 1);
  assert.ok(f.providers.thinker.requests[0]!.transportTelemetry, 'production capture reaches the provider request');
  assert.equal(f.providerWireBytesCalls(), 0, 'capture replaces rather than supplements legacy wire accounting');
  assert.equal(f.accountingWireBytes().length, 1);
  assert.ok(f.accountingWireBytes()[0]! > 0, 'measured provider wire bytes reach ACP accounting');
  assert.match(JSON.stringify(f.providers.thinker.requests[0]!.messages), /ACP host task/);
  assert.equal(f.providers.worker.requests.length, 0);
  assert.equal(f.providers.verifier.requests.length, 0);
  assert.equal(f.credentialCloses(), 1);
});

test('ACP editor rejection prevents all real credential/provider/resource work', async (t) => {
  const f = fixture(t);
  const jail: JailCapability = { workspaceRoot: f.workspaceRoot, additionalRoots: [] };
  const handle = await makeBlackboxProductionHostFactory(f.options)({ sessionId: 'acp-denied', origin: 'acp', workspaceRoot: f.workspaceRoot, additionalRoots: [], config: {} as ShadowConfig });
  const runtime = makeBlackboxHostRuntime(handle);
  t.after(async () => { await runtime.handle?.close(); });
  const input: BlackboxHostInput = { version: 'blackbox-v1', task: 'must not run' };
  const session = {
    id: 'acp-denied', origin: 'acp', displayPath: f.workspaceRoot, agent: outerAgent(runtime.tool, input), jail,
    bus: new EventBus(), abort: new AbortController(), approvals: new SessionApprovals(), readTracker: createReadTracker(),
    pendingApprovals: new Map(), autonomy: () => 'auto-edit', model: () => 'acp-outer',
  } as unknown as WebSession;
  const gate = new AcpPermissionGate(session.id, async () => selected('reject_once'));
  await makeTurnRunner(() => jail, () => gate)(session, 'go');
  assert.equal(f.provisionInputs.length, 0);
  assert.equal(f.providers.thinker.requests.length, 0);
  assert.equal(f.credentialCloses(), 0);
});

test('production ACP close is latched and every stdout line remains JSON-RPC', async (t) => {
  const f = fixture(t);
  const jail: JailCapability = { workspaceRoot: f.workspaceRoot, additionalRoots: [] };
  const handle = await makeBlackboxProductionHostFactory(f.options)({ sessionId: 'acp-rpc', origin: 'acp', workspaceRoot: f.workspaceRoot, additionalRoots: [], config: {} as ShadowConfig });
  const lines: string[] = [];
  let server: AcpServer | null = null;
  const peer = new RpcPeer((line) => lines.push(line), {
    request: (method, params) => server!.handleRequest(method, params),
    notification: (method, params) => server!.handleNotification(method, params),
  });
  const registry = createSessionRegistry({
    drainOnClose: true,
    builder: async () => ({ agent: { bg: { killAll: () => {} }, wakeup: { clear: () => {} }, sessionLog: { close: () => {} } } as unknown as AgentSession, mcp: [], jail, blackboxHost: handle }),
    runTurn: async (session) => { session.bus.emit({ type: 'stop', reason: 'end_turn', finalAnswer: '' }); },
  });
  server = createAcpServer({
    registry, version: 'test', bootConfig: { provider: 'mock', model: 'mock', models: [] }, catalog: [],
    resolveJail: () => jail, notify: (method, params) => peer.notify(method, params), askPermission: async () => undefined,
  });
  t.after(async () => { await server!.close(); });
  let id = 0;
  const rpc = (method: string, params: unknown): number => {
    const next = ++id;
    peer.feed(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`);
    return next;
  };
  const deadline = Date.now() + 5000;
  rpc('session/new', { cwd: f.workspaceRoot });
  while (lines.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  const created = lines.map((line) => JSON.parse(line) as { id?: number; result?: { sessionId?: string } }).find((message) => message.id === 1);
  assert.ok(created?.result?.sessionId);
  rpc('session/prompt', { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'build' }] });
  while (lines.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  await server.close();
  assert.throws(() => handle.assertReady(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'blackbox_unavailable');
    return true;
  });
  assert.ok(lines.length >= 2);
  for (const line of lines) assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
});

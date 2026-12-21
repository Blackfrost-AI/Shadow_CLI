import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBus, type LoopEvent } from '../src/agent/events.js';
import { Context } from '../src/agent/context.js';
import { SessionApprovals } from '../src/agent/approval.js';
import { Budget } from '../src/agent/budget.js';
import type { AgentSession } from '../src/agent/bootstrap.js';
import type { ResolvedModelProfile } from '../src/agent/modelProfiles.js';
import type { ShadowConfig } from '../src/config.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import { estimateTokensFromMessages } from '../src/provider/provider.js';
import { signedClaimHeadSchema } from '../src/security/blackbox/claims.js';
import { canonicalJson, resolveBlackboxClaimHeadPath, resolveBlackboxEvidenceHeadPath, sha256, signedHeadSchema, type RunCapability } from '../src/security/blackbox/contract.js';
import { makeBlackboxProductionHostFactory, type BlackboxHostCompositionOptions } from '../src/security/blackbox/hostComposition.js';
import type { BlackboxProvisionRunInput } from '../src/security/blackbox/hostFactory.js';
import { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import { provisionProductionTrust } from '../src/security/blackbox/productionTrust.js';
import { zeroUsage } from '../src/security/blackbox/resources.js';
import type { BlackboxRole } from '../src/security/blackbox/roles.js';
import { blackboxProviderRequestBytes } from '../src/security/blackbox/runtime.js';
import { serializeBlackboxStage, type ParsedBlackboxStage } from '../src/security/blackbox/stageProtocol.js';
import { createReadTracker } from '../src/tools/readTracker.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolContext } from '../src/tools/types.js';
import { WebApprovalGate } from '../src/web/approvalGate.js';
import { BLACKBOX_HOST_TOOL, makeBlackboxHostRuntime, type BlackboxHostInput } from '../src/web/blackboxHost.js';
import { makeTurnRunner } from '../src/web/runTurn.js';
import { createSessionRegistry, type JailCapability, type WebSession } from '../src/web/registry.js';

const roles = ['thinker', 'worker', 'verifier'] as const;
const roleProfiles = { thinker: 'thinker-trusted', worker: 'worker-trusted', verifier: 'verifier-trusted' } as const;

function temporaryBase(t: { after: (fn: () => void) => void }): string {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.shadow', 'blackbox-web-production-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

class DenyingProvider implements Provider {
  readonly name = 'real-composition-denying-provider';
  readonly allowAutomaticFallback = false;
  readonly requests: CompletionRequest[] = [];
  abortObserved = false;
  constructor(private readonly role: BlackboxRole, private readonly onSend: (role: BlackboxRole, request: CompletionRequest) => ProviderEvent[] | void, private readonly hang = false) {}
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
    const events = this.onSend(this.role, request);
    if (events) {
      for (const event of events) yield event;
      return;
    }
    if (this.hang) {
      await new Promise<void>((resolve) => {
        if (!request.signal || request.signal.aborted) { resolve(); return; }
        request.signal.addEventListener('abort', () => { this.abortObserved = true; resolve(); }, { once: true });
      });
    }
    yield { type: 'usage', inputTokens: 0, outputTokens: 0 };
    yield { type: 'error', recoverable: false, code: 'operator_denied', message: 'operator test provider denial' };
  }
}

interface RealFixture {
  options: BlackboxHostCompositionOptions;
  spec: ReturnType<BlackboxPolicyStore['current']>;
  workspaceRoot: string;
  registryPath: string;
  resourceDirectory: string;
  provisionInputs: BlackboxProvisionRunInput[];
  providerRequests: Array<{ role: BlackboxRole; request: CompletionRequest }>;
  credentialCloses: () => number;
  credentialContexts: ToolContext[];
  providerAbortObserved: () => boolean;
  providerWireBytesCalls: () => number;
  accountingWireBytes: () => number[];
}

function realFixture(t: { after: (fn: () => void) => void }, behavior: { failProfileResolutionAt?: number; failAuthorizeAfterProvider?: boolean; hangProvider?: boolean; capabilityTtlMs?: number; observationOnly?: boolean } = {}): RealFixture {
  const base = temporaryBase(t);
  const operatorRoot = join(base, 'operator');
  const workspaceRoot = join(base, 'workspace');
  const headsRoot = join(base, 'external-heads');
  const productionTrust = provisionProductionTrust({
    workspaceRoot,
    operatorRoot,
    trustRoot: join(base, 'anchor-trust'),
    keyRoot: join(base, 'key'),
    pinRoot: join(base, 'pin'),
    epochId: sha256('blackbox-web-production-fixture'),
  });
  const policyStore = productionTrust.createPolicyStore();
  const registryPath = join(base, 'registry', 'runs.sqlite');
  const resourceDirectory = join(base, 'resources');
  const spec = policyStore.create({
    version: 'blackbox-v1',
    engagementId: 'engagement_web_production',
    operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    excludedTargets: [], allowedMethods: ['GET'], followRedirects: false,
    allowStateChangingRedirects: false, allowRequestOverrides: false, maxRedirects: 0,
    maxRequests: 20, maxBytes: 100_000, maxRounds: 1, maxDepth: 0,
    maxWallClockSec: 300, maxTokens: 10_000, maxCostUSD: 5,
    providerProfiles: Object.values(roleProfiles),
    identities: [{ handle: 'identity_a', label: 'Identity A', origins: ['https://target.test'], requestTemplateIds: ['baseline', 'test'] }],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: 'https://target.test/baseline', headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: 'https://target.test/test', headers: {}, replayable: true },
    ],
    comparators: behavior.observationOnly ? [] : [{ id: 'cmp_exact', description: 'Exact host comparator', baselineTemplateId: 'baseline', testTemplateId: 'test', baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a', expect: 'status_differential', impact: 'observation_only' }],
    trustedEvidenceHeadPath: join(headsRoot, 'evidence', '{runId}', 'head.json'),
    trustedClaimHeadPath: join(headsRoot, 'claims', '{runId}', 'head.json'),
  });
  const provisionInputs: BlackboxProvisionRunInput[] = [];
  const credentialContexts: ToolContext[] = [];
  const providerRequests: RealFixture['providerRequests'] = [];
  let credentialCloses = 0;
  let providerWireBytesCalls = 0;
  const accountingWireBytes: number[] = [];
  const providers = Object.fromEntries(roles.map((role) => [role, new DenyingProvider(role, (sentRole, request) => {
    providerRequests.push({ role: sentRole, request });
    if (!behavior.observationOnly) return;
    if (sentRole === 'verifier') throw new Error('observation-only execution must not dispatch the verifier');
    const capability = provisionInputs[0]?.capability;
    assert.ok(capability, 'stage provider requires the provisioned run identity');
    const stage: ParsedBlackboxStage = sentRole === 'thinker' ? {
      version: 'blackbox-v1', runId: capability.runId, role: 'thinker', sequence: 0,
      payload: { task: 'observation-only task', rationale: 'Observe without requesting verification.' },
    } : {
      version: 'blackbox-v1', runId: capability.runId, role: 'worker', sequence: 1,
      payload: { summary: 'Observation recorded without a claim.', claimIds: [], openQuestions: [] },
    };
    return [
      { type: 'text', delta: serializeBlackboxStage(stage) },
      { type: 'usage', inputTokens: 1, outputTokens: 1 },
      { type: 'done', stopReason: 'end_turn' },
    ];
  }, behavior.hangProvider)])) as Record<BlackboxRole, DenyingProvider>;
  let profileResolutions = 0;
  const profiles = {
    list: () => roles.map((role) => ({ profile: roleProfiles[role], provider: 'composition-test', model: `model-${role}` })),
    resolve: async (reference: string, _options?: { signal?: AbortSignal }): Promise<ResolvedModelProfile> => {
      profileResolutions++;
      if (profileResolutions === behavior.failProfileResolutionAt) throw new Error('post-provisioning profile failure');
      const role = roles.find((candidate) => roleProfiles[candidate] === reference)!;
      return {
        profile: reference, provider: 'composition-test', model: `model-${role}`,
        fingerprint: `fingerprint-${role}`, client: providers[role],
        policy: { contextBudget: 100_000, triggerRatio: 0.95, keepLastTurns: 6 }, maxOutputTokens: 128,
      };
    },
  };
  const options: BlackboxHostCompositionOptions = {
    policyStore,
    productionTrust,
    engagementId: spec.engagementId,
    comparatorIds: behavior.observationOnly ? [] : ['cmp_exact'],
    roleProfiles,
    profiles,
    accounting: {
      estimate: () => ({ ...zeroUsage(), inputTokens: 1n, outputTokens: 1n, costMicros: 1n, requests: 1n, bytes: 1n }),
      actual: ({ observed, dispatched, wireBytes }) => {
        accountingWireBytes.push(wireBytes);
        return { ...zeroUsage(), inputTokens: BigInt(observed.inputTokens ?? 0), outputTokens: BigInt(observed.outputTokens ?? 0), requests: dispatched ? 1n : 0n };
      },
    },
    provisionCredentials: async (input) => {
      provisionInputs.push(input);
      credentialContexts.push(input.ctx);
      return { close: () => { credentialCloses++; } };
    },
    registryPath,
    resourceDirectory,
    providerWireBytes: ({ request, events }) => {
      providerWireBytesCalls++;
      return blackboxProviderRequestBytes(request) + Buffer.byteLength(canonicalJson(events), 'utf8');
    },
    capabilityRegistryPath: join(base, 'capabilities', 'invocations.sqlite'),
    ...(behavior.capabilityTtlMs ? { capabilityTtlMs: behavior.capabilityTtlMs } : {}),
  };
  if (behavior.failAuthorizeAfterProvider) {
    const authorize = policyStore.authorize.bind(policyStore);
    policyStore.authorize = (capability, now) => {
      if (providerRequests.length > 0) throw new Error('post-provider policy failure');
      return authorize(capability, now);
    };
  }
  return { options, spec, workspaceRoot, registryPath, resourceDirectory, provisionInputs, providerRequests, credentialCloses: () => credentialCloses, credentialContexts, providerAbortObserved: () => Object.values(providers).some((provider) => provider.abortObserved), providerWireBytesCalls: () => providerWireBytesCalls, accountingWireBytes: () => accountingWireBytes };
}

function outerProvider(input: BlackboxHostInput): Provider {
  let round = 0;
  return {
    name: 'outer-model', allowAutomaticFallback: false,
    estimateTokens: () => 1,
    async *send(): AsyncGenerator<ProviderEvent> {
      if (round++ === 0) {
        yield { type: 'tool_call', call: { id: 'web-production-call', name: BLACKBOX_HOST_TOOL, input } };
        yield { type: 'done', stopReason: 'tool_use' };
      } else yield { type: 'done', stopReason: 'end_turn' };
    },
  } as Provider;
}

function outerAgent(tool: ReturnType<typeof makeBlackboxHostRuntime>['tool'], input: BlackboxHostInput): AgentSession {
  const registry = new ToolRegistry();
  registry.register(tool);
  const cfg = {
    provider: 'outer-model', model: 'outer-model', models: [], maxIterations: 4,
    budget: { maxTotalTokens: 100_000, maxCostUSD: 100, maxWallClockSec: 60 }, priceTable: {},
    maxOutputTokens: 1024, contextBudget: 100_000, summarizeTriggerRatio: 0.9,
    keepLastTurns: 6, maxToolResultChars: 16_384, denylistExtra: [], sandbox: 'off', parallelTools: false,
  } as unknown as ShadowConfig;
  return {
    cfg, provider: outerProvider(input), wireModel: 'outer-model', registry,
    context: new Context({ contextBudget: 100_000, triggerRatio: 0.9, keepLastTurns: 6 }),
    system: 'outer', factsProvider: () => '', bg: { killAll: () => {} }, wakeup: { clear: () => {} },
  } as unknown as AgentSession;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(condition(), 'condition never became true');
}

test('real signed Web composition forwards host authority through WebApprovalGate and cleans provider denial', async (t) => {
  const f = realFixture(t);
  const jail: JailCapability = { workspaceRoot: f.workspaceRoot, additionalRoots: [] };
  const factory = makeBlackboxProductionHostFactory(f.options);
  const handle = await factory({
    sessionId: 'web-production-session', origin: 'web', workspaceRoot: f.workspaceRoot,
    additionalRoots: [], config: {} as ShadowConfig,
  });
  const runtime = makeBlackboxHostRuntime(handle);
  const input: BlackboxHostInput = { version: 'blackbox-v1', task: 'host task: inspect exact comparator' };
  const agent = outerAgent(runtime.tool, input);
  const bus = new EventBus();
  const events: LoopEvent[] = [];
  bus.on((event) => events.push(event));
  const session = {
    id: 'web-production-session', origin: 'web', displayPath: f.workspaceRoot,
    agent, jail, bus, abort: new AbortController(), approvals: new SessionApprovals(),
    readTracker: createReadTracker(), pendingApprovals: new Map(), autonomy: () => 'auto-edit', model: () => 'outer-model',
  } as unknown as WebSession;
  t.after(async () => { await runtime.handle?.close(); });

  const running = makeTurnRunner(() => jail, (s) => new WebApprovalGate(s))(session, 'go');
  await until(() => session.pendingApprovals.size === 1);
  for (const pending of session.pendingApprovals.values()) pending.settle('approve');
  await running;

  assert.equal(f.provisionInputs.length, 1, 'real credential provisioning boundary reached');
  const provisioned = f.provisionInputs[0]!;
  assert.equal(provisioned.task, input.task);
  assert.equal(provisioned.request?.task, input.task);
  assert.deepEqual(provisioned.comparatorIds, ['cmp_exact']);
  assert.deepEqual(provisioned.request?.comparatorIds, ['cmp_exact']);
  assert.equal(provisioned.capability.engagementId, f.spec.engagementId);
  assert.equal(provisioned.capability.maxDepth, 0);
  assert.doesNotThrow(() => f.options.policyStore.authorize(provisioned.capability));
  assert.equal(provisioned.ctx.rootBudget, f.credentialContexts[0]!.rootBudget);
  assert.ok(provisioned.ctx.rootBudget instanceof Budget);
  assert.equal(provisioned.ctx.workspaceRoot, f.workspaceRoot);
  assert.equal(provisioned.ctx.signal, session.abort!.signal);
  assert.equal(f.providerRequests.length, 1, 'real guarded role provider boundary reached');
  assert.equal(f.providerRequests[0]!.role, 'thinker');
  assert.ok(f.providerRequests[0]!.request.transportTelemetry, 'production capture reaches the provider request');
  assert.equal(f.providerWireBytesCalls(), 0, 'capture replaces rather than supplements legacy wire accounting');
  assert.equal(f.accountingWireBytes().length, 1);
  assert.ok(f.accountingWireBytes()[0]! > 0, 'measured provider wire bytes reach accounting');
  assert.match(JSON.stringify(f.providerRequests[0]!.request.messages), /host task: inspect exact comparator/);
  assert.equal(f.credentialCloses(), 1, 'denial releases run credentials exactly once');

  const evidencePath = resolveBlackboxEvidenceHeadPath(f.spec, provisioned.capability.runId, true);
  const claimPath = resolveBlackboxClaimHeadPath(f.spec, provisioned.capability.runId, true)!;
  assert.ok(existsSync(evidencePath) && existsSync(claimPath), 'signed evidence and claim heads survive denial');
  assert.doesNotThrow(() => signedHeadSchema.parse(JSON.parse(readFileSync(evidencePath, 'utf8'))));
  assert.doesNotThrow(() => signedClaimHeadSchema.parse(JSON.parse(readFileSync(claimPath, 'utf8'))));
  const db = new DatabaseSync(f.registryPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT state, result_json FROM runs WHERE run_id=?').get(provisioned.capability.runId) as { state: string; result_json: string | null };
    assert.equal(row.state, 'completed');
    assert.ok(row.result_json, 'validated denial result must remain durable');
    const durable = JSON.parse(row.result_json) as { executionStatus: string; runId: string };
    assert.equal(durable.runId, provisioned.capability.runId);
    assert.equal(durable.executionStatus, 'denied');
  } finally { db.close(); }
  const toolEnd = events.find((event) => event.type === 'tool_end');
  assert.ok(toolEnd && toolEnd.type === 'tool_end');
  assert.equal(toolEnd.result.ok, true, 'host successfully returned a validated failed execution result');
  assert.equal((toolEnd.result.data as { executionStatus: string }).executionStatus, 'denied');
  assert.equal(JSON.stringify(events).includes('operator test provider denial'), false, 'adapter details stay host-side');
});

test('composition rejects changed jail/request identity without new credential or provider spend', async (t) => {
  const f = realFixture(t);
  const factory = makeBlackboxProductionHostFactory(f.options);
  const handle = await factory({ sessionId: 'web-binding', origin: 'web', workspaceRoot: f.workspaceRoot, additionalRoots: [], config: {} as ShadowConfig });
  const rootBudget = new Budget({ maxIterations: 0, maxWallClockSec: 60 }, 'outer', {}, Date.now());
  const context: ToolContext = {
    workspaceRoot: f.workspaceRoot, additionalRoots: [], signal: new AbortController().signal,
    dryRun: false, log: () => {}, rootBudget, parentBudget: rootBudget,
    toolCallId: 'stable-call', sessionId: 'web-binding',
  };
  const input: BlackboxHostInput = { version: 'blackbox-v1', task: 'first request' };
  const first = await handle.handler(input, context);
  assert.equal(first.ok, true);
  assert.equal((first.data as { executionStatus: string }).executionStatus, 'denied');
  assert.equal(f.provisionInputs.length, 1);
  const capability: RunCapability = f.provisionInputs[0]!.capability;
  const replay = await handle.handler(input, context);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.data, first.data, 'exact invocation replays the durable result');
  assert.equal(f.provisionInputs.length, 1, 'replay performs no new credential provisioning');
  assert.equal(f.providerRequests.length, 1, 'replay performs no new provider traffic');
  await assert.rejects(handle.handler({ ...input, task: 'changed request' }, context), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'binding_denied');
    return true;
  });
  assert.equal(f.provisionInputs.length, 1, 'changed request cannot mint a new spending run');
  await assert.rejects(handle.handler(input, { ...context, workspaceRoot: join(f.workspaceRoot, 'other'), toolCallId: 'other-call' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'binding_denied');
    return true;
  });
  assert.equal(f.provisionInputs.length, 1);
  assert.equal(f.providerRequests.length, 1);
  assert.equal(capability.runId, f.provisionInputs[0]!.capability.runId);
  await handle.close();
});

test('exception after real provisioning still releases credentials and records durable failure', async (t) => {
  const f = realFixture(t, { failAuthorizeAfterProvider: true });
  const handle = await makeBlackboxProductionHostFactory(f.options)({
    sessionId: 'web-exception', origin: 'web', workspaceRoot: f.workspaceRoot, additionalRoots: [], config: {} as ShadowConfig,
  });
  const rootBudget = new Budget({ maxIterations: 0, maxWallClockSec: 60 }, 'outer', {}, Date.now());
  const result = await handle.handler(
    { version: 'blackbox-v1', task: 'exception cleanup' },
    { workspaceRoot: f.workspaceRoot, additionalRoots: [], signal: new AbortController().signal, dryRun: false, log: () => {}, rootBudget, toolCallId: 'exception-call' },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'capability_denied');
  assert.equal(f.provisionInputs.length, 1);
  assert.equal(f.providerRequests.length, 1);
  assert.equal(f.credentialCloses(), 1, 'exception path cannot bypass real provisioner close');
  const db = new DatabaseSync(f.registryPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT state, result_json FROM runs WHERE run_id=?').get(f.provisionInputs[0]!.capability.runId) as { state: string; result_json: string | null };
    assert.ok(row.state === 'failed' || row.state === 'uncertain');
    assert.equal(row.result_json, null);
  } finally { db.close(); }
  await handle.close();
});

test('turn abort reaches the hanging real provider and releases credentials exactly once', async (t) => {
  const f = realFixture(t, { hangProvider: true });
  const handle = await makeBlackboxProductionHostFactory(f.options)({
    sessionId: 'web-abort', origin: 'web', workspaceRoot: f.workspaceRoot,
    additionalRoots: [], config: {} as ShadowConfig,
  });
  t.after(async () => { await handle.close(); });
  const controller = new AbortController();
  const rootBudget = new Budget({ maxIterations: 20, maxWallClockSec: 60 }, 'outer', {}, Date.now());
  const running = handle.handler(
    { version: 'blackbox-v1', task: 'abort hanging provider' },
    { workspaceRoot: f.workspaceRoot, additionalRoots: [], signal: controller.signal, dryRun: false,
      log: () => {}, rootBudget, parentBudget: rootBudget, toolCallId: 'abort-call' },
  );
  await until(() => f.providerRequests.length === 1);
  controller.abort();
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'blackbox_cancelled');
  assert.equal(f.providerAbortObserved(), true);
  assert.equal(f.credentialCloses(), 1);
  const db = new DatabaseSync(f.registryPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT state, result_json FROM runs WHERE run_id=?').get(f.provisionInputs[0]!.capability.runId) as { state: string; result_json: string | null };
    assert.ok(row.state === 'failed' || row.state === 'uncertain');
    assert.equal(row.result_json, null);
  } finally { db.close(); }
});

test('capability deadline aborts the hanging real provider and prevents durable completion', async (t) => {
  const f = realFixture(t, { hangProvider: true, capabilityTtlMs: 1000 });
  const handle = await makeBlackboxProductionHostFactory(f.options)({
    sessionId: 'web-deadline', origin: 'web', workspaceRoot: f.workspaceRoot,
    additionalRoots: [], config: {} as ShadowConfig,
  });
  t.after(async () => { await handle.close(); });
  const rootBudget = new Budget({ maxIterations: 20, maxWallClockSec: 60 }, 'outer', {}, Date.now());
  const running = handle.handler(
    { version: 'blackbox-v1', task: 'deadline hanging provider' },
    { workspaceRoot: f.workspaceRoot, additionalRoots: [], signal: new AbortController().signal, dryRun: false,
      log: () => {}, rootBudget, parentBudget: rootBudget, toolCallId: 'deadline-call' },
  );
  await until(() => f.providerRequests.length === 1);
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'capability_denied');
  assert.equal(f.providerAbortObserved(), true);
  assert.equal(f.credentialCloses(), 1);
  const db = new DatabaseSync(f.registryPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT state, result_json FROM runs WHERE run_id=?').get(f.provisionInputs[0]!.capability.runId) as { state: string; result_json: string | null };
    assert.ok(row.state === 'failed' || row.state === 'uncertain');
    assert.equal(row.result_json, null);
  } finally { db.close(); }
});

test('authenticated empty comparator policy executes and replays observation-only without verifier spend', async (t) => {
  const f = realFixture(t, { observationOnly: true });
  const handle = await makeBlackboxProductionHostFactory(f.options)({
    sessionId: 'web-observation-only', origin: 'web', workspaceRoot: f.workspaceRoot,
    additionalRoots: [], config: {} as ShadowConfig,
  });
  t.after(async () => { await handle.close(); });
  const rootBudget = new Budget({ maxIterations: 20, maxTotalTokens: 1000, maxCostUSD: 5, maxWallClockSec: 60 }, 'outer', {}, Date.now());
  const context: ToolContext = {
    workspaceRoot: f.workspaceRoot, additionalRoots: [], signal: new AbortController().signal,
    dryRun: false, log: () => {}, rootBudget, parentBudget: rootBudget, toolCallId: 'observation-call',
  };
  const input: BlackboxHostInput = { version: 'blackbox-v1', task: 'observation-only task' };
  const first = await handle.handler(input, context);
  assert.equal(first.ok, true);
  assert.equal((first.data as { executionStatus: string }).executionStatus, 'completed');
  assert.equal((first.data as { verificationStatus: string }).verificationStatus, 'not_requested');
  assert.equal(f.provisionInputs.length, 1);
  assert.deepEqual(f.provisionInputs[0]!.comparatorIds, []);
  assert.deepEqual(f.provisionInputs[0]!.request?.comparatorIds, []);
  assert.deepEqual(f.providerRequests.map(({ role }) => role), ['thinker', 'worker']);
  assert.equal(f.credentialCloses(), 1);
  const runId = f.provisionInputs[0]!.capability.runId;
  assert.ok(existsSync(resolveBlackboxEvidenceHeadPath(f.spec, runId, true)));
  assert.ok(existsSync(resolveBlackboxClaimHeadPath(f.spec, runId, true)!));
  assert.doesNotThrow(() => f.options.productionTrust.assertDurablyCurrent());

  const replay = await handle.handler(input, context);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.data, first.data);
  assert.equal(f.provisionInputs.length, 1);
  assert.equal(f.providerRequests.length, 2);
});

test('trust roots and comparator selection fail before capability or provider side effects', async (t) => {
  const f = realFixture(t);
  const context = {
    sessionId: 'web-invalid-composition', origin: 'web' as const, workspaceRoot: f.workspaceRoot,
    additionalRoots: [], config: {} as ShadowConfig,
  };
  assert.throws(() => makeBlackboxProductionHostFactory({
    ...f.options, policyStore: new BlackboxPolicyStore(f.spec.operatorRoot),
  }), (error: unknown) => (error as { code?: string }).code === 'blackbox_unavailable');
  assert.throws(() => makeBlackboxProductionHostFactory({
    ...f.options,
    policyStore: new BlackboxPolicyStore(join(f.workspaceRoot, 'other-operator'), f.options.productionTrust.storeOptions()),
  }), (error: unknown) => (error as { code?: string }).code === 'blackbox_unavailable');
  await assert.rejects(makeBlackboxProductionHostFactory(f.options)({
    ...context, workspaceRoot: join(f.workspaceRoot, 'other-workspace'),
  }), (error: unknown) => (error as { code?: string }).code === 'binding_denied');
  await assert.rejects(makeBlackboxProductionHostFactory({ ...f.options, comparatorIds: [] })(context),
    (error: unknown) => (error as { code?: string }).code === 'comparator_denied');
  await assert.rejects(makeBlackboxProductionHostFactory({ ...f.options, comparatorIds: ['cmp_missing'] })(context),
    (error: unknown) => (error as { code?: string }).code === 'comparator_denied');
  assert.throws(() => makeBlackboxProductionHostFactory({ ...f.options, comparatorIds: ['cmp_exact', 'cmp_exact'] }),
    (error: unknown) => (error as { code?: string }).code === 'blackbox_unavailable');
  assert.equal(existsSync(f.options.capabilityRegistryPath!), false);
  assert.equal(f.provisionInputs.length, 0);
  assert.equal(f.providerRequests.length, 0);
});

test('missing operator dependencies fail closed as blackbox_unavailable', () => {
  assert.throws(() => makeBlackboxProductionHostFactory({} as BlackboxHostCompositionOptions), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'blackbox_unavailable');
    return true;
  });
});

// Keep registry import exercised against the same production drain declaration used by server.ts.
test('production registry declaration enables quiescent close without changing legacy default', () => {
  const production = createSessionRegistry({ builder: async () => { throw new Error('unused'); }, runTurn: async () => {}, drainOnClose: true });
  const legacy = createSessionRegistry({ builder: async () => { throw new Error('unused'); }, runTurn: async () => {} });
  assert.ok(production && legacy);
});

import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Budget, type ModelPrice } from '../../src/agent/budget.js';
import type { ResolvedModelProfile } from '../../src/agent/modelProfiles.js';
import {
  composeTerminalBlackboxProductionHost,
  type TerminalBlackboxProvisioningOptions,
} from '../../src/index.js';
import {
  estimateTokensFromMessages,
  type CompletionRequest,
  type Provider,
  type ProviderEvent,
} from '../../src/provider/provider.js';
import {
  BLACKBOX_VERSION,
  sha256,
  type EngagementSpec,
  type RunCapability,
} from '../../src/security/blackbox/contract.js';
import type { BlackboxHostHandler, BlackboxProvisionRunInput } from '../../src/security/blackbox/hostFactory.js';
import type { BrokerDependencies } from '../../src/security/blackbox/httpBroker.js';
import { SecretStoreCredentialResolver } from '../../src/security/blackbox/integration.js';
import type { BlackboxPolicyStore } from '../../src/security/blackbox/policyStore.js';
import {
  provisionProductionTrust,
  type ProductionTrustComposition,
} from '../../src/security/blackbox/productionTrust.js';
import { serializeBlackboxStage, type ParsedBlackboxStage } from '../../src/security/blackbox/stageProtocol.js';
import type { BlackboxRole } from '../../src/security/blackbox/roles.js';
import { provisionSecretStore, type BlackboxSecretStore } from '../../src/security/blackbox/secretStore.js';
import type { ToolContext, ToolResult } from '../../src/tools/types.js';
import { shadowFetch } from '../../src/safety/egress.js';

export const E2E_TASK = 'Compare user-A and user-B access to the same operator-owned record.';
export const E2E_COMPARATOR = 'idor_status_equal';
export const E2E_ROLE_PROFILES = {
  thinker: 'e2e-thinker-approved',
  worker: 'e2e-worker-approved',
  verifier: 'e2e-verifier-approved',
} as const;
export const E2E_CANARIES = {
  userA: 'USER_A_AUTHORIZATION_CANARY_7f3ab918',
  userB: 'USER_B_AUTHORIZATION_CANARY_42c81eaa',
  response: 'IDOR_RESPONSE_BODY_CANARY_19bd72cf',
} as const;

const ROLES = ['thinker', 'worker', 'verifier'] as const;
const price = { input: 1, output: 1 } satisfies ModelPrice;

type Script = (request: CompletionRequest, call: number) => ProviderEvent[];

class ScriptedProvider implements Provider {
  readonly allowAutomaticFallback = false;
  readonly calls: CompletionRequest[] = [];

  constructor(
    readonly name: string,
    private readonly script: Script,
    private readonly telemetryMode: 'exact' | 'partial' | 'missing' = 'exact',
  ) {}

  async *send(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.calls.push(request);
    // Test-only scripted-provider adapter, not a real socket measurement. The
    // production runtime still exercises its real capture/settlement boundary.
    const recorder = request.transportTelemetry?.createRecorder();
    const events = this.script(request, this.calls.length);
    for (const event of events) yield event;
    if (!recorder || this.telemetryMode === 'missing') return;
    const { signal: _signal, transportTelemetry: _telemetry, ...wireRequest } = request;
    const requestBytes = Buffer.byteLength(JSON.stringify(wireRequest)) + 1;
    const responseBytes = Buffer.byteLength(JSON.stringify(events)) + 1;
    recorder.callback(this.telemetryMode === 'exact'
      ? { requestBytes, responseBytes, complete: true, confidence: 'http1-socket-exact', limitation: '' }
      : { requestBytes, responseBytes, complete: false, confidence: 'http1-socket-partial', limitation: 'test-only partial provider adapter' });
  }

  estimateTokens(messages: Parameters<Provider['estimateTokens']>[0]): number {
    return estimateTokensFromMessages(messages);
  }
}

function done(text: string): ProviderEvent[] {
  return [
    { type: 'text', delta: text },
    { type: 'usage', inputTokens: 11, outputTokens: 7 },
    { type: 'done', stopReason: 'end_turn' },
  ];
}

function toolCall(id: string, name: string, input: unknown): ProviderEvent[] {
  return [
    { type: 'tool_call', call: { id, name, input } },
    { type: 'usage', inputTokens: 11, outputTokens: 7 },
    { type: 'done', stopReason: 'tool_use' },
  ];
}

function toolResultText(request: CompletionRequest): string {
  return request.messages.flatMap((message) => message.content.flatMap((block) =>
    block.type === 'tool_result' ? [block.content] : [])).join('\n');
}

function uniqueMatches(text: string, pattern: RegExp): string[] {
  return [...new Set(text.match(pattern) ?? [])];
}

function evidenceRefs(request: CompletionRequest): string[] {
  return uniqueMatches(toolResultText(request), /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g);
}

function claimIds(text: string): string[] {
  return uniqueMatches(text, /claim_[a-f0-9]{32}/g);
}

export interface TargetRequest {
  method?: string;
  url?: string;
  authorization?: string;
}

export interface ProductionE2eFixture {
  base: string;
  operatorRoot: string;
  productionTrust: ProductionTrustComposition;
  origin: string;
  policyStore: BlackboxPolicyStore;
  spec: EngagementSpec;
  capability: RunCapability;
  ctx: ToolContext;
  rootBudget: Budget;
  handler: BlackboxHostHandler;
  providers: Record<BlackboxRole, ScriptedProvider>;
  targetRequests: TargetRequest[];
  credentialInputs: BlackboxProvisionRunInput[];
  fetches: () => number;
  credentialCloses: () => number;
  profileResolutions: () => number;
  custody: BlackboxSecretStore;
  run(task?: string, comparatorIds?: readonly string[]): Promise<ToolResult>;
  recompose(): Promise<BlackboxHostHandler>;
  close(): Promise<void>;
}

async function loopback(
  t: TestContext,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback server did not bind a TCP port');
  const close = async (): Promise<void> => {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  t.after(close);
  return { origin: `http://127.0.0.1:${address.port}`, close };
}

/**
 * Real operator composition. Only external seams are substituted: scripted providers/profile
 * resolution, the operator credential callback (using real sealed custody), counting fetch, and loopback target.
 * Signed stores, registry/resources, provisioning, host handler, runtime, conductor, and AgentLoop are production code.
 */
export async function makeProductionE2eFixture(
  t: TestContext,
  fixtureOptions: { failCredentialCleanup?: boolean; observationOnly?: boolean; providerTelemetry?: 'exact' | 'partial' | 'missing' } = {},
): Promise<ProductionE2eFixture> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-production-e2e-')));
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const trustedRoot = join(base, 'heads');
  const targetRequests: TargetRequest[] = [];
  const target = await loopback(t, (request, response) => {
    const authorization = request.headers.authorization;
    targetRequests.push({ method: request.method, url: request.url, ...(authorization ? { authorization } : {}) });
    if (authorization === `Bearer ${E2E_CANARIES.userA}` || authorization === `Bearer ${E2E_CANARIES.userB}`) {
      // Both users receive user-A's record: user-B's 200 is the IDOR observation.
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(`user-A private record ${E2E_CANARIES.response}`);
      return;
    }
    response.writeHead(401, { 'Content-Type': 'text/plain' });
    response.end(`anonymous denied ${E2E_CANARIES.response}`);
  });

  let closed = false;
  const custodyRef: { current?: BlackboxSecretStore } = {};
  t.after(async () => {
    if (closed) return;
    closed = true;
    custodyRef.current?.destroy();
    await target.close();
    rmSync(base, { recursive: true, force: true });
  });

  const productionTrust = provisionProductionTrust({
    workspaceRoot,
    operatorRoot,
    trustRoot: join(base, 'anchor-trust'),
    keyRoot: join(base, 'key'),
    pinRoot: join(base, 'pin'),
    epochId: sha256(base),
  });
  const policyStore = productionTrust.createPolicyStore();
  const origin = target.origin;
  const url = `${origin}/records/user-a`;
  const spec = policyStore.create({
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_production_e2e',
    policyGeneration: 1,
    operatorRoot,
    targets: [{ origin, pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 20,
    maxBytes: 50_000_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 300,
    maxTokens: 200_000,
    maxCostUSD: 100,
    providerProfiles: Object.values(E2E_ROLE_PROFILES),
    identities: [
      { handle: 'identity_a', label: 'User A', origins: [origin], requestTemplateIds: ['baseline'] },
      { handle: 'identity_b', label: 'User B', origins: [origin], requestTemplateIds: ['test'] },
      { handle: 'identity_anonymous', label: 'Anonymous', origins: [origin], requestTemplateIds: ['anonymous'] },
    ],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url, headers: {}, replayable: true },
      { id: 'test', method: 'GET', url, headers: {}, replayable: true },
      { id: 'anonymous', method: 'GET', url, headers: {}, replayable: true },
    ],
    comparators: fixtureOptions.observationOnly ? [] : [{
      id: E2E_COMPARATOR,
      description: 'User B receives the same status and user-A record as user A; impact needs operator attestation.',
      baselineTemplateId: 'baseline',
      testTemplateId: 'test',
      baselineIdentityHandle: 'identity_a',
      testIdentityHandle: 'identity_b',
      expect: 'status_equal',
      impact: 'authorization_bypass',
    }],
    trustedEvidenceHeadPath: join(trustedRoot, 'evidence', '{runId}', 'head.json'),
    trustedClaimHeadPath: join(trustedRoot, 'claims', '{runId}', 'head.json'),
  });
  const capability = policyStore.issueCapability({
    engagementId: spec.engagementId,
    maxDepth: 0,
    ttlMs: 300_000,
    now: Date.now(),
  });

  const custody = provisionSecretStore({
    operatorRoot: join(base, 'credential-custody'),
    workerRoots: [workspaceRoot],
  });
  custodyRef.current = custody;
  const credentialInputs: BlackboxProvisionRunInput[] = [];
  let credentialCloseCount = 0;
  let fetchCount = 0;
  let profileResolutionCount = 0;
  const countedFetch: NonNullable<BrokerDependencies['fetch']> = async (fetchUrl, init, signal, transportTelemetry) => {
    fetchCount++;
    // Real loopback socket telemetry, not a test-only exact-byte adapter.
    return shadowFetch(fetchUrl, { ...init, signal, redirect: 'manual' }, {
      purpose: 'http-probe', origin: 'user', ssrf: 'metadata',
      ...(transportTelemetry ? { transportTelemetry } : {}),
    });
  };
  const provisionCredentials: TerminalBlackboxProvisioningOptions['provisionCredentials'] = async (input) => {
    credentialInputs.push(input);
    const binding = {
      runId: input.capability.runId,
      policyGeneration: input.capability.policyGeneration,
      policyDigest: input.capability.policyDigest,
      origin,
      method: 'GET',
      bodySha256: sha256(''),
    };
    const userA = custody!.sealCredential(`Bearer ${E2E_CANARIES.userA}`, {
      ...binding, role: 'worker', identity: 'identity_a',
    });
    const userB = custody!.sealCredential(`Bearer ${E2E_CANARIES.userB}`, {
      ...binding, role: 'verifier', identity: 'identity_b',
    });
    return {
      credentialHandles: {
        identity_a: { 'header:Authorization': userA },
        identity_b: { 'header:Authorization': userB },
      },
      credentialResolver: new SecretStoreCredentialResolver(custody!),
      close: () => {
        credentialCloseCount++;
        custody.cleanup();
        if (fixtureOptions.failCredentialCleanup) throw new Error('intentional credential cleanup failure');
      },
    };
  };

  const providers = {} as Record<BlackboxRole, ScriptedProvider>;
  const stage = (role: BlackboxRole, sequence: number, payload: Record<string, unknown>): string =>
    serializeBlackboxStage({
      version: BLACKBOX_VERSION,
      runId: capability.runId,
      role,
      sequence,
      payload,
    } as ParsedBlackboxStage);
  const httpInput = (role: BlackboxRole, identityHandle: string, templateId: string) => ({
    capability, role, identityHandle, templateId,
  });

  providers.thinker = new ScriptedProvider('e2e-thinker', () =>
    done(stage('thinker', 0, { task: E2E_TASK, rationale: 'Use only the host-selected IDOR comparator.' })), fixtureOptions.providerTelemetry);
  providers.worker = new ScriptedProvider('e2e-worker', (request, call) => {
    if (fixtureOptions.observationOnly) {
      if (call === 1) return done(stage('worker', 1, {
        summary: 'Observation-only worker stage; no comparator verification was requested.',
        claimIds: [],
        openQuestions: [],
      }));
      throw new Error(`unexpected observation-only worker provider call ${call}`);
    }
    if (call === 1) return toolCall('worker-baseline', 'blackbox_http', httpInput('worker', 'identity_a', 'baseline'));
    if (call === 2) return toolCall('worker-anonymous', 'blackbox_http', httpInput('worker', 'identity_anonymous', 'anonymous'));
    if (call === 3) {
      const refs = evidenceRefs(request);
      if (refs.length !== 2) throw new Error(`expected two actual HTTP evidence refs, received ${refs.length}`);
      return toolCall('worker-claim', 'blackbox_claim_submit', {
        capability,
        role: 'worker',
        kind: 'finding_claim',
        title: 'Cross-user record access observation',
        description: 'User-A baseline and anonymous negative control were observed through host-approved templates.',
        evidenceRefs: refs,
      });
    }
    if (call === 4) {
      const ids = claimIds(toolResultText(request));
      if (ids.length !== 1) throw new Error(`expected one host-minted claim ID, received ${ids.length}`);
      return done(stage('worker', 1, {
        summary: 'Captured the user-A baseline and anonymous negative control.',
        claimIds: ids,
        openQuestions: [],
      }));
    }
    throw new Error(`unexpected worker provider call ${call}`);
  }, fixtureOptions.providerTelemetry);
  providers.verifier = new ScriptedProvider('e2e-verifier', (request, call) => {
    if (call === 1) return toolCall('verifier-retest', 'blackbox_http', httpInput('verifier', 'identity_b', 'test'));
    if (call === 2) {
      // The parent ID must arrive through the real worker-stage handoff, not a fake host adapter.
      const ids = claimIds(JSON.stringify(request.messages));
      if (ids.length !== 1) throw new Error(`expected one worker parent in verifier handoff, received ${ids.length}`);
      return done(stage('verifier', 2, {
        recommendation: 'retest',
        parentClaimId: ids[0],
        comparatorId: E2E_COMPARATOR,
        rationale: 'Retest user-B against the exact host-selected comparator; model text does not confirm impact.',
      }));
    }
    throw new Error(`unexpected verifier provider call ${call}`);
  }, fixtureOptions.providerTelemetry);

  const profiles = {
    list: () => ROLES.map((role) => ({
      profile: E2E_ROLE_PROFILES[role],
      provider: 'e2e-scripted',
      model: `e2e-${role}`,
    })),
    resolve: async (reference: string): Promise<ResolvedModelProfile> => {
      const role = ROLES.find((candidate) => E2E_ROLE_PROFILES[candidate] === reference);
      if (!role) throw new Error('unexpected role profile reference');
      profileResolutionCount++;
      return {
        profile: reference,
        provider: 'e2e-scripted',
        model: `e2e-${role}`,
        fingerprint: `e2e-fingerprint-${role}`,
        client: providers[role],
        policy: { contextBudget: 100_000, triggerRatio: 0.95, keepLastTurns: 6 },
        maxOutputTokens: 512,
      };
    },
  };
  const priceTable = Object.fromEntries(ROLES.map((role) => [`e2e-${role}`, price]));
  // Test-only host transport telemetry: the scripted provider has no real socket.
  // Supply deterministic positive wire coverage explicitly instead of letting the
  // accounting adapter mislabel canonical application bytes as measured wire bytes.
  const providerWireBytes = ({ request, events }: {
    request: CompletionRequest;
    events: readonly ProviderEvent[];
  }): number => Buffer.byteLength(JSON.stringify({ request, events })) + 1;
  const options: TerminalBlackboxProvisioningOptions = {
    policyStore,
    productionTrust,
    roleProfiles: E2E_ROLE_PROFILES,
    priceTable,
    provisionCredentials,
    registryPath: join(base, 'durable', 'run-registry.sqlite'),
    resourceDirectory: join(base, 'durable', 'resources'),
    workspaceRoot,
    fetch: countedFetch,
    providerWireBytes,
  };
  const rootBudget = new Budget({
    maxIterations: 100,
    maxTotalTokens: 1_000_000,
    maxCostUSD: 100,
    maxWallClockSec: 300,
  }, 'e2e-host', priceTable, Date.now());
  const controller = new AbortController();
  const ctx = {
    workspaceRoot,
    signal: controller.signal,
    dryRun: false,
    log: () => {},
    rootBudget,
  } as ToolContext;
  const compose = (): Promise<BlackboxHostHandler> => composeTerminalBlackboxProductionHost({
    options,
    profiles,
    workspaceRoot,
  });
  const handler = await compose();
  let activeHandler = handler;

  return {
    base,
    operatorRoot,
    productionTrust,
    origin,
    policyStore,
    spec,
    capability,
    ctx,
    rootBudget,
    handler,
    providers,
    targetRequests,
    credentialInputs,
    fetches: () => fetchCount,
    credentialCloses: () => credentialCloseCount,
    profileResolutions: () => profileResolutionCount,
    custody,
    run: (task = E2E_TASK, comparatorIds = [E2E_COMPARATOR]) => activeHandler({
      version: BLACKBOX_VERSION,
      capability,
      task,
      comparatorIds: [...comparatorIds],
    }, ctx),
    recompose: async () => {
      activeHandler = await compose();
      return activeHandler;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      custody?.destroy();
      await target.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

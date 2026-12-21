import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import { estimateTokensFromMessages } from '../src/provider/provider.js';
import type { ResolvedModelProfile } from '../src/agent/modelProfiles.js';
import { Budget } from '../src/agent/budget.js';
import { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import { BlackboxRunResources, zeroUsage, type ResourceUsage, type StaticPreflightInput } from '../src/security/blackbox/resources.js';
import { BlackboxRuntime, dryRunBlackboxPreflight, type BlackboxHostDataAdapter, type BlackboxRuntimeOptions } from '../src/security/blackbox/runtime.js';
import { serializeBlackboxStage, type ParsedBlackboxStage } from '../src/security/blackbox/stageProtocol.js';
import { BLACKBOX_VERSION, sha256 } from '../src/security/blackbox/contract.js';
import type { BlackboxRole } from '../src/security/blackbox/roles.js';

const findingId = `finding_${'1'.repeat(32)}`;
type Script = (request: CompletionRequest, call: number) => ProviderEvent[];

class ScriptedProvider implements Provider {
  readonly name: string;
  readonly allowAutomaticFallback = true;
  calls: CompletionRequest[] = [];
  constructor(name: string, private readonly script: Script, private readonly onSend?: () => void) { this.name = name; }
  async *send(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.calls.push(request);
    this.onSend?.();
    for (const event of this.script(request, this.calls.length)) yield event;
  }
  estimateTokens(messages: Parameters<Provider['estimateTokens']>[0]): number { return estimateTokensFromMessages(messages); }
}

function done(text: string): ProviderEvent[] {
  return [{ type: 'text', delta: text }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'done', stopReason: 'end_turn' }];
}

function toolCall(id: string, name: string, input: unknown): ProviderEvent[] {
  return [{ type: 'tool_call', call: { id, name, input } }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'done', stopReason: 'tool_use' }];
}

function toolResults(request: CompletionRequest): number {
  return request.messages.filter((message) => message.role === 'user' && message.content.some((block) => block.type === 'tool_result')).length;
}

export interface FixtureOptions {
  scripts?: Partial<Record<BlackboxRole, Script>>;
  fetchImpl?: NonNullable<BlackboxRuntimeOptions['fetch']>;
  roleProfiles?: BlackboxRuntimeOptions['roleProfiles'];
  onSend?: (role: BlackboxRole) => void;
  configure?: (options: BlackboxRuntimeOptions) => BlackboxRuntimeOptions;
}

export async function makeBlackboxFixture(options: FixtureOptions = {}) {
  const parent = join(process.cwd(), '.shadow');
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, 'blackbox-runtime-test-'));
  const operatorRoot = join(base, 'operator');
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const spec = policyStore.create({
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_runtime_test', operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }], excludedTargets: [],
    allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false,
    allowRequestOverrides: false, maxRedirects: 0, maxRequests: 20, maxBytes: 100000,
    maxRounds: 1, maxDepth: 0, maxWallClockSec: 60, maxTokens: 100000,
    providerProfiles: ['thinker-approved', 'worker-approved', 'verifier-approved'],
    identities: [{ handle: 'identity_a', label: 'Identity A', origins: ['https://target.test'], requestTemplateIds: ['baseline', 'test'] }],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: 'https://target.test/baseline', headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: 'https://target.test/test', headers: {}, replayable: true },
    ],
    comparators: [{ id: 'cmp_host', description: 'Host status differential', baselineTemplateId: 'baseline', testTemplateId: 'test', baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a', expect: 'status_differential', impact: 'observation_only' }],
    trustedEvidenceHeadPath: join(base, 'trusted', 'head.json'),
  });
  const capability = policyStore.issueCapability({ engagementId: spec.engagementId, maxDepth: 0 });
  const evidence = new BlackboxEvidenceStore({ operatorRoot, runId: capability.runId, engagementId: spec.engagementId, policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest, trustedHeadPath: spec.trustedEvidenceHeadPath });
  evidence.provisionKeys();
  const resources = new BlackboxRunResources(join(base, 'resources.db'));
  const root = resources.createRoot({ runId: capability.runId, maxDepth: 0, allowDelegation: false, limits: { inputTokens: 1000000n, outputTokens: 1000000n, costMicros: 1000000000n, requests: 1000n, bytes: 10000000n } });
  const providers = {} as Record<BlackboxRole, ScriptedProvider>;
  const stage = (role: BlackboxRole, sequence: number, payload: Record<string, unknown>): string => serializeBlackboxStage({ version: 'blackbox-v1', runId: capability.runId, role, sequence, payload } as ParsedBlackboxStage);
  const capabilityInput = { capability, identityHandle: 'identity_a' };
  const defaultScripts: Record<BlackboxRole, Script> = {
    thinker: () => done(stage('thinker', 0, { task: 'Use only the two host templates.', providerProfile: 'model-cannot-route-this' })),
    worker: (request) => {
      const results = toolResults(request);
      if (results === 0) return toolCall('http-baseline', 'blackbox_http', { ...capabilityInput, role: 'worker', templateId: 'baseline' });
      if (results === 1) return toolCall('http-test', 'blackbox_http', { ...capabilityInput, role: 'worker', templateId: 'test' });
      return done(stage('worker', 1, { summary: 'Observed both host templates.', claimIds: [], openQuestions: [] }));
    },
    verifier: (request) => toolResults(request) === 0
      ? toolCall('http-retest', 'blackbox_http', { ...capabilityInput, role: 'verifier', templateId: 'test' })
      : done(stage('verifier', 2, { recommendation: 'refute', findingId, comparatorId: 'cmp_host', rationale: 'Model opinion only; the host comparator decides.' })),
  };
  for (const role of ['thinker', 'worker', 'verifier'] as const) {
    providers[role] = new ScriptedProvider(`scripted-${role}`, options.scripts?.[role] ?? defaultScripts[role], () => options.onSend?.(role));
  }
  const claims = new Map<string, { claimId: string; findingId: string; kind: 'finding_claim' | 'verifier_opinion'; title: string; description: string; receiptIds: string[] }>();
  const data: BlackboxHostDataAdapter = {
    async submitClaim(input, binding) {
      assert.equal(binding.runId, capability.runId);
      const claimId = `claim_${randomBytes(16).toString('hex')}`;
      const findingId = input.findingId ?? `finding_${randomBytes(16).toString('hex')}`;
      claims.set(claimId, { claimId, findingId, kind: input.kind, title: input.title, description: input.description, receiptIds: input.receiptIds ?? [] });
      return { claimId, findingId };
    },
    async projectReceipts(receiptIds) {
      return receiptIds.map((id) => {
        const receipt = evidence.readReceipts().find((item) => item.receiptId === id)!;
        const url = new URL(receipt.url);
        return { schema: 'blackbox.provider-response.v1' as const, requestMethod: receipt.method, origin: url.origin, pathSha256: sha256(url.pathname), querySha256: sha256(url.search), status: receipt.status, bodyBytes: receipt.bodyBytes, bodySha256: receipt.bodySha256, truncated: receipt.truncated, headerNames: [], survivingSideEffects: ['response_received', 'unknown_remote_effects'] };
      });
    },
    async projectClaims(claimIds) { return claimIds.map((id) => claims.get(id)!); },
    async preflightComparator(comparatorId, binding) {
      assert.equal(comparatorId, 'cmp_host');
      assert.equal(binding.runId, capability.runId);
    },
    async resolveComparator(comparatorId) {
      assert.equal(comparatorId, 'cmp_host');
      const receipts = evidence.readReceipts();
      const baseline = receipts.find((receipt) => receipt.templateId === 'baseline' && receipt.kind === 'observation');
      const test = receipts.filter((receipt) => receipt.templateId === 'test' && receipt.kind === 'observation').at(-1);
      if (!baseline || !test) throw new Error('comparator observations not yet present');
      return { baselineReceiptId: baseline.receiptId, testReceiptId: test.receiptId, operatorImpactConfirmed: false };
    },
  };
  let fetches = 0;
  const fetchImpl = options.fetchImpl ?? (async (url: string) => {
    fetches++;
    return new Response(url.includes('/baseline') ? 'baseline-body' : 'test-body', { status: url.includes('/baseline') ? 200 : 403 });
  });
  const countedFetch = async (url: string, init: RequestInit, signal: AbortSignal): Promise<Response> => {
    if (options.fetchImpl) fetches++;
    return fetchImpl(url, init, signal);
  };
  const roleProfiles = options.roleProfiles ?? { thinker: 'thinker-approved', worker: 'worker-approved', verifier: 'verifier-approved' };
  let runtimeOptions: BlackboxRuntimeOptions = {
    policyStore, capability, roleProfiles,
    resolveProfile: async (reference, role) => ({
      profile: reference, provider: 'scripted', model: `model-${role}`, client: providers[role], fingerprint: `fingerprint-${role}`,
      policy: { contextBudget: 100000, triggerRatio: 0.95, keepLastTurns: 6 }, maxOutputTokens: 2048,
    }) satisfies ResolvedModelProfile,
    data,
    accounting: {
      estimate: () => ({ ...zeroUsage(), inputTokens: 16n, outputTokens: 16n, requests: 1n }),
      actual: ({ observed }) => ({ ...zeroUsage(), inputTokens: BigInt(observed.inputTokens ?? 0), outputTokens: BigInt(observed.outputTokens ?? 0), requests: 1n }),
    },
    resources, root, rootBudget: new Budget({ maxIterations: 0 }, 'shared', {}, Date.now()), evidence,
    fetch: countedFetch, workspaceRoot: join(base, 'worker'),
  };
  if (options.configure) runtimeOptions = options.configure(runtimeOptions);
  try {
    const runtime = await BlackboxRuntime.create(runtimeOptions);
    return { runtime, capability, spec, evidence, resources, providers, claims, fetches: () => fetches, close: () => { runtime.close(); resources.close(); rmSync(base, { recursive: true, force: true }); } };
  } catch (error) {
    resources.close();
    rmSync(base, { recursive: true, force: true });
    throw error;
  }
}

test('real AgentLoop rejects a non-envelope stage without target traffic', async (t) => {
  const fixture = await makeBlackboxFixture({ scripts: { thinker: () => done('not a stage') } });
  t.after(fixture.close);
  await assert.rejects(fixture.runtime.runStage('thinker', 0, { task: 'host task' }), /stage protocol failed/);
  assert.equal(fixture.providers.thinker.calls.length, 1);
  assert.equal(fixture.fetches(), 0);
});

test('missing host authority fails before provider spend or target traffic', async () => {
  let sends = 0;
  await assert.rejects(makeBlackboxFixture({
    onSend: () => { sends++; },
    roleProfiles: { thinker: 'thinker-approved', worker: 'model-selected-unapproved', verifier: 'verifier-approved' },
  }), /provider pool/);
  assert.equal(sends, 0);
});

test('dry-run is static, non-delegating, and inert', () => {
  const input: StaticPreflightInput = { runId: 'run_dry', maxDepth: 0, allowDelegation: false, limits: { inputTokens: 100n, outputTokens: 100n, costMicros: 100n, requests: 2n, bytes: 100n }, operations: [{ role: 'thinker', depth: 0, kind: 'provider', estimate: { ...zeroUsage(), inputTokens: 1n, requests: 1n } }] };
  const report = dryRunBlackboxPreflight(input);
  assert.equal(report.ok, true);
  assert.equal(report.estimatedUsage.requests, 1n);
  const denied = dryRunBlackboxPreflight({ ...input, operations: [{ role: 'thinker', depth: 1, kind: 'delegation', estimate: zeroUsage() }] });
  assert.equal(denied.ok, false);
});

test('provider attempt accounting settles into the shared durable root', async (t) => {
  const fixture = await makeBlackboxFixture();
  t.after(fixture.close);
  await fixture.runtime.runStage('thinker', 0, { task: 'host task' });
  const snapshot = fixture.resources.snapshot((fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options.root);
  assert.equal(snapshot.settled.requests, 1n);
  assert.equal(snapshot.settled.inputTokens, 2n);
  assert.equal(snapshot.settled.outputTokens, 1n);
});

test('resource accounting helpers reject negative host usage', async (t) => {
  const fixture = await makeBlackboxFixture({ configure: (options) => ({ ...options, accounting: { ...options.accounting, estimate: (): ResourceUsage => ({ ...zeroUsage(), requests: -1n }) } }) });
  t.after(fixture.close);
  await assert.rejects(fixture.runtime.runStage('thinker', 0, { task: 'host task' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'invalid_accounting');
    return true;
  });
  assert.equal(fixture.fetches(), 0);
});

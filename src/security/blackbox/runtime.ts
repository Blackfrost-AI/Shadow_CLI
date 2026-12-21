import { existsSync } from 'node:fs';
import { z } from 'zod';
import { AgentLoop, type LoopDeps } from '../../agent/loop.js';
import { AutoDenyGate } from '../../agent/approval.js';
import { Budget, type BudgetLimits, type BudgetStop, type PriceTable } from '../../agent/budget.js';
import { Context } from '../../agent/context.js';
import { EventBus } from '../../agent/events.js';
import type { ResolvedModelProfile } from '../../agent/modelProfiles.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../../provider/provider.js';
import { createProviderTransportTelemetryCapture } from '../../provider/telemetry.js';
import { ToolRegistry } from '../../tools/registry.js';
import { fail, ok, type Tool, type ToolResult } from '../../tools/types.js';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  claimInputSchema,
  evidenceReferenceSchema,
  resolveBlackboxEvidenceHeadPath,
  runCapabilitySchema,
  sha256,
  type BlackboxClaimAdapterInput,
  type BlackboxResult,
  type EngagementSpec,
  type OperatorImpactAttestation,
  type RunCapability,
  type SignedEvidenceHead,
} from './contract.js';
import { BlackboxEvidenceStore } from './evidence.js';
import { denialProjectionSchema, type BlackboxDenialProjection } from './denialProjection.js';
import { BlackboxIdentitySessions, type BlackboxCredentialResolver } from './httpSession.js';
import { BlackboxHttpBroker, type BrokerDependencies } from './httpBroker.js';
import { makeProjectedBlackboxHttpTool } from './modelTools.js';
import { BlackboxEvidenceReferences, receiptReferenceContext } from './references.js';
import { DurableBrokerResources } from './integration.js';
import { BlackboxPolicyStore } from './policyStore.js';
import {
  projectUntrustedHandoff,
  serializeModelProjection,
  type ProviderResponseProjection,
} from './projection.js';
import {
  BLACKBOX_ROLES,
  BLACKBOX_TOOL_NAMES,
  authorizeBlackboxToolCall,
  evaluateBlackboxDepth,
  resolveBlackboxRole,
  type BlackboxRole,
} from './roles.js';
import {
  BlackboxRunResources,
  staticDryRunPreflight,
  zeroUsage,
  type DryRunReport,
  type OperationLease,
  type ResourceUsage,
  type RootHandle,
  type SettlementInput,
  type StaticPreflightInput,
} from './resources.js';
import { tryParseBlackboxStage, type ParsedBlackboxStage } from './stageProtocol.js';
import { aggregateVerification, evaluateComparator, type VerificationStatus } from './verification.js';

const ROLES: readonly BlackboxRole[] = ['thinker', 'worker', 'verifier'];
const MAX_HANDOFF_BYTES = 48 * 1024;
const PROVIDER_ITERATOR_CLOSE_TIMEOUT_MS = 1000;

function boundedPromise<T>(operation: Promise<T>, timeoutMs: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (error) {
        reject(error);
      }
    }, timeoutMs);
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function closeProviderIterator(
  iterator: AsyncIterator<ProviderEvent> | undefined,
  _signal: AbortSignal,
): Promise<boolean> {
  if (!iterator) return true;
  const operation = (async (): Promise<boolean> => {
    try {
      // Property access/binding and invocation are all inside the protective
      // boundary: hostile getters cannot bypass the bounded close fallback.
      const returnIterator = iterator.return?.bind(iterator);
      if (!returnIterator) return false;
      // Always give the provider its cleanup call, even after abort. Resolution
      // proves closure; rejection/timeout is handled as unknown capture evidence.
      await returnIterator();
      return true;
    } catch {
      return false;
    }
  })();
  return boundedPromise(operation, PROVIDER_ITERATOR_CLOSE_TIMEOUT_MS, () => false);
}

const roleSchemaForLegacyClaim = z.enum(['thinker', 'worker', 'verifier']);
const legacyClaimInputSchema = z.object({
  capability: runCapabilitySchema,
  role: roleSchemaForLegacyClaim,
  kind: z.enum(['finding_claim', 'verifier_opinion']),
  findingId: z.string().regex(/^finding_[a-f0-9]{32}$/),
  title: z.string().min(1).max(500),
  description: z.string().max(16000),
  receiptIds: z.array(z.string().regex(/^receipt_[a-f0-9]{32}$/)).max(100).default([]),
  parentClaimId: z.string().regex(/^claim_[a-f0-9]{32}$/).optional(),
}).strict();
/** Application-byte lower bound; transport wire telemetry is separately optional. */
export function blackboxProviderRequestBytes(request: CompletionRequest): number {
  const { signal: _signal, ...wireRequest } = request;
  return Buffer.byteLength(canonicalJson(wireRequest), 'utf8');
}

/** Fixed allowlist for model-derived claims. The adapter persists the authoritative record. */
export interface BlackboxClaimProjection {
  claimId: string;
  findingId: string;
  kind: 'finding_claim' | 'verifier_opinion';
  title: string;
  description: string;
  /** Legacy exact-path adapters only; production returns an empty array. */
  receiptIds: string[];
  evidenceRefs?: string[];
  parentClaimId?: string;
}

export interface ComparatorSelection {
  comparatorId: string;
  baselineReceiptId: string;
  testReceiptId: string;
  baselineEvidenceRef: string;
  testEvidenceRef: string;
  evidenceHead: SignedEvidenceHead;
  evidenceHeadDigest: string;
}

/**
 * Host-only persistence/projection ports. evidence.ts currently signs HTTP
 * observations only; these ports are deliberately required rather than
 * pretending that model JSON is a signed claim or a safe receipt projection.
 */
export interface BlackboxHostDataAdapter {
  submitClaim(input: BlackboxClaimAdapterInput, binding: { runId: string; role: BlackboxRole }): Promise<{
    claimId: string;
    findingId: string;
  }>;
  projectReceipts(receiptIds: readonly string[], binding: { runId: string; role: BlackboxRole }): Promise<readonly (ProviderResponseProjection | BlackboxDenialProjection)[]>;
  projectClaims(claimIds: readonly string[], binding: { runId: string; role: BlackboxRole }): Promise<readonly BlackboxClaimProjection[]>;
  /** Static host readiness only; must not require receipts produced by later stages. */
  preflightComparator(comparatorId: string, binding: { runId: string }): Promise<void>;
  resolveComparator(comparatorId: string, binding: { runId: string }, selection?: ComparatorSelection): Promise<{
    baselineReceiptId: string;
    testReceiptId: string;
    operatorImpactConfirmed?: boolean;
  }>;
}

export interface BlackboxObservedProviderUsage {
  /** Distinguishes an explicit all-zero usage event from no usage event. */
  usageReported: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Subset of outputTokens; never an additional billable token axis. */
  reasoningTokens?: number;
  billing?: 'subscription';
}

/**
 * Cache charges are additional to costMicros, which prices only uncached
 * input/output. This lets the runtime detect legacy adapters that omit cache
 * prices instead of silently labelling their lower bound as known.
 */
export interface BlackboxProviderActualUsage extends ResourceUsage {
  cacheReadCostMicros?: bigint;
  cacheWriteCostMicros?: bigint;
}

/** Provider-specific pricing/estimation remains host-owned and explicit. */
export interface BlackboxProviderAccounting {
  estimate(input: {
    role: BlackboxRole;
    profile: ResolvedModelProfile;
    request: CompletionRequest;
  }): ResourceUsage;
  actual(input: {
    role: BlackboxRole;
    profile: ResolvedModelProfile;
    request: CompletionRequest;
    observed: BlackboxObservedProviderUsage;
    outcome: 'completed' | 'failed' | 'cancelled';
    dispatched: boolean;
    /** Host-measured application/request and transport wire bytes when available. */
    requestBytes: number;
    responseBytes: number;
    wireBytes: number;
    /** Distinguishes an exact measured zero from unavailable transport telemetry. */
    wireBytesConfidence?: 'known' | 'unknown';
  }): BlackboxProviderActualUsage;
}

export interface BlackboxRuntimeOptions {
  policyStore: BlackboxPolicyStore;
  capability: RunCapability;
  /** Explicit host role binding; every value must occur in spec.providerProfiles. */
  roleProfiles: Readonly<Record<BlackboxRole, string>>;
  resolveProfile(reference: string, role: BlackboxRole): Promise<ResolvedModelProfile>;
  data: BlackboxHostDataAdapter;
  accounting: BlackboxProviderAccounting;
  resources: BlackboxRunResources;
  root: RootHandle;
  /** Propagated as the shared root for loop/tool context; durable resources enforce ceilings. */
  rootBudget: Budget;
  evidence: BlackboxEvidenceStore;
  /** Shared host-owned reference custody used by the signed claim adapter. */
  evidenceReferences?: BlackboxEvidenceReferences;
  /** Production entry points require authenticated {runId} head templates. */
  requireRunPathTemplates?: boolean;
  /** Explicit operator decision; absent means false. Model text is never passed. */
  operatorImpactAttestation?: OperatorImpactAttestation;
  /** Optional host transport telemetry; unavailable wire bytes remain zero and are reported as an integration limit. */
  providerWireBytes?: (input: { request: CompletionRequest; events: readonly ProviderEvent[]; outcome: 'completed' | 'failed' | 'cancelled' }) => number;
  /** Opt into one bounded real transport capture per client.send. Production enables this. */
  captureProviderTransportTelemetry?: boolean;
  credentialResolver?: BlackboxCredentialResolver;
  credentialHandles?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  fetch?: BrokerDependencies['fetch'];
  signal?: AbortSignal;
  now?: () => number;
  workspaceRoot?: string;
}

export interface BlackboxStageInput {
  /** Host-selected task or a previously sanitized handoff. Never raw target evidence. */
  task: string;
}

export interface BlackboxStageResult {
  stage: ParsedBlackboxStage;
  stopReason: string;
}

export class BlackboxRuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'BlackboxRuntimeError';
  }
}

interface ResolvedRole {
  role: BlackboxRole;
  profile: ResolvedModelProfile;
  tools: readonly Tool[];
}

interface AttemptReservation {
  lease: OperationLease;
  estimate: ResourceUsage;
}

/** Hooks AgentLoop's existing iteration and in-call spending boundaries. */
class BlackboxStageBudget extends Budget {
  constructor(
    limits: BudgetLimits,
    model: string,
    prices: PriceTable,
    now: number,
    private readonly authorize: (now: number) => void,
  ) {
    super(limits, model, prices, now);
  }

  override check(now: number): BudgetStop {
    this.authorize(now);
    const iterations = this.iterationState();
    if (iterations.max !== null && iterations.used >= iterations.max) return 'max_iterations';
    // Call the base implementation directly: Budget.check() virtually calls
    // this.checkSpending(), which would otherwise authorize twice.
    return super.checkSpending(now);
  }

  override checkSpending(now: number): BudgetStop {
    this.authorize(now);
    return super.checkSpending(now);
  }
}

async function nextProviderEvent(
  iterator: AsyncIterator<ProviderEvent>,
  signal: AbortSignal,
): Promise<IteratorResult<ProviderEvent>> {
  if (signal.aborted) return { done: true, value: undefined };
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<IteratorResult<ProviderEvent>>((resolve) => {
    onAbort = () => resolve({ done: true, value: undefined });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const operation = Promise.resolve().then(() => iterator.next());
  // Normal model thinking time is not an iterator-close deadline. Abort still
  // wins immediately; only the subsequent generator return is bounded below.
  return Promise.race([operation, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}
function usageFromBigInt(value: ResourceUsage): BlackboxResult['resourceUsage'] {
  const number = (item: bigint): number => {
    if (item < 0n || item > BigInt(Number.MAX_SAFE_INTEGER)) throw new BlackboxRuntimeError('usage_range', 'Resource usage exceeds safe JavaScript integer range.');
    return Number(item);
  };
  return {
    requests: number(value.requests),
    bytes: number(value.bytes),
    inputTokens: number(value.inputTokens),
    outputTokens: number(value.outputTokens),
    ...(value.costConfidence === 'known' ? { costUSD: number(value.costMicros) / 1_000_000 } : {}),
    costConfidence: value.costConfidence,
    survivingSideEffects: [],
  };
}

function assertUsage<T extends ResourceUsage>(value: T, label: string): T {
  for (const key of ['inputTokens', 'outputTokens', 'costMicros', 'requests', 'bytes'] as const) {
    if (typeof value[key] !== 'bigint' || value[key] < 0n) throw new BlackboxRuntimeError('invalid_accounting', `${label} has invalid ${key}.`);
  }
  if (value.costConfidence !== 'known' && value.costConfidence !== 'unknown') {
    throw new BlackboxRuntimeError('invalid_accounting', `${label} has invalid cost confidence.`);
  }
  if (value.byteConfidence !== undefined && value.byteConfidence !== 'known' && value.byteConfidence !== 'unknown') {
    throw new BlackboxRuntimeError('invalid_accounting', `${label} has invalid byte confidence.`);
  }
  const extended = value as BlackboxProviderActualUsage;
  for (const key of ['cacheReadCostMicros', 'cacheWriteCostMicros'] as const) {
    const item = extended[key];
    if (item !== undefined && (typeof item !== 'bigint' || item < 0n)) throw new BlackboxRuntimeError('invalid_accounting', `${label} has invalid ${key}.`);
  }
  return value;
}

function addTokenTotal(current: number | undefined, increment: number): number {
  const total = (current ?? 0) + increment;
  if (!Number.isSafeInteger(total) || total < 0) throw new BlackboxRuntimeError('usage_range', 'Accumulated provider usage exceeds the safe numeric range.');
  return total;
}

function publicError(_error: unknown): string {
  // Adapter/provider exception text can contain target material. Public results
  // carry stable codes only; detailed errors remain in host-owned logs.
  return 'The host adapter rejected the operation.';
}

/** Inert static preflight. It performs no policy, profile, evidence, job, provider, or socket I/O. */
export function dryRunBlackboxPreflight(input: StaticPreflightInput): DryRunReport {
  const report = staticDryRunPreflight(input);
  const violations = [...report.violations];
  if (input.maxDepth !== 0 || input.allowDelegation === true) {
    violations.push({ operationIndex: null, code: 'delegation_denied', message: 'Hardened black-box dry-run requires maxDepth 0 and allowDelegation false.' });
  }
  input.operations.forEach((operation, index) => {
    if (operation.depth !== 0 || operation.kind === 'delegation' || operation.kind === 'process') {
      violations.push({ operationIndex: index, code: 'delegation_denied', message: 'Black-box stages are non-delegating leaves and exclude processes.' });
    }
  });
  return { ...report, ok: violations.length === 0 && report.withinCeilings, violations };
}

/** The broker settles each hop's total actual bytes; reservations remain estimates only. */
class RuntimeBrokerResources implements NonNullable<BrokerDependencies['resources']> {
  constructor(private readonly durable: DurableBrokerResources) {}
  async reserve(ctx: Parameters<DurableBrokerResources['reserve']>[0], input: Parameters<DurableBrokerResources['reserve']>[1]) {
    return this.durable.reserve(ctx, input);
  }
  async settle(operationId: string, outcome: Parameters<DurableBrokerResources['settle']>[1]): Promise<void> {
    // Preserve omissions for the durable adapter's single fail-closed classifier.
    if (outcome.socketAttempted === false) {
      await this.durable.settle(operationId, { ...outcome, bytes: 0, byteConfidence: 'known' });
    } else {
      await this.durable.settle(operationId, outcome);
    }
  }
  usage() { return this.durable.usage(); }
  get cancellationLinearizationPoint() { return this.durable.cancellationLinearizationPoint; }
}

/**
 * Host-owned blackbox-v1 runtime. Creation is the readiness boundary: all
 * authority, tools, profiles, evidence, sessions, and accounting must resolve
 * before the conductor can create a stage or spend provider traffic.
 */
export class BlackboxRuntime {
  readonly capability: RunCapability;
  readonly spec: EngagementSpec;
  private readonly roles = new Map<BlackboxRole, ResolvedRole>();
  private readonly sessions: BlackboxIdentitySessions;
  private readonly references: BlackboxEvidenceReferences;
  private readonly roleReceiptIds = new Map<BlackboxRole, Set<string>>();
  private readonly roleEvidenceRefs = new Map<BlackboxRole, Map<string, string>>();
  private readonly claimRecords = new Map<string, { findingId: string; role: BlackboxRole; kind: 'finding_claim' | 'verifier_opinion' }>();
  private readonly brokers = new Map<BlackboxRole, BlackboxHttpBroker>();
  private readonly denials: BlackboxResult['denials'] = [];
  private readonly claimIds = new Set<string>();
  private readonly findingIds = new Set<string>();
  private readonly activeAttempts = new Map<string, AbortController>();
  private readonly attemptFinalizations = new Map<string, Promise<void>>();
  private readonly runController = new AbortController();
  private readonly runDeadline: number;
  private runTimer: NodeJS.Timeout | undefined;
  private deadlineExceeded = false;
  private fault = false;

  private constructor(private readonly options: BlackboxRuntimeOptions, spec: EngagementSpec, runDeadline: number) {
    this.capability = options.capability;
    this.spec = spec;
    this.runDeadline = runDeadline;
    this.references = options.evidenceReferences ?? new BlackboxEvidenceReferences(options.capability);
    this.sessions = new BlackboxIdentitySessions(options.capability, {
      ...(options.credentialResolver ? { credentialResolver: options.credentialResolver } : {}),
      ...(options.credentialHandles ? { credentialHandles: options.credentialHandles } : {}),
    });
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private expireDeadline(): never {
    this.deadlineExceeded = true;
    this.runController.abort();
    throw new BlackboxRuntimeError('run_deadline_exceeded', 'The authenticated black-box run deadline has expired.');
  }

  /** Reauthenticate at every loop/dispatch boundary and latch all failures closed. */
  private assertRunAuthorized(now = this.now()): void {
    if (this.deadlineExceeded || !Number.isSafeInteger(now) || now >= this.runDeadline) this.expireDeadline();
    if (this.fault) throw new BlackboxRuntimeError('runtime_fault', 'Runtime is latched closed after an accounting or authorization fault.');
    let spec: EngagementSpec;
    try {
      spec = this.options.policyStore.authorize(this.capability, now);
    } catch {
      this.fault = true;
      this.runController.abort();
      throw new BlackboxRuntimeError('capability_denied', 'Capability reauthorization failed.');
    }
    if (spec.policyDigest !== this.spec.policyDigest || spec.policyGeneration !== this.spec.policyGeneration) {
      this.fault = true;
      this.runController.abort();
      throw new BlackboxRuntimeError('capability_denied', 'Authenticated policy changed during the run.');
    }
    if (this.options.rootBudget.checkSpending(now)) {
      this.fault = true;
      this.runController.abort();
      throw new BlackboxRuntimeError('root_budget_exhausted', 'The original root budget no longer admits provider work.');
    }
  }

  private armDeadlineTimer(): void {
    if (this.runTimer) clearTimeout(this.runTimer);
    const delay = this.runDeadline - this.now();
    if (delay <= 0) {
      try { this.expireDeadline(); } catch { /* timer callbacks must not throw */ }
      return;
    }
    this.runTimer = setTimeout(() => {
      try { this.assertRunAuthorized(); } catch { /* the authorization latch is authoritative */ }
      if (!this.runController.signal.aborted) this.armDeadlineTimer();
    }, Math.min(delay, 2_147_483_647));
    this.runTimer.unref();
  }

  static async create(options: BlackboxRuntimeOptions): Promise<BlackboxRuntime> {
    if (!options.policyStore || !options.data || !options.accounting || !options.resources || !options.root || !options.rootBudget || !options.evidence || !options.resolveProfile ||
        (options.requireRunPathTemplates === true && !options.evidenceReferences)) {
      throw new BlackboxRuntimeError('missing_dependency', 'Hardened mode requires policy, data, accounting, resources, root budget, evidence, and profile resolver dependencies.');
    }
    const createdAt = options.now?.() ?? Date.now();
    const spec = options.policyStore.authorize(options.capability, createdAt);
    const policyDeadline = options.capability.issuedAt + spec.maxWallClockSec * 1000;
    const authorityDeadline = Math.min(options.capability.expiresAt, policyDeadline);
    let runDeadline = authorityDeadline;
    // spendingAxis includes both configured wall clock and the private root
    // backstop. Find its first expired millisecond without mutating the root.
    if (options.rootBudget.spendingAxis(authorityDeadline) === 'wallclock') {
      let low = createdAt;
      let high = authorityDeadline;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if (options.rootBudget.spendingAxis(middle) === 'wallclock') high = middle;
        else low = middle + 1;
      }
      runDeadline = low;
    }
    if (!Number.isSafeInteger(runDeadline)) {
      throw new BlackboxRuntimeError('invalid_deadline', 'Authenticated run deadline arithmetic is invalid.');
    }
    if (options.capability.version !== BLACKBOX_VERSION || options.root.runId !== options.capability.runId) {
      throw new BlackboxRuntimeError('binding_denied', 'Capability and resource root are not bound to the same blackbox-v1 run.');
    }
    if (options.evidence.runId !== options.capability.runId || options.evidence.engagementId !== spec.engagementId ||
        options.evidence.policyGeneration !== spec.policyGeneration || options.evidence.policyDigest !== spec.policyDigest ||
        options.evidence.operatorRoot !== spec.operatorRoot ||
        options.evidence.headPath !== resolveBlackboxEvidenceHeadPath(spec, options.capability.runId, options.requireRunPathTemplates === true)) {
      throw new BlackboxRuntimeError('evidence_binding_denied', 'Evidence store is not bound to the authenticated run and policy.');
    }
    if (!existsSync(options.evidence.privateKeyPath) || !existsSync(options.evidence.publicKeyPath)) {
      throw new BlackboxRuntimeError('evidence_key_missing', 'Dedicated evidence signing keys must be provisioned before runtime creation.');
    }
    const evidenceCheck = options.evidence.verify(options.now?.() ?? Date.now());
    // Empty genesis is valid only when the signed head authenticates it. An
    // uninitialized, malformed, or missing empty ledger must never be accepted
    // merely because it contains zero receipts.
    if (!evidenceCheck.valid) {
      throw new BlackboxRuntimeError('evidence_invalid', 'Authenticated evidence readiness verification failed.');
    }
    const resourceRoot = options.resources.snapshot(options.root);
    if (resourceRoot.runId !== options.capability.runId || resourceRoot.status !== 'active' || resourceRoot.quarantineReason || options.capability.maxDepth !== 0) {
      throw new BlackboxRuntimeError('resource_root_denied', 'Resource root is inactive, quarantined, cross-run, or capability depth is not zero.');
    }
    for (const role of ROLES) {
      const reference = options.roleProfiles?.[role];
      if (!reference || !spec.providerProfiles.includes(reference)) {
        throw new BlackboxRuntimeError('provider_pool_denied', `Host role profile for ${role} is absent from the operator provider pool.`);
      }
      const depth = evaluateBlackboxDepth({ role, depth: 0, requestedDelegation: false });
      if (!depth.allowed) throw new BlackboxRuntimeError('depth_denied', `Canonical ${role} role is not a leaf.`);
      const resolution = resolveBlackboxRole(role, BLACKBOX_ROLES[role].tools);
      if (!resolution.ok) throw new BlackboxRuntimeError('missing_tools', `Canonical ${role} tools are unavailable.`);
    }

    const runtime = new BlackboxRuntime(options, spec, runDeadline);
    runtime.assertRunAuthorized(createdAt);
    // Resolve every profile before provisioning sessions or admitting any stage.
    const resolved = new Map<BlackboxRole, ResolvedModelProfile>();
    for (const role of ROLES) {
      const profile = await options.resolveProfile(options.roleProfiles[role], role);
      if (profile.profile !== options.roleProfiles[role]) {
        throw new BlackboxRuntimeError('profile_binding_denied', `Resolver returned a different profile for ${role}.`);
      }
      resolved.set(role, profile);
    }
    runtime.sessions.provision(spec, options.credentialHandles ?? {});
    for (const role of ROLES) {
      const profile = resolved.get(role)!;
      const tools = runtime.makeRoleTools(role);
      const available = new Set(tools.map((tool) => tool.name));
      const resolution = resolveBlackboxRole(role, available);
      if (!resolution.ok) throw new BlackboxRuntimeError('missing_tools', `Required ${role} tool adapters are missing: ${resolution.missingTools.join(', ')}`);
      runtime.roles.set(role, { role, profile, tools: resolution.definition.tools.map((name) => tools.find((tool) => tool.name === name)!) });
    }
    runtime.assertRunAuthorized();
    runtime.armDeadlineTimer();
    return runtime;
  }

  private makeRoleTools(role: BlackboxRole): Tool[] {
    const tools: Tool[] = [];
    if (role === 'worker' || role === 'verifier') {
      const brokerResources = new RuntimeBrokerResources(new DurableBrokerResources(this.options.resources, this.options.root, { role, depth: 0 }));
      const broker = new BlackboxHttpBroker({
        policyStore: this.options.policyStore,
        sessions: this.sessions,
        evidence: this.options.evidence,
        resources: brokerResources,
        hostBinding: { runId: this.capability.runId, role, assertSessionsBound: (capability) => this.sessions.assertCapability(capability) },
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
        // Only non-hardened injected transports may explicitly retain estimated
        // known bytes when they ignore the recorder. Production always fails closed.
        allowLegacyEstimatedTransportBytes: !this.production && this.options.fetch !== undefined,
        ...(this.options.now ? { now: this.options.now } : {}),
      });
      this.brokers.set(role, broker);
      this.roleReceiptIds.set(role, new Set());
      this.roleEvidenceRefs.set(role, new Map());
      tools.push(makeProjectedBlackboxHttpTool({
        broker, references: this.references, capability: this.capability, role,
        policyStore: this.options.policyStore, evidence: this.options.evidence,
        ...(this.options.now ? { now: this.options.now } : {}),
        onHostResult: (data, authenticated) => {
          const ids = this.roleReceiptIds.get(role)!;
          const refs = this.roleEvidenceRefs.get(role)!;
          for (const unauthenticated of data.receipts) {
            const receipt = authenticated.receipts.find((item) => item.receiptId === unauthenticated.receiptId);
            if (!receipt || canonicalJson(receipt) !== canonicalJson(unauthenticated)) {
              throw new BlackboxRuntimeError('evidence_binding_denied', 'Broker receipt was not in the authenticated snapshot.');
            }
            ids.add(receipt.receiptId);
            const reference = this.references.issue(receipt, receiptReferenceContext(role, receipt));
            refs.set(receipt.receiptId, reference);
          }
        },
      }));
    }
    if (role === 'worker') tools.push(this.makeClaimTool(role));
    if (role === 'thinker' || role === 'verifier') tools.push(this.makeProjectionTool(role, role === 'thinker' ? BLACKBOX_TOOL_NAMES.evidenceProjection : BLACKBOX_TOOL_NAMES.evidenceRead));
    return tools;
  }

  private authorizeInput(raw: unknown, _role: BlackboxRole): RunCapability {
    this.assertRunAuthorized();
    const parsed = z.object({ capability: runCapabilitySchema }).passthrough().safeParse(raw);
    if (!parsed.success) throw new BlackboxRuntimeError('invalid_input', 'A host-issued run capability is required.');
    const spec = this.options.policyStore.authorize(parsed.data.capability, this.options.now?.() ?? Date.now());
    if (canonicalJson(parsed.data.capability) !== canonicalJson(this.capability) || spec.policyDigest !== this.spec.policyDigest || this.fault) {
      throw new BlackboxRuntimeError('capability_denied', 'Capability is stale, cross-run, or the runtime is fail-closed.');
    }
    return this.capability;
  }

  private get production(): boolean {
    return this.options.requireRunPathTemplates === true;
  }

  private recordClaim(
    recorded: { claimId: string; findingId: string },
    role: BlackboxRole,
    kind: 'finding_claim' | 'verifier_opinion',
    parentClaimId?: string,
  ): void {
    if (!/^claim_[a-f0-9]{32}$/.test(recorded.claimId) || !/^finding_[a-f0-9]{32}$/.test(recorded.findingId)) {
      throw new BlackboxRuntimeError('claim_binding_denied', 'Host claim adapter returned invalid identities.');
    }
    if (this.claimRecords.has(recorded.claimId)) throw new BlackboxRuntimeError('claim_binding_denied', 'Host repeated a claim identity.');
    const parent = parentClaimId === undefined ? undefined : this.claimRecords.get(parentClaimId);
    if (kind === 'verifier_opinion' && this.production && (!parent || parent.role !== 'worker' || parent.kind !== 'finding_claim' || parent.findingId !== recorded.findingId)) {
      throw new BlackboxRuntimeError('claim_binding_denied', 'Verifier opinion did not reuse its authenticated worker parent finding.');
    }
    this.claimRecords.set(recorded.claimId, { findingId: recorded.findingId, role, kind });
    this.claimIds.add(recorded.claimId);
    this.findingIds.add(recorded.findingId);
  }

  private makeClaimTool(role: BlackboxRole): Tool {
    return {
      name: BLACKBOX_TOOL_NAMES.claimSubmit,
      description: 'Record a worker finding through the host. Production accepts opaque evidence references only; the host mints claim/finding IDs.',
      risk: 'write', inputSchema: this.production ? claimInputSchema : legacyClaimInputSchema,
      run: async (raw: unknown): Promise<ToolResult> => {
        this.authorizeInput(raw, role);
        if (this.production) {
          const input = claimInputSchema.parse(raw);
          if (input.role !== 'worker' || input.kind !== 'finding_claim' || input.parentClaimId !== undefined ||
              new Set(input.evidenceRefs).size !== input.evidenceRefs.length) {
            throw new BlackboxRuntimeError('role_binding_denied', 'Workers may submit only distinct-reference, parentless finding claims.');
          }
          for (const reference of input.evidenceRefs) {
            const resolved = this.references.resolveHost(reference, this.capability, 'worker');
            if (!this.roleReceiptIds.get('worker')?.has(resolved.receiptId)) {
              throw new BlackboxRuntimeError('receipt_denied', 'Claim reference is outside authenticated worker custody.');
            }
          }
          const recorded = await this.options.data.submitClaim(
            { ...input, capability: this.capability, role } as BlackboxClaimAdapterInput,
            { runId: this.capability.runId, role },
          );
          this.recordClaim(recorded, role, 'finding_claim');
          return ok(BLACKBOX_TOOL_NAMES.claimSubmit, 'write', 0, canonicalJson(recorded), recorded);
        }
        const input = legacyClaimInputSchema.parse(raw);
        if (input.role !== role || input.kind !== 'finding_claim' || input.parentClaimId !== undefined) {
          throw new BlackboxRuntimeError('role_binding_denied', 'Workers may submit only parentless finding claims.');
        }
        const knownReceipts = new Set(this.options.evidence.verifySnapshot(this.options.now?.() ?? Date.now()).receipts.map((receipt) => receipt.receiptId));
        if (input.receiptIds.some((id) => !knownReceipts.has(id))) throw new BlackboxRuntimeError('receipt_denied', 'Claim references an unknown host receipt.');
        const recorded = await this.options.data.submitClaim({ ...input, evidenceRefs: [], capability: this.capability, role }, { runId: this.capability.runId, role });
        this.recordClaim(recorded, role, 'finding_claim');
        return ok(BLACKBOX_TOOL_NAMES.claimSubmit, 'write', 0, canonicalJson(recorded), recorded);
      },
    };
  }

  private makeProjectionTool(role: BlackboxRole, name: string): Tool {
    const productionSchema = z.object({
      capability: runCapabilitySchema,
      evidenceRefs: z.array(evidenceReferenceSchema).max(100).default([]),
      claimIds: z.array(z.string().regex(/^claim_[a-f0-9]{32}$/)).max(100).default([]),
    }).strict();
    const legacySchema = z.object({
      capability: runCapabilitySchema,
      receiptIds: z.array(z.string().regex(/^receipt_[a-f0-9]{32}$/)).max(100).default([]),
      claimIds: z.array(z.string().regex(/^claim_[a-f0-9]{32}$/)).max(100).default([]),
    }).strict();
    return {
      name, description: 'Read fixed-allowlist, bounded, untrusted host projections. Raw receipts, credentials, URLs, headers, and bodies are never returned.',
      risk: 'read', inputSchema: this.production ? productionSchema : legacySchema,
      run: async (raw: unknown): Promise<ToolResult> => {
        this.authorizeInput(raw, role);
        const input = this.production ? productionSchema.parse(raw) : legacySchema.parse(raw);
        const receiptKeys = this.production ? (input as z.infer<typeof productionSchema>).evidenceRefs : (input as z.infer<typeof legacySchema>).receiptIds;
        const binding = { runId: this.capability.runId, role };
        if (new Set(receiptKeys).size !== receiptKeys.length || input.claimIds.some((id) => !this.claimRecords.has(id))) {
          throw new BlackboxRuntimeError('projection_denied', 'Projection references an unknown or cross-run host record.');
        }
        if (this.production) {
          for (const reference of receiptKeys) {
            const resolved = this.references.resolveHost(reference, this.capability, role);
            if (!this.roleReceiptIds.get(role)?.has(resolved.receiptId)) throw new BlackboxRuntimeError('projection_denied', 'Reference is outside role custody.');
          }
        } else {
          const knownReceipts = new Set(this.options.evidence.verifySnapshot(this.options.now?.() ?? Date.now()).receipts.map((receipt) => receipt.receiptId));
          if (receiptKeys.some((id) => !knownReceipts.has(id))) throw new BlackboxRuntimeError('projection_denied', 'Unknown host receipt.');
        }
        const parts: string[] = [];
        if (receiptKeys.length) {
          const projections = await this.options.data.projectReceipts(receiptKeys, binding);
          if (projections.length !== receiptKeys.length) throw new BlackboxRuntimeError('projection_denied', 'Host returned an incomplete receipt projection.');
          for (const projection of projections) {
            const text = projection.schema === 'blackbox.denial.v1'
              ? projectUntrustedHandoff({ content: canonicalJson(denialProjectionSchema.parse(projection)), provenance: 'host-evidence-projection', maxBytes: MAX_HANDOFF_BYTES })
              : serializeModelProjection(projection, { maxBytes: MAX_HANDOFF_BYTES, provenance: 'host-evidence-projection' });
            if (!text) throw new BlackboxRuntimeError('projection_denied', 'Sensitive or oversized receipt projection was withheld.');
            parts.push(text);
          }
        }
        if (input.claimIds.length) {
          const projections = await this.options.data.projectClaims(input.claimIds, binding);
          if (projections.length !== input.claimIds.length) throw new BlackboxRuntimeError('projection_denied', 'Host returned an incomplete claim projection.');
          for (const projection of projections) {
            const safe = this.production ? {
              claimId: projection.claimId, findingId: projection.findingId, kind: projection.kind,
              title: projection.title, description: projection.description,
              evidenceRefs: projection.evidenceRefs ?? [],
              ...(projection.parentClaimId ? { parentClaimId: projection.parentClaimId } : {}),
            } : projection;
            const text = projectUntrustedHandoff({ content: canonicalJson(safe), provenance: 'host-evidence-projection', maxBytes: MAX_HANDOFF_BYTES });
            if (!text) throw new BlackboxRuntimeError('projection_denied', 'Sensitive or oversized claim projection was withheld.');
            parts.push(text);
          }
        }
        const summary = parts.join('\n');
        if (Buffer.byteLength(summary, 'utf8') > MAX_HANDOFF_BYTES) throw new BlackboxRuntimeError('projection_denied', 'Aggregate projection exceeds the model handoff ceiling.');
        const result = ok(name, 'read', 0, summary || projectUntrustedHandoff({ content: '[]', provenance: 'host-evidence-projection', maxBytes: MAX_HANDOFF_BYTES })!, { projected: true });
        result.summaryOnly = true;
        // Structured data is host metadata only; summaryOnly prevents generic loop serialization.
        result.data = undefined;
        return result;
      },
    };
  }

  async runStage(role: BlackboxRole, sequence: number, input: BlackboxStageInput): Promise<BlackboxStageResult> {
    if (this.fault) throw new BlackboxRuntimeError('runtime_fault', 'Runtime is latched closed after an accounting or authorization fault.');
    this.assertRunAuthorized();
    const resolved = this.roles.get(role);
    if (!resolved) throw new BlackboxRuntimeError('missing_dependency', `No host-resolved ${role} stage exists.`);
    this.options.policyStore.authorize(this.capability, this.options.now?.() ?? Date.now());
    const claimsAtStageStart = new Set(this.claimRecords.keys());
    const handoff = projectUntrustedHandoff({ content: input.task, provenance: 'host-stage-handoff', maxBytes: MAX_HANDOFF_BYTES });
    if (!handoff) throw new BlackboxRuntimeError('handoff_denied', 'Stage handoff was sensitive, malformed, or oversized.');
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (this.options.signal?.aborted || this.runController.signal.aborted) controller.abort();
    else {
      this.options.signal?.addEventListener('abort', abort, { once: true });
      this.runController.signal.addEventListener('abort', abort, { once: true });
    }
    const registry = new ToolRegistry();
    for (const tool of resolved.tools) {
      registry.register({
        ...tool,
        run: async (toolInput, ctx) => {
          this.assertRunAuthorized();
          const decision = authorizeBlackboxToolCall(role, tool.name);
          if (!decision.allowed) {
            controller.abort();
            return fail(tool.name, tool.risk, 0, decision.code, decision.reason, false);
          }
          try {
            const result = await tool.run(toolInput, ctx);
            if (!result.ok) controller.abort();
            return result;
          } catch (error) {
            this.denials.push({ code: 'tool_denied', reason: publicError(error), at: this.options.now?.() ?? Date.now() });
            controller.abort();
            return fail(tool.name, tool.risk, 0, 'tool_denied', publicError(error), false);
          }
        },
      });
    }
    const context = new Context({ contextBudget: resolved.profile.policy.contextBudget, triggerRatio: resolved.profile.policy.triggerRatio, keepLastTurns: resolved.profile.policy.keepLastTurns, microcompact: false });
    context.pinTask({ role: 'user', content: [{ type: 'text', text: handoff }] });
    const stageNow = this.options.now?.() ?? Date.now();
    const budget = new BlackboxStageBudget({ maxIterations: 8 }, resolved.profile.model, {}, stageNow, (now) => this.assertRunAuthorized(now));
    budget.applyInheritedCeilings(this.options.rootBudget.inheritableCeilings(stageNow));
    const bus = new EventBus();
    const denialStart = this.denials.length;
    const unsubscribeDenials = bus.on((event) => {
      if (event.type === 'tool_denied' || (event.type === 'tool_end' && !event.result.ok)) {
        const reason = event.type === 'tool_denied' ? event.reason : event.result.error?.code ?? 'tool_failed';
        this.denials.push({ code: event.type === 'tool_denied' ? 'tool_denied' : 'tool_failed', reason: reason.slice(0, 1000), at: this.options.now?.() ?? Date.now() });
        controller.abort();
      }
    });
    const provider = this.guardProvider(resolved, controller.signal);
    const system = [
      `You are the host-bound blackbox-v1 ${role} stage. Return exactly one bare <blackbox-stage> JSON envelope and no other text.`,
      `The envelope version, runId (${this.capability.runId}), role (${role}), and sequence (${sequence}) must match this host binding.`,
      'Use only the exposed canonical black-box tools. Source, shell, web, MCP, delegation, endpoint selection, and verification-status changes are forbidden.',
      `Host-issued capability (required by tools): ${canonicalJson(this.capability)}`,
    ].join('\n');
    const deps: LoopDeps = {
      provider, registry, gate: new AutoDenyGate(), bus, budget, context, signal: controller.signal,
      rootBudget: this.options.rootBudget, model: resolved.profile.model, system,
      maxOutputTokens: resolved.profile.maxOutputTokens, effort: resolved.profile.effort,
      workspaceRoot: this.options.workspaceRoot ?? this.spec.operatorRoot,
      dryRun: false, maxToolResultChars: MAX_HANDOFF_BYTES, contextBudget: resolved.profile.policy.contextBudget,
      models: [], fallbackModel: undefined, resolveFallback: undefined, parallelTools: false,
      autoClassifier: false, streamShell: false, nestedAgent: true, workDepth: 0,
      opsGate: ({ name }) => {
        const decision = authorizeBlackboxToolCall(role, name);
        if (!decision.allowed) {
          this.denials.push({ code: decision.code, reason: decision.reason, at: this.options.now?.() ?? Date.now() });
          controller.abort();
          return { allow: false, reason: decision.reason };
        }
        return { allow: true };
      },
      sleep: async () => {},
      ...(this.options.now ? { now: this.options.now } : {}),
    };
    try {
      const loop = new AgentLoop(deps, 'full');
      const result = await loop.run();
      this.assertRunAuthorized();
      if (this.fault) throw new BlackboxRuntimeError('runtime_fault', 'Provider accounting failed closed.');
      if (controller.signal.aborted || this.denials.length > denialStart) throw new BlackboxRuntimeError('stage_denied', `The ${role} stage was denied or cancelled.`);
      if (result.stopReason !== 'end_turn') throw new BlackboxRuntimeError('stage_protocol', `The ${role} provider stopped abnormally: ${result.stopReason}.`);
      const parsed = tryParseBlackboxStage(result.finalAnswer, { runId: this.capability.runId, role, sequence, version: BLACKBOX_VERSION });
      if (!parsed.ok) throw new BlackboxRuntimeError('stage_protocol', `${role} stage protocol failed: ${parsed.code}: ${parsed.reason}`);
      if (this.production && role === 'worker' && parsed.stage.role === 'worker') {
        const created = [...this.claimRecords.entries()].filter(([id]) => !claimsAtStageStart.has(id));
        const expected = created.map(([id]) => id).sort();
        const actual = [...parsed.stage.payload.claimIds].sort();
        if (canonicalJson(actual) !== canonicalJson(expected) || created.some(([, claim]) => claim.role !== 'worker' || claim.kind !== 'finding_claim')) {
          throw new BlackboxRuntimeError('claim_binding_denied', 'Worker stage must name exactly its host-minted finding claim IDs.');
        }
      }
      if (this.production && role === 'verifier' && parsed.stage.role === 'verifier') {
        const parentId = parsed.stage.payload.parentClaimId;
        const parent = parentId === undefined ? undefined : this.claimRecords.get(parentId);
        if (!parentId || parsed.stage.payload.findingId !== undefined || !parent || parent.role !== 'worker' || parent.kind !== 'finding_claim') {
          throw new BlackboxRuntimeError('claim_binding_denied', 'Verifier stage must name an authenticated worker parentClaimId.');
        }
      }
      return { stage: parsed.stage, stopReason: result.stopReason };
    } finally {
      unsubscribeDenials();
      this.options.signal?.removeEventListener('abort', abort);
      this.runController.signal.removeEventListener('abort', abort);
      for (const attempt of this.activeAttempts.values()) attempt.abort();
      await Promise.all([...this.attemptFinalizations.values()]);
      this.activeAttempts.clear();
      this.attemptFinalizations.clear();
    }
  }

  private guardProvider(resolved: ResolvedRole, stageSignal: AbortSignal): Provider {
    const client = resolved.profile.client;
    const options = this.options;
    const capability = this.capability;
    const activeAttempts = this.activeAttempts;
    const attemptFinalizations = this.attemptFinalizations;
    const denials = this.denials;
    const setFault = (): void => { this.fault = true; };
    const assertAuthorized = (now?: number): void => this.assertRunAuthorized(now);
    const now = (): number => this.now();
    const runtime = { options, capability, activeAttempts, attemptFinalizations, denials, setFault, assertAuthorized, now };
    return {
      name: client.name,
      ...(client.baseUrl ? { baseUrl: client.baseUrl } : {}),
      ...(client.selfHosted !== undefined ? { selfHosted: client.selfHosted } : {}),
      allowAutomaticFallback: false,
      estimateTokens: (messages, model) => client.estimateTokens(messages, model),
      async *send(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        runtime.assertAuthorized();
        const requestBytes = blackboxProviderRequestBytes(request);
        const estimate = assertUsage(runtime.options.accounting.estimate({ role: resolved.role, profile: resolved.profile, request }), 'provider estimate');
        if (estimate.costConfidence !== 'known') throw new BlackboxRuntimeError('unknown_cost', 'Provider reservation requires known conservative cost confidence.');
        const requestHash = sha256(canonicalJson({ runId: runtime.capability.runId, role: resolved.role, profile: resolved.profile.fingerprint ?? resolved.profile.profile, model: request.model, maxOutputTokens: request.maxOutputTokens }));
        const lease = runtime.options.resources.issueOperation(runtime.options.root);
        const reservation: AttemptReservation = { lease, estimate };
        const attemptController = new AbortController();
        runtime.activeAttempts.set(lease.operationId, attemptController);
        let markFinalized!: () => void;
        const finalized = new Promise<void>((resolve) => { markFinalized = resolve; });
        runtime.attemptFinalizations.set(lease.operationId, finalized);
        const abort = (): void => attemptController.abort();
        if (request.signal?.aborted || stageSignal.aborted) attemptController.abort();
        else {
          request.signal?.addEventListener('abort', abort, { once: true });
          stageSignal.addEventListener('abort', abort, { once: true });
        }
        const observed: BlackboxObservedProviderUsage = { usageReported: false };
        const events: ProviderEvent[] = [];
        let responseBytes = 0;
        let outcome: 'completed' | 'failed' | 'cancelled' = 'completed';
        let dispatched = false;
        let streamCompleted = false;
        let iterator: AsyncIterator<ProviderEvent> | undefined;
        let capture: ReturnType<typeof createProviderTransportTelemetryCapture> | undefined;
        let captureClosureInvalid: string | undefined;
        let captureFaultLatched = false;
        let settlementInput: SettlementInput | undefined;
        let settlementCompleted = false;
        let pendingCaptureInvalidation: string | undefined;
        let captureInvalidationApplied = false;

        const closeRootAfterAccountingFault = (): void => {
          try {
            runtime.options.resources.cancelRoot(runtime.options.root, {
              reason: 'provider_accounting_fault',
              evidenceHash: sha256(canonicalJson({ operationId: lease.operationId, outcome: 'accounting_fault' })),
            });
          } catch { /* the in-memory fault remains latched if durable closure also fails */ }
        };

        const applyCaptureInvalidation = (reason: string): void => {
          captureClosureInvalid ??= reason;
          if (!captureFaultLatched) {
            captureFaultLatched = true;
            runtime.setFault();
            runtime.denials.push({ code: 'accounting_fault', reason: 'Provider transport evidence was invalidated.', at: runtime.now() });
          }
          if (!settlementCompleted || !settlementInput || captureInvalidationApplied) {
            pendingCaptureInvalidation ??= reason;
            return;
          }
          captureInvalidationApplied = true;
          try {
            runtime.options.resources.invalidateProviderTelemetry(reservation.lease, { ...settlementInput, reason });
          } catch {
            // The durable method latches invalid_accounting on authenticated
            // failures; root closure is a final fail-closed fallback.
            closeRootAfterAccountingFault();
          }
        };

        const cancelBeforeDispatch = (): void => {
          try {
            runtime.options.resources.cancel(reservation.lease, {
              // Explicit host proof: reservation cleanup happened before provider dispatch.
              observed: { ...zeroUsage(), byteConfidence: 'known' },
              evidenceHash: sha256(canonicalJson({ operationId: lease.operationId, outcome: 'not_dispatched' })),
              remoteOutcome: 'none',
            });
          } catch {
            closeRootAfterAccountingFault();
            runtime.setFault();
            runtime.denials.push({ code: 'accounting_fault', reason: 'Provider reservation cleanup failed.', at: runtime.now() });
          }
        };

        const settleAttempt = async (): Promise<void> => {
          let measuredWireBytes = 0;
          let captureConfidence: 'known' | 'unknown' | undefined;
          if (capture) {
            // Capture is exact only after a terminal stream and proven bounded
            // iterator closure. Timeout/rejection late attempts cannot upgrade it.
            if (!streamCompleted) captureClosureInvalid ??= 'provider stream did not complete before settlement';
            if (captureClosureInvalid) captureConfidence = 'unknown';
            const summary = await capture.settle();
            const total = summary.totalBytesLowerBound;
            const validTotal = total !== null && Number.isSafeInteger(total) && total >= 0;
            measuredWireBytes = validTotal ? total as number : 0;
            // Capture replaces, never supplements, legacy providerWireBytes.
            captureConfidence = summary.allExact && validTotal && !captureClosureInvalid ? 'known' : 'unknown';
          } else {
            measuredWireBytes = runtime.options.providerWireBytes?.({ request, events, outcome }) ?? 0;
            if (!Number.isSafeInteger(measuredWireBytes) || measuredWireBytes < 0) throw new Error('invalid provider wire byte accounting');
          }
          const adapted = assertUsage(runtime.options.accounting.actual({
            role: resolved.role, profile: resolved.profile, request, observed, outcome, dispatched,
            requestBytes, responseBytes, wireBytes: measuredWireBytes,
            ...(captureConfidence ? { wireBytesConfidence: captureConfidence } : {}),
          }), 'provider actual usage');
          if (captureConfidence) {
            // Capture is authoritative for the whole attempt, including exact
            // zero and partial/null fallback zero; never substitute app bytes.
            adapted.bytes = BigInt(measuredWireBytes);
            adapted.byteConfidence = captureConfidence;
          }
          const cacheReadCostMicros = adapted.cacheReadCostMicros ?? 0n;
          const cacheWriteCostMicros = adapted.cacheWriteCostMicros ?? 0n;
          if (cacheReadCostMicros < 0n || cacheWriteCostMicros < 0n) throw new BlackboxRuntimeError('invalid_accounting', 'Cache cost cannot be negative.');
          const cacheReadTokens = observed.cacheReadTokens ?? 0;
          const cacheWriteTokens = observed.cacheWriteTokens ?? 0;
          const missingUsage = dispatched && (!observed.usageReported || !streamCompleted);
          const reportedInput = BigInt(observed.inputTokens ?? 0);
          const reportedOutput = BigInt(observed.outputTokens ?? 0);
          const inputTokens = adapted.inputTokens > reportedInput ? adapted.inputTokens : reportedInput;
          let outputTokens = adapted.outputTokens > reportedOutput ? adapted.outputTokens : reportedOutput;
          if (missingUsage) {
            const conservativeInput = estimate.inputTokens > inputTokens ? estimate.inputTokens : inputTokens;
            const conservativeOutput = BigInt(request.maxOutputTokens) > outputTokens ? BigInt(request.maxOutputTokens) : outputTokens;
            outputTokens = conservativeOutput;
            const actual: BlackboxProviderActualUsage = {
              ...adapted,
              ...(captureConfidence ? { byteConfidence: captureConfidence } : {}),
              inputTokens: conservativeInput,
              outputTokens,
              requests: 1n,
              costMicros: adapted.costMicros + cacheReadCostMicros + cacheWriteCostMicros,
              costConfidence: 'unknown',
              ...(!streamCompleted ? { byteConfidence: 'unknown' as const } : {}),
            };
            finishSettlement(actual, measuredWireBytes, cacheReadTokens, cacheWriteTokens);
            return;
          }
          const subscription = observed.billing === 'subscription';
          const cachePriceMissing = !subscription && ((cacheReadTokens > 0 && adapted.cacheReadCostMicros === undefined) ||
            (cacheWriteTokens > 0 && adapted.cacheWriteCostMicros === undefined));
          const combinedCacheReadCost = subscription ? 0n : cacheReadCostMicros;
          const combinedCacheWriteCost = subscription ? 0n : cacheWriteCostMicros;
          const actual: BlackboxProviderActualUsage = {
            ...adapted,
            ...(captureConfidence ? { byteConfidence: captureConfidence } : {}),
            inputTokens,
            outputTokens,
            requests: dispatched ? 1n : 0n,
            costMicros: (subscription ? 0n : adapted.costMicros) + combinedCacheReadCost + combinedCacheWriteCost,
            costConfidence: subscription ? 'known' : adapted.costConfidence === 'unknown' || cachePriceMissing ? 'unknown' : 'known',
          };
          finishSettlement(actual, measuredWireBytes, cacheReadTokens, cacheWriteTokens);
        };

        const finishSettlement = (
          actual: BlackboxProviderActualUsage,
          measuredWireBytes: number,
          cacheReadTokens: number,
          cacheWriteTokens: number,
        ): void => {
          if (actual.requests !== (dispatched ? 1n : 0n)) throw new BlackboxRuntimeError('invalid_accounting', 'Provider request accounting does not match dispatch state.');
          const safeNumber = (value: bigint, label: string): number => {
            if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new BlackboxRuntimeError('usage_range', `${label} exceeds the safe numeric range.`);
            return Number(value);
          };
          const inputTokens = safeNumber(actual.inputTokens, 'input tokens');
          const outputTokens = safeNumber(actual.outputTokens, 'output tokens');
          const costMicros = safeNumber(actual.costMicros, 'cost');
          const safeCacheReadTokens = safeNumber(BigInt(cacheReadTokens), 'cache read tokens');
          const safeCacheWriteTokens = safeNumber(BigInt(cacheWriteTokens), 'cache write tokens');
          safeNumber(actual.requests, 'requests');
          safeNumber(actual.bytes, 'bytes');
          settlementInput = {
            actual: { ...actual },
            evidenceHash: sha256(canonicalJson({ operationId: lease.operationId, runId: runtime.capability.runId, role: resolved.role, outcome, requestBytes, responseBytes, wireBytes: measuredWireBytes, usageReported: observed.usageReported, cacheReadTokens, cacheWriteTokens, reasoningTokens: observed.reasoningTokens ?? 0 })),
            remoteOutcome: !dispatched ? 'none' : outcome === 'completed' ? 'completed' : outcome === 'cancelled' ? 'aborted' : 'unknown',
          };
          const receipt = runtime.options.resources.settle(reservation.lease, settlementInput);
          settlementCompleted = true;
          if (pendingCaptureInvalidation !== undefined) applyCaptureInvalidation(pendingCaptureInvalidation);
          runtime.options.rootBudget.accrueSubagent({
            inputTokens, outputTokens, cacheReadTokens: safeCacheReadTokens, cacheWriteTokens: safeCacheWriteTokens,
            costUSD: costMicros / 1_000_000,
          });
          if (!receipt.withinCeilings || receipt.ceilingExceeded || actual.costConfidence === 'unknown' || actual.byteConfidence === 'unknown') {
            runtime.setFault();
            runtime.denials.push({ code: 'accounting_fault', reason: 'Provider actual usage exceeded a ceiling or has unknown cost.', at: runtime.now() });
          }
        };

        try {
          const admitted = runtime.options.resources.reserve(lease, { role: resolved.role, depth: 0, kind: 'provider', estimate, requestHash });
          if (!admitted.dispatchAllowed) throw new BlackboxRuntimeError('provider_denied', admitted.blockingReason ?? 'Provider reservation denied.');
          if (attemptController.signal.aborted) throw new BlackboxRuntimeError('provider_cancelled', 'Provider cancelled before dispatch.');
          // This is the final authority check before any provider code can run.
          runtime.assertAuthorized();
          dispatched = true;
          capture = runtime.options.captureProviderTransportTelemetry === true || runtime.options.requireRunPathTemplates === true
            ? createProviderTransportTelemetryCapture({ timeoutMs: 1000, onInvalidate: applyCaptureInvalidation })
            : undefined;
          // Preserve the original request/accounting object. Only this fresh
          // outbound request receives the one-capture-per-send factory.
          const stream = client.send({
            ...request,
            signal: attemptController.signal,
            ...(capture ? { transportTelemetry: capture } : {}),
          });
          iterator = stream[Symbol.asyncIterator]();
          for (;;) {
            const next = await nextProviderEvent(iterator, attemptController.signal);
            if (attemptController.signal.aborted) throw new BlackboxRuntimeError('provider_cancelled', 'Provider stream was aborted.');
            if (next.done) {
              streamCompleted = !attemptController.signal.aborted;
              break;
            }
            runtime.assertAuthorized();
            const event = next.value;
            events.push(event);
            responseBytes += Buffer.byteLength(canonicalJson(event), 'utf8');
            if (event.type === 'error') outcome = 'failed';
            if (event.type === 'usage') {
              const values = [event.inputTokens, event.outputTokens, event.cacheReadTokens ?? 0, event.cacheWriteTokens ?? 0, event.reasoningTokens ?? 0];
              if (values.some((value) => !Number.isSafeInteger(value) || value < 0) || (event.reasoningTokens ?? 0) > event.outputTokens) {
                throw new BlackboxRuntimeError('invalid_accounting', 'Provider usage event is invalid or reasoning is not an output subset.');
              }
              if (observed.usageReported && observed.billing !== event.billing) throw new BlackboxRuntimeError('invalid_accounting', 'Provider mixed billing usage events.');
              observed.usageReported = true;
              observed.billing = event.billing;
              observed.inputTokens = addTokenTotal(observed.inputTokens, event.inputTokens);
              observed.outputTokens = addTokenTotal(observed.outputTokens, event.outputTokens);
              observed.cacheReadTokens = addTokenTotal(observed.cacheReadTokens, event.cacheReadTokens ?? 0);
              observed.cacheWriteTokens = addTokenTotal(observed.cacheWriteTokens, event.cacheWriteTokens ?? 0);
              observed.reasoningTokens = addTokenTotal(observed.reasoningTokens, event.reasoningTokens ?? 0);
            }
            runtime.assertAuthorized();
            yield event;
            runtime.assertAuthorized();
          }
        } catch (error) {
          outcome = attemptController.signal.aborted ? 'cancelled' : 'failed';
          throw error;
        } finally {
          request.signal?.removeEventListener('abort', abort);
          stageSignal.removeEventListener('abort', abort);
          runtime.activeAttempts.delete(lease.operationId);
          try {
            if (dispatched && !streamCompleted) {
              outcome = 'cancelled';
              attemptController.abort();
              const closed = await closeProviderIterator(iterator, attemptController.signal);
              if (!closed) captureClosureInvalid ??= 'provider iterator closure did not complete before the bounded deadline';
              if (capture && captureClosureInvalid) {
                // Capture snapshots recorders at settle(). Explicit invalidation
                // prevents a late exact result after an uncertain close.
                capture.invalidate(captureClosureInvalid);
              }
            } else if (attemptController.signal.aborted) outcome = 'cancelled';
          } catch (error) {
            // Hostile iterator properties must not skip accounting or leave the
            // run's finalization promise pending forever.
            outcome = 'failed';
            captureClosureInvalid ??= 'provider iterator finalization failed';
            capture?.invalidate(captureClosureInvalid);
            runtime.setFault();
            runtime.denials.push({ code: 'accounting_fault', reason: publicError(error), at: runtime.now() });
          } finally {
            try {
              if (dispatched) await settleAttempt();
              else cancelBeforeDispatch();
            } catch (error) {
              closeRootAfterAccountingFault();
              runtime.setFault();
              runtime.denials.push({ code: 'accounting_fault', reason: publicError(error), at: runtime.now() });
            } finally {
              markFinalized();
            }
          }
        }
      },
    };
  }

  handoff(content: string): string {
    const projected = projectUntrustedHandoff({ content, provenance: 'host-stage-handoff', maxBytes: MAX_HANDOFF_BYTES });
    if (!projected) throw new BlackboxRuntimeError('handoff_denied', 'Stage handoff was sensitive, malformed, or oversized.');
    return projected;
  }

  async recordVerifierOpinion(stage: Extract<ParsedBlackboxStage, { role: 'verifier' }>, receiptIds: readonly string[]): Promise<string> {
    const title = `Verifier opinion for ${stage.payload.comparatorId}`.slice(0, 500);
    if (this.production) {
      const parentClaimId = stage.payload.parentClaimId;
      const parent = parentClaimId === undefined ? undefined : this.claimRecords.get(parentClaimId);
      if (!parentClaimId || !parent || parent.role !== 'worker' || parent.kind !== 'finding_claim' || receiptIds.length !== 2) {
        throw new BlackboxRuntimeError('claim_binding_denied', 'Verifier opinion requires one worker parent and exact comparator evidence.');
      }
      const baselineRef = this.roleEvidenceRefs.get('worker')?.get(receiptIds[0]!);
      const testRef = this.roleEvidenceRefs.get('verifier')?.get(receiptIds[1]!);
      if (!baselineRef || !testRef) throw new BlackboxRuntimeError('receipt_denied', 'Comparator evidence is outside authenticated role custody.');
      const recorded = await this.options.data.submitClaim({
        capability: this.capability, role: 'verifier', kind: 'verifier_opinion', parentClaimId,
        title, description: stage.payload.rationale, evidenceRefs: [baselineRef, testRef],
      } as BlackboxClaimAdapterInput, { runId: this.capability.runId, role: 'verifier' });
      this.recordClaim(recorded, 'verifier', 'verifier_opinion', parentClaimId);
      return recorded.claimId;
    }
    if (!stage.payload.findingId) throw new BlackboxRuntimeError('claim_binding_denied', 'Legacy verifier finding ID is required.');
    const recorded = await this.options.data.submitClaim({
      capability: this.capability, role: 'verifier', kind: 'verifier_opinion', findingId: stage.payload.findingId,
      title, description: stage.payload.rationale, receiptIds: [...receiptIds], evidenceRefs: [],
    }, { runId: this.capability.runId, role: 'verifier' });
    if (recorded.findingId !== stage.payload.findingId) throw new BlackboxRuntimeError('claim_binding_denied', 'Legacy verifier finding identity changed.');
    this.recordClaim(recorded, 'verifier', 'verifier_opinion');
    return recorded.claimId;
  }

  private selectComparator(comparatorId: string, evidence: ReturnType<BlackboxEvidenceStore['verifySnapshot']>): ComparatorSelection {
    const comparator = this.spec.comparators.find((item) => item.id === comparatorId);
    if (!comparator) throw new BlackboxRuntimeError('comparator_denied', 'Comparator is outside authenticated policy.');
    const select = (role: 'worker' | 'verifier', templateId: string, identityHandle: string) => {
      const ids = this.roleReceiptIds.get(role);
      const matches = evidence.receipts.filter((receipt) => ids?.has(receipt.receiptId) &&
        (receipt.kind === 'observation' || receipt.kind === 'negative_control') && receipt.status >= 100 &&
        receipt.templateId === templateId && receipt.identityHandle === identityHandle);
      if (matches.length !== 1) throw new BlackboxRuntimeError('comparator_denied', `Comparator requires exactly one authenticated ${role} observation.`);
      const receipt = matches[0]!;
      const reference = this.roleEvidenceRefs.get(role)?.get(receipt.receiptId);
      if (!reference) throw new BlackboxRuntimeError('comparator_denied', 'Comparator receipt has no authenticated opaque reference.');
      return { receipt, reference };
    };
    const baseline = select('worker', comparator.baselineTemplateId, comparator.baselineIdentityHandle);
    const test = select('verifier', comparator.testTemplateId, comparator.testIdentityHandle);
    if (baseline.receipt.receiptId === test.receipt.receiptId || test.receipt.completedAt < baseline.receipt.completedAt) {
      throw new BlackboxRuntimeError('comparator_denied', 'Comparator retest must be distinct and fresh.');
    }
    return {
      comparatorId, baselineReceiptId: baseline.receipt.receiptId, testReceiptId: test.receipt.receiptId,
      baselineEvidenceRef: baseline.reference, testEvidenceRef: test.reference,
      evidenceHead: evidence.head, evidenceHeadDigest: sha256(canonicalJson(evidence.head)),
    };
  }

  async verify(comparatorIds: readonly string[]): Promise<{ status: VerificationStatus; head?: BlackboxResult['evidenceHead'] }> {
    const now = this.options.now?.() ?? Date.now();
    const spec = this.options.policyStore.authorize(this.capability, now);
    const evidence = this.options.evidence.verifySnapshot(now);
    const evaluations = [];
    for (const comparatorId of comparatorIds) {
      try {
        const selection = this.production ? this.selectComparator(comparatorId, evidence) : undefined;
        const selected = await this.options.data.resolveComparator(comparatorId, { runId: this.capability.runId }, selection);
        const baseline = evidence.receipts.find((receipt) => receipt.receiptId === selected.baselineReceiptId);
        const test = evidence.receipts.find((receipt) => receipt.receiptId === selected.testReceiptId);
        if (!baseline || !test || (selection && (baseline.receiptId !== selection.baselineReceiptId || test.receiptId !== selection.testReceiptId)) ||
            !this.roleReceiptIds.get('worker')?.has(baseline.receiptId) || !this.roleReceiptIds.get('verifier')?.has(test.receiptId)) {
          throw new BlackboxRuntimeError('comparator_denied', 'Host substituted comparator provenance.');
        }
        let operatorImpactConfirmed = false;
        const comparator = spec.comparators.find((item) => item.id === comparatorId)!;
        if (this.production && comparator.impact !== 'observation_only' && this.options.operatorImpactAttestation) {
          const headDigest = sha256(canonicalJson(evidence.head));
          operatorImpactConfirmed = await this.options.operatorImpactAttestation({
            capability: this.capability, comparatorId, baselineReceiptId: baseline.receiptId, testReceiptId: test.receiptId,
            evidenceHead: evidence.head, evidenceHeadDigest: headDigest,
          }) === true;
        }
        evaluations.push(evaluateComparator({ spec, comparatorId, baseline, test, evidenceValid: true, operatorImpactConfirmed, now }));
      } catch (error) {
        if (error instanceof BlackboxRuntimeError && error.code === 'impact_attestation_denied') throw error;
        evaluations.push({ status: 'denied' as const, comparatorId, reasons: ['Host comparator provenance or attestation was rejected.'], observationReproduced: false, impactVerified: false });
      }
    }
    if (this.production) {
      const current = this.options.evidence.verifySnapshot(this.options.now?.() ?? Date.now());
      if (canonicalJson(current.head) !== canonicalJson(evidence.head)) throw new BlackboxRuntimeError('evidence_binding_denied', 'Evidence head changed during comparator verification.');
    }
    return { status: aggregateVerification(evaluations), head: evidence.head };
  }

  comparatorReceiptIds(comparatorId: string): Promise<{ baselineReceiptId: string; testReceiptId: string; operatorImpactConfirmed?: boolean }> {
    const selection = this.production
      ? this.selectComparator(comparatorId, this.options.evidence.verifySnapshot(this.options.now?.() ?? Date.now()))
      : undefined;
    return this.options.data.resolveComparator(comparatorId, { runId: this.capability.runId }, selection);
  }

  preflightComparator(comparatorId: string): Promise<void> {
    return this.options.data.preflightComparator(comparatorId, { runId: this.capability.runId });
  }

  recordedClaims(): { claimIds: string[]; findingIds: string[] } {
    return { claimIds: [...this.claimIds], findingIds: [...this.findingIds] };
  }

  roster(): BlackboxResult['roster'] {
    return ROLES.map((role) => {
      const profile = this.roles.get(role)!.profile;
      return { role, providerProfile: profile.profile, provider: profile.provider, model: profile.model, ...(profile.fingerprint ? { modelFingerprint: profile.fingerprint } : {}) };
    });
  }

  resultStatus(executionStatus: BlackboxResult['executionStatus'], verificationStatus: VerificationStatus, answer: string): BlackboxResult {
    const snapshot = this.options.resources.snapshot(this.options.root);
    const usage = usageFromBigInt(snapshot.projected);
    usage.survivingSideEffects = snapshot.unknownRemoteSideEffects.map((item) => item.operationId);
    const evidence = this.options.evidence.verifySnapshot(this.options.now?.() ?? Date.now());
    return {
      version: BLACKBOX_VERSION, runId: this.capability.runId, engagementId: this.spec.engagementId,
      policyGeneration: this.spec.policyGeneration, policyDigest: this.spec.policyDigest,
      executionStatus, verificationStatus, findingIds: [...this.findingIds], claimIds: [...this.claimIds],
      receiptIds: evidence.receipts.map((receipt) => receipt.receiptId),
      evidenceHead: evidence.head,
      roster: this.roster(), denials: [...this.denials], resourceUsage: usage, answer: answer.slice(0, 64000),
    };
  }

  async close(): Promise<void> {
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runTimer = undefined;
    this.runController.abort();
    for (const attempt of this.activeAttempts.values()) attempt.abort();
    await Promise.all([...this.attemptFinalizations.values()]);
    this.activeAttempts.clear();
    this.attemptFinalizations.clear();
    this.sessions.close();
  }
}

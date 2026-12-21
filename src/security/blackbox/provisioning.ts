import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ModelPrice } from '../../agent/budget.js';
import type { ResolvedModelProfile } from '../../agent/modelProfiles.js';
import type { CompletionRequest } from '../../provider/provider.js';
import { BlackboxClaimStore, signedClaimHeadSchema } from './claims.js';
import {
  canonicalJson,
  resolveBlackboxClaimHeadPath,
  resolveBlackboxEvidenceHeadPath,
  sha256,
  type BlackboxClaimAdapterInput,
  type BlackboxResult,
  type EngagementSpec,
  type RunCapability,
} from './contract.js';
import { BlackboxEvidenceStore } from './evidence.js';
import {
  makeBlackboxHostHandler,
  type BlackboxHostFactoryDeps,
  type BlackboxHostHandler,
  type BlackboxProvisionRunInput,
  type BlackboxProvisionedRun,
  type BlackboxProvisionRunOutcome,
  type BlackboxRunRequest,
} from './hostFactory.js';
import { projectBlackboxDenial } from './denialProjection.js';
import type { BlackboxCredentialResolver } from './httpSession.js';
import { BlackboxIdentitySessions } from './httpSession.js';
import type { BlackboxPolicyStore } from './policyStore.js';
import { ProductionTrustComposition } from './productionTrust.js';
import { evaluateRequestPolicy } from './policy.js';
import { BlackboxEvidenceReferences, receiptReferenceContext } from './references.js';
import {
  BlackboxRunResources,
  newBlackboxRootHandle,
  type ResourceLimits,
} from './resources.js';
import type { BlackboxRole } from './roles.js';
import {
  BlackboxRunRegistry,
  newBlackboxRunOwnerId,
  withBlackboxKeyCustodyLock,
  type BlackboxRunRecoveryAuthorization,
} from './runRegistry.js';
import {
  blackboxProviderRequestBytes,
  type BlackboxClaimProjection,
  type BlackboxHostDataAdapter,
  type BlackboxProviderAccounting,
  type BlackboxRuntimeOptions,
  type ComparatorSelection,
} from './runtime.js';

const ROLES: readonly BlackboxRole[] = ['thinker', 'worker', 'verifier'];

type DataBinding = { runId: string; role?: BlackboxRole };

export interface BlackboxProductionCredentials {
  credentialResolver?: BlackboxCredentialResolver;
  credentialHandles?: BlackboxRuntimeOptions['credentialHandles'];
  /** Revoke this run's handles/key access. Required and idempotent. */
  close?: () => void | Promise<void>;
}
export type BlackboxCredentialCleanupRegistrar = (close: () => void | Promise<void>) => void;

/** Explicit operator composition. No field is accepted from model input. */
export interface BlackboxProductionProvisioningOptions {
  policyStore: BlackboxPolicyStore;
  /** Mandatory operator-provisioned anchor and synchronous durable tip custody. */
  productionTrust: ProductionTrustComposition;
  /** Exactly three operator-approved references; no enabled-profile defaulting. */
  roleProfiles: Readonly<Record<BlackboxRole, string>>;
  resolveProfile: BlackboxRuntimeOptions['resolveProfile'];
  accounting: BlackboxProviderAccounting;
  /** Seal and bind credentials for this authenticated run; return opaque handles only. */
  provisionCredentials(input: BlackboxProvisionRunInput, registerCleanup: BlackboxCredentialCleanupRegistrar): Promise<BlackboxProductionCredentials>;
  /** Explicit operator impact decision; absent always means false. */
  operatorImpactAttestation?: BlackboxRuntimeOptions['operatorImpactAttestation'];
  registryPath?: string;
  resourceDirectory?: string;
  fetch?: BlackboxRuntimeOptions['fetch'];
  /** Optional host-measured provider transport bytes; absent telemetry quarantines actuals. */
  providerWireBytes?: BlackboxRuntimeOptions['providerWireBytes'];
  /** Optional override; must exactly match productionTrust.identity.workspaceRoot. */
  workspaceRoot?: string;
  now?: () => number;
}

export class BlackboxProvisioningError extends Error {
  constructor(readonly code: 'blackbox_unavailable' | 'capability_denied' | 'binding_denied', message: string) {
    super(message);
    this.name = 'BlackboxProvisioningError';
  }
}

function unavailable(message: string): BlackboxProvisioningError {
  return new BlackboxProvisioningError('blackbox_unavailable', message);
}

function assertOptions(options: BlackboxProductionProvisioningOptions): void {
  if (!options || !options.policyStore || typeof options.policyStore.authorize !== 'function' ||
      !options.roleProfiles || ROLES.some((role) => typeof options.roleProfiles[role] !== 'string' || !options.roleProfiles[role]) ||
      typeof options.resolveProfile !== 'function' || !options.accounting ||
      typeof options.accounting.estimate !== 'function' || typeof options.accounting.actual !== 'function' ||
      typeof options.provisionCredentials !== 'function' ||
      !(options.productionTrust instanceof ProductionTrustComposition) ||
      (options.workspaceRoot !== undefined &&
        (typeof options.workspaceRoot !== 'string' || !options.workspaceRoot ||
          resolve(options.workspaceRoot) !== resolve(options.productionTrust.identity.workspaceRoot)))) {
    throw unavailable('incomplete operator blackbox provisioning configuration');
  }
  try {
    options.productionTrust.assertPolicyStore(options.policyStore);
    options.productionTrust.assertDurablyCurrent();
  } catch {
    throw unavailable('production policy store is not bound to the required durable trust composition');
  }
}

function specLimits(spec: EngagementSpec): ResourceLimits {
  const inputTokens = Math.ceil(spec.maxTokens / 2);
  const outputTokens = Math.floor(spec.maxTokens / 2);
  if (inputTokens < 1 || outputTokens < 1) throw unavailable('production maxTokens must allow distinct input and output ceilings');
  // Production never invents spending authority for a policy that omitted it.
  if (spec.maxCostUSD === undefined) throw unavailable('production provisioning requires authenticated maxCostUSD');
  const costMicros = Math.ceil(spec.maxCostUSD * 1_000_000);
  if (!Number.isSafeInteger(costMicros) || costMicros < 1) throw unavailable('invalid authenticated cost ceiling');
  return {
    inputTokens: BigInt(inputTokens),
    outputTokens: BigInt(outputTokens),
    costMicros: BigInt(costMicros),
    requests: BigInt(spec.maxRequests),
    bytes: BigInt(spec.maxBytes),
  };
}

function sameLimits(left: ResourceLimits, right: ResourceLimits): boolean {
  return (['inputTokens', 'outputTokens', 'costMicros', 'requests', 'bytes'] as const)
    .every((key) => left[key] === right[key]);
}

/** Routes host data calls by authenticated run binding, including concurrent runs. */
class ProductionDataRouter implements BlackboxHostDataAdapter {
  private readonly adapters = new Map<string, BlackboxHostDataAdapter>();

  register(runId: string, adapter: BlackboxHostDataAdapter): void {
    if (this.adapters.has(runId)) throw unavailable('duplicate active production data adapter');
    this.adapters.set(runId, adapter);
  }

  unregister(runId: string, adapter: BlackboxHostDataAdapter): void {
    if (this.adapters.get(runId) === adapter) this.adapters.delete(runId);
  }

  async submitClaim(input: BlackboxClaimAdapterInput, binding: { runId: string; role: BlackboxRole }) {
    if (input.capability.runId !== binding.runId) throw new Error('claim run binding mismatch');
    return this.get(binding).submitClaim(input, binding);
  }

  async projectReceipts(receiptIds: readonly string[], binding: { runId: string; role: BlackboxRole }) {
    return this.get(binding).projectReceipts(receiptIds, binding);
  }

  async projectClaims(claimIds: readonly string[], binding: { runId: string; role: BlackboxRole }) {
    return this.get(binding).projectClaims(claimIds, binding);
  }

  async preflightComparator(comparatorId: string, binding: { runId: string }) {
    return this.get(binding).preflightComparator(comparatorId, binding);
  }

  async resolveComparator(comparatorId: string, binding: { runId: string }, selection?: ComparatorSelection) {
    return this.get(binding).resolveComparator(comparatorId, binding, selection);
  }

  private get(binding: DataBinding): BlackboxHostDataAdapter {
    const adapter = this.adapters.get(binding.runId);
    if (!adapter) throw new Error('authenticated run data adapter is not active');
    return adapter;
  }
}

/** Real signed-store data/accounting boundary used by production provisioning. */
class SignedStoreDataAdapter implements BlackboxHostDataAdapter {
  private readonly claimReferences = new Map<string, string[]>();

  constructor(private readonly options: {
    policyStore: BlackboxPolicyStore;
    capability: RunCapability;
    spec: EngagementSpec;
    evidence: BlackboxEvidenceStore;
    claims: BlackboxClaimStore;
    references: BlackboxEvidenceReferences;
    now: () => number;
  }) {}

  async submitClaim(input: BlackboxClaimAdapterInput, binding: { runId: string; role: BlackboxRole }) {
    this.assertBinding(binding, input.capability, input.role);
    if ('findingId' in input || 'receiptIds' in input) throw new Error('production claims accept opaque evidenceRefs only');
    if (new Set(input.evidenceRefs).size !== input.evidenceRefs.length) throw new Error('claim evidence references must be distinct');
    if (input.role === 'worker' && input.kind === 'finding_claim' && input.parentClaimId === undefined) {
      const claim = this.options.claims.submit({
        capability: this.options.capability, role: 'worker', kind: 'finding_claim',
        title: input.title, description: input.description, evidenceRefs: input.evidenceRefs,
      });
      this.claimReferences.set(claim.claimId, [...input.evidenceRefs]);
      return { claimId: claim.claimId, findingId: claim.findingId };
    }
    if (input.role === 'verifier' && input.kind === 'verifier_opinion' && input.parentClaimId) {
      const claim = this.options.claims.recordOpinion({
        capability: this.options.capability, role: 'verifier', kind: 'verifier_opinion',
        title: input.title, description: input.description, evidenceRefs: input.evidenceRefs,
        parentClaimId: input.parentClaimId,
      });
      this.claimReferences.set(claim.claimId, [...input.evidenceRefs]);
      return { claimId: claim.claimId, findingId: claim.findingId };
    }
    throw new Error('claim role/kind/parent binding mismatch');
  }

  async projectReceipts(references: readonly string[], binding: { runId: string; role: BlackboxRole }) {
    this.assertBinding(binding);
    const snapshot = this.options.evidence.verifySnapshot(this.options.now());
    return references.map((reference) => {
      const resolved = this.options.references.resolveHost(reference, this.options.capability, binding.role);
      const receipt = snapshot.receipts.find((item) => item.receiptId === resolved.receiptId);
      if (!receipt || resolved.contextCanonical !== canonicalJson(receiptReferenceContext(binding.role, receipt))) {
        throw new Error('evidence reference is outside authenticated role custody');
      }
      if (receipt.kind === 'denial' || receipt.status === 0) {
        return projectBlackboxDenial({
          receipt, finalUrl: receipt.url, finalMethod: receipt.method,
          denial: { code: receipt.denialCode ?? 'denied', reason: 'Denied by host policy.' },
          survivingSideEffects: ['unknown_remote_effects'],
        });
      }
      const url = new URL(receipt.url);
      return {
        schema: 'blackbox.provider-response.v1' as const,
        requestMethod: receipt.method,
        origin: url.origin,
        pathSha256: sha256(url.pathname),
        querySha256: sha256(url.search),
        status: receipt.status,
        bodyBytes: receipt.bodyBytes,
        bodySha256: receipt.bodySha256,
        truncated: receipt.truncated,
        headerNames: Object.keys(receipt.headers).map((name) => name.toLowerCase())
          .filter((name) => name === 'accept' || name === 'content-type').sort(),
        survivingSideEffects: ['response_received', 'unknown_remote_effects'] as Array<'response_received' | 'unknown_remote_effects'>,
      };
    });
  }

  async projectClaims(claimIds: readonly string[], binding: { runId: string; role: BlackboxRole }) {
    this.assertBinding(binding);
    const claims = this.options.claims.readClaims();
    return claimIds.map((claimId): BlackboxClaimProjection => {
      const claim = claims.find((item) => item.claimId === claimId);
      if (!claim) throw new Error('unknown signed claim projection');
      return {
        claimId: claim.claimId, findingId: claim.findingId, kind: claim.kind,
        title: claim.title, description: claim.description, receiptIds: [],
        evidenceRefs: this.claimReferences.get(claimId) ?? [],
        ...(claim.parentClaimId ? { parentClaimId: claim.parentClaimId } : {}),
      };
    });
  }

  async preflightComparator(comparatorId: string, binding: { runId: string }): Promise<void> {
    const spec = this.assertBinding(binding);
    const comparator = spec.comparators.find((item) => item.id === comparatorId);
    if (!comparator) throw new Error('comparator is outside authenticated policy');
    this.preflightTemplate(comparator.baselineTemplateId, comparator.baselineIdentityHandle, spec);
    this.preflightTemplate(comparator.testTemplateId, comparator.testIdentityHandle, spec);
  }

  async resolveComparator(comparatorId: string, binding: { runId: string }, selection?: ComparatorSelection) {
    this.assertBinding(binding);
    if (!selection || selection.comparatorId !== comparatorId) throw new Error('production comparator requires exact host selection');
    const snapshot = this.options.evidence.verifySnapshot(this.options.now());
    if (canonicalJson(snapshot.head) !== canonicalJson(selection.evidenceHead) ||
        sha256(canonicalJson(snapshot.head)) !== selection.evidenceHeadDigest) {
      throw new Error('comparator evidence head changed');
    }
    const baselineRef = this.options.references.resolveHost(selection.baselineEvidenceRef, this.options.capability, 'worker');
    const testRef = this.options.references.resolveHost(selection.testEvidenceRef, this.options.capability, 'verifier');
    if (baselineRef.receiptId !== selection.baselineReceiptId || testRef.receiptId !== selection.testReceiptId) {
      throw new Error('comparator reference/receipt binding mismatch');
    }
    const baseline = snapshot.receipts.find((receipt) => receipt.receiptId === selection.baselineReceiptId);
    const test = snapshot.receipts.find((receipt) => receipt.receiptId === selection.testReceiptId);
    if (!baseline || !test || baseline.receiptId === test.receiptId ||
        baselineRef.contextCanonical !== canonicalJson(receiptReferenceContext('worker', baseline)) ||
        testRef.contextCanonical !== canonicalJson(receiptReferenceContext('verifier', test))) {
      throw new Error('comparator selection is outside authenticated role provenance');
    }
    return { baselineReceiptId: baseline.receiptId, testReceiptId: test.receiptId, operatorImpactConfirmed: false };
  }

  private preflightTemplate(templateId: string, identityHandle: string, spec: EngagementSpec): void {
    const template = spec.requestTemplates.find((item) => item.id === templateId);
    const identity = spec.identities.find((item) => item.handle === identityHandle);
    if (!template || !identity || !identity.requestTemplateIds.includes(templateId) ||
        !identity.origins.includes(new URL(template.url).origin)) {
      throw new Error('comparator template/identity is not approved');
    }
    const decision = evaluateRequestPolicy(spec, {
      method: template.method,
      url: template.url,
      headers: template.headers,
      body: template.body,
      replayable: template.replayable,
      byteCount: Buffer.byteLength(template.body ?? '', 'utf8'),
    });
    if (!decision.allowed) throw new Error(`comparator template denied: ${decision.code}`);
  }

  private receipts(receiptIds: readonly string[]) {
    if (receiptIds.length === 0 || new Set(receiptIds).size !== receiptIds.length) {
      throw new Error('signed claims/projections require distinct receipt IDs');
    }
    const snapshot = this.options.evidence.verifySnapshot(this.options.now());
    return receiptIds.map((receiptId) => {
      const receipt = snapshot.receipts.find((item) => item.receiptId === receiptId);
      if (!receipt) throw new Error('receipt is outside the authenticated run snapshot');
      return receipt;
    });
  }

  private assertBinding(binding: DataBinding, capability?: RunCapability, role?: BlackboxRole): EngagementSpec {
    if (binding.runId !== this.options.capability.runId ||
        (capability && canonicalJson(capability) !== canonicalJson(this.options.capability)) ||
        (role && role !== binding.role)) {
      throw new Error('signed data adapter run/role binding mismatch');
    }
    return this.options.policyStore.authorize(this.options.capability, this.options.now());
  }
}

/** Complete production per-run factory; suitable for makeBlackboxHostHandler. */
export class BlackboxProductionProvisioner {
  private readonly dataRouter = new ProductionDataRouter();

  constructor(private readonly options: BlackboxProductionProvisioningOptions) {}

  readonly data: BlackboxHostDataAdapter = this.dataRouter;

  async provisionRun(input: BlackboxProvisionRunInput): Promise<BlackboxProvisionedRun> {
    assertOptions(this.options);
    const spec = this.options.policyStore.authorize(input.capability, input.now);
    this.assertComparatorSelection(spec, input.comparatorIds);
    const registry = new BlackboxRunRegistry(this.options.registryPath ?? resolve(spec.operatorRoot, '.shadow', 'blackbox', 'run-registry.sqlite'));
    const claim = registry.claim(input.capability, input.now, this.options.registryPath ? resolve(this.options.registryPath, '..') : undefined);
    if (claim.record.state === 'completed') {
      registry.close();
      throw new BlackboxProvisioningError('capability_denied', 'completed capabilities are single-use');
    }
    return this.provisionWithRegistry(input, registry);
  }

  /** Production request-aware lifecycle: durable replay or fresh provisioning. */
  async provisionRunOutcome(input: BlackboxProvisionRunInput): Promise<BlackboxProvisionRunOutcome> {
    assertOptions(this.options);
    const spec = this.options.policyStore.authorize(input.capability, input.now);
    const request = this.requestFor(input, spec);
    const registry = new BlackboxRunRegistry(this.options.registryPath ?? resolve(spec.operatorRoot, '.shadow', 'blackbox', 'run-registry.sqlite'));
    const claim = registry.claimRequest(
      input.capability,
      request,
      input.now,
      this.options.registryPath ? resolve(this.options.registryPath, '..') : undefined,
    );
    if (claim.decision === 'replay') {
      if (!claim.result) {
        registry.close();
        throw new BlackboxProvisioningError('capability_denied', 'completed replay is missing its durable result');
      }
      const result = claim.result;
      registry.close();
      return { kind: 'replay', result };
    }
    if (claim.decision === 'operator_recovery') {
      registry.close();
      throw new BlackboxProvisioningError(
        'capability_denied',
        'noncompleted run requires explicit operator recovery; automatic reprovisioning is unsafe',
      );
    }
    const run = await this.provisionWithRegistry(input, registry, request);
    return { kind: 'provisioned', run };
  }

  /**
   * Explicit pre-root provisioning recovery only. A durable root or operation
   * history is single-use: remote effects cannot be reconstructed from SQLite,
   * so resume must never mutate that run into an apparently retryable phase.
   */
  async resumeRunOutcome(
    input: BlackboxProvisionRunInput,
    authorization: BlackboxRunRecoveryAuthorization,
  ): Promise<BlackboxProvisionRunOutcome> {
    assertOptions(this.options);
    const spec = this.options.policyStore.authorize(input.capability, input.now);
    const request = this.requestFor(input, spec);
    const registry = new BlackboxRunRegistry(this.options.registryPath ?? resolve(spec.operatorRoot, '.shadow', 'blackbox', 'run-registry.sqlite'));
    const lockDirectory = this.options.registryPath ? resolve(this.options.registryPath, '..') : undefined;
    const inspection = registry.claimRequest(input.capability, request, input.now, lockDirectory);
    if (inspection.decision === 'replay') {
      if (!inspection.result) {
        registry.close();
        throw new BlackboxProvisioningError('capability_denied', 'completed replay is missing its durable result');
      }
      const result = inspection.result;
      registry.close();
      return { kind: 'replay', result };
    }
    if (inspection.decision !== 'operator_recovery') {
      registry.close();
      throw new BlackboxProvisioningError('capability_denied', 'run phase does not accept the supplied recovery authorization');
    }
    if (inspection.record.rootId || inspection.record.state !== 'provisioning') {
      registry.close();
      throw new BlackboxProvisioningError(
        'capability_denied',
        'post-operation runs are single-use; preserve signed evidence and issue a fresh capability/run instead of resuming',
      );
    }
    const claim = registry.resumeRequest(input.capability, request, authorization, input.now, lockDirectory);
    if (claim.decision !== 'resume') {
      registry.close();
      throw new BlackboxProvisioningError('capability_denied', 'run phase does not accept the supplied recovery authorization');
    }
    const run = await this.provisionWithRegistry(input, registry, request);
    return { kind: 'provisioned', run };
  }

  private assertComparatorSelection(spec: EngagementSpec, comparatorIds: readonly string[]): void {
    if (!Array.isArray(comparatorIds) || comparatorIds.length > 100 ||
        comparatorIds.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 200) ||
        new Set(comparatorIds).size !== comparatorIds.length ||
        (comparatorIds.length === 0 ? spec.comparators.length !== 0 :
          comparatorIds.some((id) => !spec.comparators.some((comparator) => comparator.id === id)))) {
      throw new BlackboxProvisioningError('capability_denied', 'invalid comparator selection for authenticated policy');
    }
  }

  private requestFor(input: BlackboxProvisionRunInput, spec: EngagementSpec): BlackboxRunRequest {
    const task = input.request?.task ?? input.task;
    if (typeof task !== 'string' || task.trim().length === 0) {
      throw unavailable('production request-aware provisioning requires a nonempty task');
    }
    if (input.request && input.task !== undefined && input.request.task !== input.task) {
      throw new BlackboxProvisioningError('capability_denied', 'request task binding mismatch');
    }
    this.assertComparatorSelection(spec, input.comparatorIds);
    if (input.request && canonicalJson(input.request.comparatorIds) !== canonicalJson(input.comparatorIds)) {
      throw new BlackboxProvisioningError('capability_denied', 'request comparator binding mismatch');
    }
    // Use one canonical request for both the durable fingerprint and execution.
    return { task, comparatorIds: [...input.comparatorIds] };
  }

  private assertFinalTrustPublished(
    input: BlackboxProvisionRunInput,
    evidence: BlackboxEvidenceStore | undefined,
    claims: BlackboxClaimStore | undefined,
  ): void {
    if (!evidence || !claims) throw new Error('production completion requires initialized evidence and claim stores');
    const spec = input.spec;
    const now = this.options.now?.() ?? input.now;
    const evidenceHead = evidence.verifySnapshot(now).head;
    // Verify the complete claim chain before authenticating its exact head.
    claims.readClaims();
    const claimHeadPath = resolveBlackboxClaimHeadPath(spec, input.capability.runId, true)!;
    const claimHead = signedClaimHeadSchema.parse(JSON.parse(readFileSync(claimHeadPath, 'utf8')));
    const anchor = this.options.productionTrust.trustAnchor;
    const binding = {
      runId: input.capability.runId,
      engagementId: spec.engagementId,
      policyGeneration: spec.policyGeneration,
      policyDigest: spec.policyDigest,
    };
    const evidenceAnchor = anchor.verifyStreamHead({
      kind: 'evidence', ...binding, headHash: evidenceHead.headHash,
      headSequence: evidenceHead.sequence, head: evidenceHead,
    });
    const claimAnchor = anchor.verifyStreamHead({
      kind: 'claim', ...binding, headHash: claimHead.headHash,
      headSequence: claimHead.sequence, head: claimHead,
    });
    if (canonicalJson(evidenceAnchor.head) !== canonicalJson(evidenceHead) ||
        canonicalJson(claimAnchor.head) !== canonicalJson(claimHead)) {
      throw new Error('final production heads differ from their authenticated anchor records');
    }
    // The per-stream checks above prove this run was published; this additionally
    // proves the external durable pin still matches the complete authenticated chain.
    this.options.productionTrust.assertDurablyCurrent();
  }

  private async provisionWithRegistry(
    input: BlackboxProvisionRunInput,
    registry: BlackboxRunRegistry,
    request?: BlackboxRunRequest,
  ): Promise<BlackboxProvisionedRun> {
    const now = this.options.now ?? Date.now;
    let resources: BlackboxRunResources | undefined;
    let root: BlackboxProvisionedRun['root'] | undefined;
    let references: BlackboxEvidenceReferences | undefined;
    let evidence: BlackboxEvidenceStore | undefined;
    let claims: BlackboxClaimStore | undefined;
    let adapter: SignedStoreDataAdapter | undefined;
    let returnedRun = false;
    let registryClosed = false;
    let completed = false;
    let completionResult: BlackboxResult | undefined;
    let failed = false;
    const actions = new Map<string, { run: () => void | Promise<void>; done: boolean }>();
    const credentialCloses = new Set<() => void | Promise<void>>();
    const registerCleanup = (close: () => void | Promise<void>): void => {
      if (credentialCloses.has(close)) return;
      credentialCloses.add(close);
      actions.set(`credentials:${actions.size}`, { run: close, done: false });
    };
    const runAction = async (name: string): Promise<void> => {
      const action = actions.get(name);
      if (!action || action.done) return;
      try { await action.run(); action.done = true; } catch (error) { failed = true; throw error; }
    };
    const cleanup = async (markFailed: boolean): Promise<void> => {
      if (registryClosed) return;
      if (markFailed) failed = true;
      let first: unknown;
      const attempt = async (name: string): Promise<boolean> => {
        try { await runAction(name); return true; } catch (error) { first ??= error; return false; }
      };
      for (const name of [...actions.keys()]) {
        if (name.startsWith('credentials:') || name === 'adapter' || name === 'references') await attempt(name);
      }
      if (!actions.has('adapter') && adapter) actions.set('adapter', { run: () => this.dataRouter.unregister(input.capability.runId, adapter!), done: false });
      if (!actions.has('references') && references) actions.set('references', { run: () => references!.clear(), done: false });
      await attempt('adapter');
      await attempt('references');

      let snapshot: ReturnType<BlackboxRunResources['snapshot']> | undefined;
      if (resources && root) {
        try { snapshot = resources.snapshot(root); } catch (error) { first ??= error; failed = true; }
      }
      const cancelRequired = returnedRun || (snapshot?.operations.length ?? 0) > 0;
      let cancelDone = !cancelRequired;
      if (cancelRequired && resources && root) {
        if (!actions.has('cancel-root')) actions.set('cancel-root', {
          run: () => {
            const receipt = resources!.cancelRoot(root!, {
              reason: 'blackbox production run closed; late operations require explicit recovery',
              evidenceHash: sha256(canonicalJson({ runId: input.capability.runId, nonce: input.capability.nonce, outcome: 'closed' })),
            });
            void receipt;
          }, done: false,
        });
        cancelDone = await attempt('cancel-root');
      }
      if (completed && !failed && !markFailed) {
        try {
          this.assertFinalTrustPublished(input, evidence, claims);
        } catch (error) {
          first ??= error;
          failed = true;
          completed = false;
          cancelDone = false;
        }
      }
      if (cancelDone && resources && root) {
        const current = resources.snapshot(root);
        if (current.operations.some((operation) => ['issued', 'reserved', 'abort_requested', 'interrupted'].includes(operation.state))) {
          first ??= new Error('active operations require final settlement before resource close');
          failed = true;
          cancelDone = false;
        }
        // Unknown/truncated transport telemetry and over-ceiling actuals are
        // durable quarantine states, never successful completion. Keep the
        // registry noncompleted so replay cannot turn a lower bound into fact.
        if (completed && (current.quarantineReason !== null || !current.withinCeilings || current.ceilingExceeded)) {
          first ??= new Error('resource quarantine prevents durable blackbox completion');
          failed = true;
          completed = false;
          cancelDone = false;
        }
      }
      if (cancelDone && resources && !actions.has('resources')) {
        actions.set('resources', { run: () => resources!.close(), done: false });
      }
      if (cancelDone) await attempt('resources');

      if (completed && !failed && !markFailed && !first) {
        try {
          // No await is permitted between this final authorization and the
          // registry CAS below. A kill switch landing during runtime or
          // resource cleanup must make the run noncompleted, never replayable.
          const finalSpec = this.options.policyStore.authorize(input.capability, now());
          if (canonicalJson(finalSpec) !== canonicalJson(input.spec)) {
            throw new Error('authenticated policy changed before durable blackbox completion');
          }
        } catch (error) {
          first ??= error;
          failed = true;
          completed = false;
        }
      }

      if (first) {
        // Keep the registry lease and any unclosed resource handle available for
        // retry. A latched failure can never later become durable completion.
        if (request) {
          try {
            registry.failRequest(
              input.capability,
              request,
              returnedRun ? 'uncertain' : 'failed',
              sha256(canonicalJson({ runId: input.capability.runId, nonce: input.capability.nonce, outcome: returnedRun ? 'uncertain' : 'failed' })),
              now(),
            );
          } catch { /* preserve cleanup error */ }
        } else {
          try { registry.fail(input.capability, now()); } catch { /* preserve cleanup error */ }
        }
        throw first;
      }
      if (registry) {
        try {
          if (completed && !failed && !markFailed) {
            if (request) {
              if (!completionResult) throw new Error('request-bound completion requires the validated BlackboxResult');
              registry.completeRequest(input.capability, request, completionResult, now());
            } else {
              registry.complete(input.capability, now());
            }
          } else if (request) {
            registry.failRequest(
              input.capability,
              request,
              returnedRun ? 'uncertain' : 'failed',
              sha256(canonicalJson({ runId: input.capability.runId, nonce: input.capability.nonce, outcome: returnedRun ? 'uncertain' : 'failed' })),
              now(),
            );
          } else {
            registry.fail(input.capability, now());
          }
          registry.close();
          registryClosed = true;
        } catch (error) { failed = true; throw error; }
      }
    };

    try {
      assertOptions(this.options);
      if (!input.ctx.rootBudget) throw unavailable('production provisioning requires the original host rootBudget');
      const spec = this.options.policyStore.authorize(input.capability, input.now);
      if (canonicalJson(spec) !== canonicalJson(input.spec)) throw unavailable('authenticated policy changed during provisioning');
      if (resolve(this.options.productionTrust.identity.operatorRoot) !== resolve(spec.operatorRoot) ||
          resolve(this.options.productionTrust.identity.workspaceRoot) !==
            resolve(this.options.workspaceRoot ?? this.options.productionTrust.identity.workspaceRoot)) {
        throw unavailable('production trust roots do not match the authenticated operator and workspace roots');
      }
      const evidenceHeadPath = resolveBlackboxEvidenceHeadPath(spec, input.capability.runId, true);
      const claimHeadPath = resolveBlackboxClaimHeadPath(spec, input.capability.runId, true)!;
      if (evidenceHeadPath === claimHeadPath) throw unavailable('evidence and claim heads must be distinct');
      const keyDirectory = resolve(spec.operatorRoot, '.shadow', 'blackbox', 'keys');
      for (const name of ['evidence-signing-private.json', 'evidence-signing-public.json', 'claim-signing-private.json', 'claim-signing-public.json']) {
        if (!existsSync(resolve(keyDirectory, name))) throw unavailable(`pre-provisioned signing custody is missing: ${name}`);
      }

      const profiles = new Map<BlackboxRole, Awaited<ReturnType<BlackboxRuntimeOptions['resolveProfile']>>>();
      for (const role of ROLES) {
        const reference = this.options.roleProfiles[role];
        if (!spec.providerProfiles.includes(reference)) throw unavailable('exact role profile is outside authenticated provider pool');
        const profile = await this.options.resolveProfile(reference, role);
        if (profile.profile !== reference) throw unavailable('profile resolver returned a different role profile');
        profiles.set(role, profile);
      }
      const resolveProfile: BlackboxRuntimeOptions['resolveProfile'] = async (reference, role) => {
        const profile = profiles.get(role);
        if (!profile || reference !== this.options.roleProfiles[role] || profile.profile !== reference) throw new Error('production role profile resolution is not exactly bound');
        return profile;
      };

      const credentials = await this.options.provisionCredentials(input, registerCleanup);
      if (!credentials || typeof credentials.close !== 'function') throw unavailable('credential provisioning requires an idempotent close handle');
      registerCleanup(credentials.close);
      const handleCount = Object.values(credentials.credentialHandles ?? {}).reduce((count, handles) => count + Object.keys(handles).length, 0);
      if (handleCount > 0 && !credentials.credentialResolver) throw unavailable('credential handles require an exact resolver');
      const sessions = new BlackboxIdentitySessions(input.capability, {
        ...(credentials.credentialResolver ? { credentialResolver: credentials.credentialResolver } : {}),
        ...(credentials.credentialHandles ? { credentialHandles: credentials.credentialHandles } : {}),
      });
      try { sessions.provision(spec, credentials.credentialHandles ?? {}); } finally { sessions.close(); }

      const limits = specLimits(spec);
      // Recovery must reuse the durable owner as well as the root bearer;
      // generate an owner only for a genuinely new run.
      const ownerId = registry.record.ownerId ?? newBlackboxRunOwnerId();
      let rootHandle = registry.recoveryRoot();
      if (request) {
        // Journal the bearer handle before opening the resource DB. A crash can
        // then recover the exact root instead of silently minting a second one.
        rootHandle ??= newBlackboxRootHandle(input.capability.runId);
        registry.stageRecoveryRoot(input.capability, request, rootHandle, ownerId, input.now);
      }
      resources = new BlackboxRunResources(resolve(this.options.resourceDirectory ?? resolve(spec.operatorRoot, '.shadow', 'blackbox', 'resources'), `${input.capability.runId}.sqlite`), {
        ownerId,
        strictFinalUsageConfidence: true,
        ...(this.options.now ? { now: this.options.now } : {}),
      });
      root = resources.createRoot({
        runId: input.capability.runId,
        maxDepth: 0,
        allowDelegation: false,
        limits,
        ...(rootHandle ? { handle: rootHandle } : {}),
      });
      const snapshot = resources.snapshot(root);
      if (snapshot.runId !== input.capability.runId || snapshot.status !== 'active' || snapshot.quarantineReason !== null ||
          !sameLimits(snapshot.limits, limits) || snapshot.operations.some((operation) => operation.depth !== 0 || operation.kind === 'delegation' || operation.kind === 'process')) {
        throw new BlackboxProvisioningError('binding_denied', 'recovered resource root is not fresh, active, and non-delegating');
      }
      if (snapshot.operations.length !== 0) throw new BlackboxProvisioningError('binding_denied', 'crash recovery after operations requires explicit operator recovery; automatic resume is unsafe');
      if (request) registry.completeProvisioningRequest(input.capability, request, root, ownerId, input.now);
      else registry.completeProvisioning(input.capability, root, ownerId, input.now);

      const evidenceStore = this.options.productionTrust.createEvidenceStore({
        operatorRoot: spec.operatorRoot, runId: input.capability.runId, engagementId: spec.engagementId,
        policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest, trustedHeadPath: evidenceHeadPath,
        ...(this.options.now ? { now: this.options.now } : {}),
      });
      evidence = evidenceStore;
      references = new BlackboxEvidenceReferences(input.capability);
      withBlackboxKeyCustodyLock(spec.operatorRoot, () => {
        evidenceStore.initialize();
        claims = this.options.productionTrust.createClaimStore({
          operatorRoot: spec.operatorRoot, capability: input.capability, policyStore: this.options.policyStore,
          evidence: evidenceStore, references: references!, trustedClaimHeadPath: claimHeadPath,
          ...(this.options.now ? { now: this.options.now } : {}),
        });
        claims.initialize();
        adapter = new SignedStoreDataAdapter({ policyStore: this.options.policyStore, capability: input.capability, spec, evidence: evidenceStore, claims, references: references!, now });
      });
      this.dataRouter.register(input.capability.runId, adapter!);
      returnedRun = true;
      return {
        evidence: evidenceStore, resources, root, rootBudget: input.ctx.rootBudget, resolveProfile, evidenceReferences: references,
        ...({ captureProviderTransportTelemetry: true } as const),
        ...(credentials.credentialResolver ? { credentialResolver: credentials.credentialResolver } : {}),
        ...(credentials.credentialHandles ? { credentialHandles: credentials.credentialHandles } : {}),
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
        ...(this.options.providerWireBytes ? { providerWireBytes: this.options.providerWireBytes } : {}),
        ...(this.options.operatorImpactAttestation ? { operatorImpactAttestation: this.options.operatorImpactAttestation } : {}),
        workspaceRoot: this.options.workspaceRoot ?? this.options.productionTrust.identity.workspaceRoot,
        complete: (result?: BlackboxResult) => {
          if (failed) throw new Error('cannot complete a failed production run');
          if (request && !result) throw new Error('request-bound completion requires the validated BlackboxResult');
          completionResult = result;
          completed = true;
        },
        close: () => cleanup(!completed),
      };
    } catch (error) {
      try { await cleanup(true); } catch { /* preserve the provisioning failure; cleanup remains retryable through registered handles */ }
      if (error instanceof BlackboxProvisioningError) throw error;
      if (error instanceof Error && /replay binding mismatch|already active|database is locked/i.test(error.message)) {
        throw new BlackboxProvisioningError('capability_denied', 'blackbox run claim is already active or bound to another capability');
      }
      const wrapped = unavailable('production blackbox provisioning failed closed');
      // Keep diagnostics on the host-side error object without reflecting
      // adapter text into public ToolResult summaries.
      (wrapped as Error & { cause?: unknown }).cause = error;
      throw wrapped;
    }
  }
}

/** Explicit operator-only handler composition used by main's narrow adapter. */
export function makeBlackboxProductionHostHandler(
  options: BlackboxProductionProvisioningOptions,
): BlackboxHostHandler {
  const provisioner = new BlackboxProductionProvisioner(options);
  const deps: BlackboxHostFactoryDeps = {
    policyStore: options?.policyStore,
    roleProfiles: options?.roleProfiles,
    resolveProfile: options?.resolveProfile,
    data: provisioner.data,
    accounting: options?.accounting,
    requireRunPathTemplates: true,
    ...(options?.operatorImpactAttestation ? { operatorImpactAttestation: options.operatorImpactAttestation } : {}),
    ...(options?.providerWireBytes ? { providerWireBytes: options.providerWireBytes } : {}),
    ...(options?.now ? { now: options.now } : {}),
    provisionRun: (input) => provisioner.provisionRun(input),
    provisionRunOutcome: (input) => provisioner.provisionRunOutcome(input),
  };
  return makeBlackboxHostHandler(deps);
}

function priceFor(profileModel: string, requestModel: string, prices: Readonly<Record<string, ModelPrice>>): ModelPrice | undefined {
  return prices[requestModel] ?? prices[profileModel];
}

function costMicros(inputTokens: number, outputTokens: number, price: ModelPrice | undefined): { costMicros: bigint; known: boolean } {
  if (!price) return { costMicros: 0n, known: false };
  const usd = (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
  if (!Number.isFinite(usd) || usd < 0) throw new Error('invalid provider price accounting');
  return { costMicros: BigInt(Math.ceil(usd * 1_000_000)), known: true };
}

function tokenCount(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('invalid provider token accounting');
  return result;
}

function byteCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid provider ${label} accounting`);
  return value;
}

function cacheCostMicros(
  tokens: number,
  inputRate: number | undefined,
  multiplier: number | undefined,
  fallbackMultiplier: number,
): { costMicros: bigint; known: boolean } {
  if (inputRate === undefined) return { costMicros: 0n, known: false };
  const rate = multiplier ?? fallbackMultiplier;
  const value = tokens * inputRate * rate;
  if (!Number.isFinite(value) || value < 0) throw new Error('invalid provider cache price accounting');
  return { costMicros: BigInt(Math.ceil(value)), known: true };
}

/** Real provider accounting from host-owned profile telemetry and price table. */
export function makeBlackboxPriceTableAccounting(
  prices: Readonly<Record<string, ModelPrice>>,
): BlackboxProviderAccounting {
  const estimatedInput = (profile: ResolvedModelProfile, request: CompletionRequest): number =>
    tokenCount(profile.client.estimateTokens(request.messages, request.model), 0);
  return {
    estimate({ profile, request }) {
      const inputTokens = estimatedInput(profile, request);
      const outputTokens = tokenCount(request.maxOutputTokens, 0);
      const cost = costMicros(inputTokens, outputTokens, priceFor(profile.model, request.model, prices));
      return {
        inputTokens: BigInt(inputTokens), outputTokens: BigInt(outputTokens), costMicros: cost.costMicros,
        requests: 1n, bytes: BigInt(blackboxProviderRequestBytes(request)), costConfidence: cost.known ? 'known' : 'unknown',
      };
    },
    actual({ profile, request, observed, dispatched, requestBytes, responseBytes, wireBytes, wireBytesConfidence }) {
      const measuredRequestBytes = byteCount(requestBytes, 'request byte');
      const measuredResponseBytes = byteCount(responseBytes, 'response byte');
      const measuredWireBytes = byteCount(wireBytes, 'wire byte');
      const subscription = observed.billing === 'subscription';
      // No usage event is not evidence of zero spend. Use the authenticated
      // request's conservative input/output bounds and let the runtime quarantine
      // the unknown actual cost. Explicit zero usage remains exactly zero.
      const inputTokens = !dispatched ? 0 : observed.usageReported
        ? tokenCount(observed.inputTokens, estimatedInput(profile, request))
        : estimatedInput(profile, request);
      const outputTokens = !dispatched ? 0 : observed.usageReported
        ? tokenCount(observed.outputTokens, request.maxOutputTokens)
        : tokenCount(request.maxOutputTokens, 0);
      const cacheReadTokens = tokenCount(observed.cacheReadTokens, 0);
      const cacheWriteTokens = tokenCount(observed.cacheWriteTokens, 0);
      const price = priceFor(profile.model, request.model, prices);
      const base = subscription ? { costMicros: 0n, known: true } : costMicros(inputTokens, outputTokens, price);
      const cacheRead = subscription
        ? { costMicros: 0n, known: true }
        : cacheCostMicros(cacheReadTokens, price?.input, price?.cacheReadMult, 0.1);
      const cacheWrite = subscription
        ? { costMicros: 0n, known: true }
        : cacheCostMicros(cacheWriteTokens, price?.input, price?.cacheWriteMult, 1.25);
      const applicationBytes = measuredRequestBytes + measuredResponseBytes;
      if (!Number.isSafeInteger(applicationBytes)) throw new Error('invalid provider application byte accounting');
      // A positive wireBytes value is the host transport's measured coverage.
      // Zero is ambiguous unless the caller explicitly supplies confidence:
      // exact measured zero stays zero/known; unavailable telemetry retains
      // application bytes only as an unknown lower bound.
      const measuredZeroKnown = measuredWireBytes === 0 && wireBytesConfidence === 'known';
      const bytes = !dispatched ? 0 : measuredWireBytes > 0 || measuredZeroKnown ? measuredWireBytes : applicationBytes;
      return {
        inputTokens: BigInt(inputTokens),
        outputTokens: BigInt(outputTokens),
        costMicros: base.costMicros,
        cacheReadCostMicros: cacheRead.costMicros,
        cacheWriteCostMicros: cacheWrite.costMicros,
        requests: dispatched ? 1n : 0n,
        bytes: BigInt(bytes),
        costConfidence: base.known && cacheRead.known && cacheWrite.known ? 'known' : 'unknown',
        byteConfidence: !dispatched || measuredWireBytes > 0 || measuredZeroKnown ? 'known' : 'unknown',
      };
    },
  };
}

/** Narrow main() adapter: terminal supplies only its existing host resolver/config facts. */
export function makeTerminalBlackboxProvisioningOptions(input: {
  policyStore: BlackboxPolicyStore;
  productionTrust: ProductionTrustComposition;
  roleProfiles: Readonly<Record<BlackboxRole, string>>;
  resolveProfile: BlackboxRuntimeOptions['resolveProfile'];
  priceTable: Readonly<Record<string, ModelPrice>>;
  provisionCredentials: BlackboxProductionProvisioningOptions['provisionCredentials'];
  providerWireBytes?: BlackboxRuntimeOptions['providerWireBytes'];
  operatorImpactAttestation?: BlackboxRuntimeOptions['operatorImpactAttestation'];
  registryPath?: string;
  resourceDirectory?: string;
  workspaceRoot?: string;
}): BlackboxProductionProvisioningOptions {
  return {
    policyStore: input.policyStore,
    productionTrust: input.productionTrust,
    roleProfiles: input.roleProfiles,
    resolveProfile: input.resolveProfile,
    accounting: makeBlackboxPriceTableAccounting(input.priceTable),
    provisionCredentials: input.provisionCredentials,
    ...(input.providerWireBytes ? { providerWireBytes: input.providerWireBytes } : {}),
    ...(input.operatorImpactAttestation ? { operatorImpactAttestation: input.operatorImpactAttestation } : {}),
    ...(input.registryPath ? { registryPath: input.registryPath } : {}),
    ...(input.resourceDirectory ? { resourceDirectory: input.resourceDirectory } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  };
}

export type { BlackboxProvisionRunInput, BlackboxProvisionedRun };

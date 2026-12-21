import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  runBlackboxConductor,
  type BlackboxConductorInput,
} from '../../agent/blackboxConductor.js';
import {
  blackboxDispatchInputSchema,
  type ConductorDispatcherDeps,
} from '../../agent/conductorDispatcher.js';
import { fail, ok, type ToolContext, type ToolResult } from '../../tools/types.js';
import {
  blackboxResultSchema,
  canonicalJson,
  resolveBlackboxEvidenceHeadPath,
  type BlackboxResult,
  type EngagementSpec,
  type RunCapability,
} from './contract.js';
import {
  BlackboxRuntime,
  type BlackboxHostDataAdapter,
  type BlackboxProviderAccounting,
  type BlackboxRuntimeOptions,
} from './runtime.js';
import type { BlackboxPolicyStore } from './policyStore.js';
import type { BlackboxEvidenceReferences } from './references.js';
import type { ResourceSnapshot, ResourceUsage, RootHandle } from './resources.js';
import type { BlackboxRole } from './roles.js';

/** Host-owned, per-run services. The provisioner must durably claim runId/nonce. */
export interface BlackboxRunRequest {
  readonly task: string;
  readonly comparatorIds: readonly string[];
}

export interface BlackboxProvisionRunInput {
  capability: RunCapability;
  spec: EngagementSpec;
  comparatorIds: readonly string[];
  /** Optional only for legacy direct embedders; dispatcher production always supplies it. */
  task?: string;
  /** The exact object used for durable request fingerprinting and replay. */
  request?: BlackboxRunRequest;
  ctx: ToolContext;
  now: number;
}

export interface BlackboxProvisionedRun {
  evidence: BlackboxRuntimeOptions['evidence'];
  resources: BlackboxRuntimeOptions['resources'];
  root: RootHandle;
  /** The original host root budget; never a newly substituted workflow budget. */
  rootBudget: BlackboxRuntimeOptions['rootBudget'];
  credentialResolver?: BlackboxRuntimeOptions['credentialResolver'];
  credentialHandles?: BlackboxRuntimeOptions['credentialHandles'];
  evidenceReferences?: BlackboxEvidenceReferences;
  resolveProfile?: BlackboxRuntimeOptions['resolveProfile'];
  fetch?: BlackboxRuntimeOptions['fetch'];
  workspaceRoot?: string;
  operatorImpactAttestation?: BlackboxRuntimeOptions['operatorImpactAttestation'];
  providerWireBytes?: BlackboxRuntimeOptions['providerWireBytes'];
  /** Production provisioning explicitly opts into per-attempt transport capture. */
  captureProviderTransportTelemetry?: boolean;
  /** Durably complete only after runtime quiescence and successful cleanup.
   * Optional result preserves the legacy direct-embedder callback signature. */
  complete?: (result?: BlackboxResult) => void | Promise<void>;
  /** Record an uncertain/failed outcome after cleanup; never blindly rerun it. */
  fail?: (error: unknown) => void | Promise<void>;
  /** Idempotent host cleanup. Partial provisioning failures must clean themselves. */
  close?: () => void | Promise<void>;
}

export type BlackboxProvisionRunOutcome =
  | { readonly kind: 'provisioned'; readonly run: BlackboxProvisionedRun }
  | { readonly kind: 'replay'; readonly result: BlackboxResult };

export interface BlackboxHostFactoryDeps {
  policyStore: BlackboxPolicyStore;
  roleProfiles: BlackboxRuntimeOptions['roleProfiles'];
  resolveProfile: BlackboxRuntimeOptions['resolveProfile'];
  data: BlackboxHostDataAdapter;
  accounting: BlackboxProviderAccounting;
  requireRunPathTemplates?: boolean;
  operatorImpactAttestation?: BlackboxRuntimeOptions['operatorImpactAttestation'];
  providerWireBytes?: BlackboxRuntimeOptions['providerWireBytes'];
  now?: () => number;
  /**
   * Atomically claim the capability runId/nonce across restarts, then provision
   * fresh run-bound evidence, keys, identities, resources, and root budget.
   * Evidence keys must already exist; this factory never provisions authority.
   * Resource roots must use maxDepth 0, allowDelegation false, and conservative
   * limits derived from the authenticated spec.
   */
  provisionRun(input: BlackboxProvisionRunInput): Promise<BlackboxProvisionedRun | undefined>;
  /** Production-only request-aware path; legacy embedders need not implement it. */
  provisionRunOutcome?(input: BlackboxProvisionRunInput): Promise<BlackboxProvisionRunOutcome>;
}

export type BlackboxHostHandler = NonNullable<ConductorDispatcherDeps['blackbox']>;

/** Minimal runtime surface used by the internal fake-adapter test seam. */
export interface BlackboxHostRuntime {
  readonly spec: EngagementSpec;
  close(): void | Promise<void>;
}

/** @internal Tests may inject fakes; production uses makeBlackboxHostHandler. */
export interface BlackboxHostAdapters {
  createRuntime(options: BlackboxRuntimeOptions): Promise<BlackboxHostRuntime>;
  runConductor(runtime: BlackboxHostRuntime, input: BlackboxConductorInput): Promise<BlackboxResult>;
}

type PublicErrorCode =
  | 'blackbox_unavailable'
  | 'capability_denied'
  | 'comparator_denied'
  | 'binding_denied'
  | 'dry_run_denied'
  | 'blackbox_cancelled'
  | 'invalid_blackbox_input'
  | 'invalid_blackbox_result'
  | 'blackbox_failed';

const PUBLIC_MESSAGES: Readonly<Record<PublicErrorCode, string>> = {
  blackbox_unavailable: 'blackbox-v1 host dependencies are unavailable; legacy-v1 was not substituted.',
  capability_denied: 'The host-issued blackbox-v1 capability was rejected.',
  comparator_denied: 'The selected comparator matrix is not approved for this run.',
  binding_denied: 'Blackbox-v1 host dependencies are not bound to the authenticated run and policy.',
  dry_run_denied: 'blackbox-v1 execution is denied in dry-run mode.',
  blackbox_cancelled: 'blackbox-v1 was cancelled.',
  invalid_blackbox_input: 'The blackbox-v1 input is invalid.',
  invalid_blackbox_result: 'The host returned an invalid or cross-run blackbox-v1 result.',
  blackbox_failed: 'blackbox-v1 failed closed; legacy-v1 was not substituted.',
};

class HostFailure extends Error {
  constructor(readonly code: PublicErrorCode) {
    super(code);
    this.name = 'HostFailure';
  }
}

const ROLES: readonly BlackboxRole[] = ['thinker', 'worker', 'verifier'];

function publicFailure(code: PublicErrorCode, started: number): ToolResult {
  return fail('conductor', 'read', Math.max(0, Date.now() - started), code, PUBLIC_MESSAGES[code], false);
}

function errorCode(error: unknown): PublicErrorCode {
  if (error instanceof HostFailure) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'blackbox_unavailable' || code === 'capability_denied' || code === 'binding_denied' || code === 'comparator_denied') return code;
  }
  return 'blackbox_failed';
}

function isReplayOutcome(outcome: BlackboxProvisionRunOutcome | BlackboxProvisionedRun | undefined): outcome is { kind: 'replay'; result: BlackboxResult } {
  return !!outcome && 'kind' in outcome && outcome.kind === 'replay';
}

function unwrapProvisioned(outcome: BlackboxProvisionRunOutcome | BlackboxProvisionedRun | undefined): BlackboxProvisionedRun | undefined {
  if (!outcome) return undefined;
  return 'kind' in outcome && outcome.kind === 'provisioned' ? outcome.run : outcome as BlackboxProvisionedRun;
}

function validateReplayResult(raw: BlackboxResult, capability: RunCapability, spec: EngagementSpec): BlackboxResult {
  const parsed = blackboxResultSchema.safeParse(raw);
  if (!parsed.success || !sameJson(raw, parsed.data) || parsed.data.runId !== capability.runId ||
      parsed.data.engagementId !== spec.engagementId || parsed.data.policyGeneration !== spec.policyGeneration ||
      parsed.data.policyDigest !== spec.policyDigest) {
    throw new HostFailure('invalid_blackbox_result');
  }
  return parsed.data;
}

function assertOpen(signal: AbortSignal): void {
  if (signal.aborted) throw new HostFailure('blackbox_cancelled');
}

function sameJson(left: unknown, right: unknown): boolean {
  try {
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return false;
  }
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function assertFactoryDependencies(deps: BlackboxHostFactoryDeps): void {
  const data = deps?.data as Partial<BlackboxHostDataAdapter> | undefined;
  const accounting = deps?.accounting as Partial<BlackboxProviderAccounting> | undefined;
  if (!deps || !deps.policyStore || typeof deps.policyStore.authorize !== 'function' ||
      !deps.roleProfiles || ROLES.some((role) => typeof deps.roleProfiles[role] !== 'string' || !deps.roleProfiles[role]) ||
      typeof deps.resolveProfile !== 'function' || typeof deps.provisionRun !== 'function' ||
      !data || typeof data.submitClaim !== 'function' || typeof data.projectReceipts !== 'function' ||
      typeof data.projectClaims !== 'function' || typeof data.preflightComparator !== 'function' ||
      typeof data.resolveComparator !== 'function' || !accounting ||
      typeof accounting.estimate !== 'function' || typeof accounting.actual !== 'function') {
    throw new HostFailure('blackbox_unavailable');
  }
}

function authenticatedSelection(spec: EngagementSpec, capability: RunCapability, comparatorIds: readonly string[]): string[] {
  if (capability.version !== 'blackbox-v1' || capability.maxDepth !== 0 || spec.version !== 'blackbox-v1' ||
      spec.engagementId !== capability.engagementId || spec.policyGeneration !== capability.policyGeneration ||
      spec.policyDigest !== capability.policyDigest || spec.identities.length === 0 ||
      hasDuplicates(spec.providerProfiles) || hasDuplicates(spec.identities.map((identity) => identity.handle)) ||
      hasDuplicates(spec.requestTemplates.map((template) => template.id)) ||
      hasDuplicates(spec.comparators.map((comparator) => comparator.id))) {
    throw new HostFailure('blackbox_unavailable');
  }
  const selected = [...comparatorIds];
  if (hasDuplicates(selected) ||
      (selected.length === 0 ? spec.comparators.length !== 0 :
        selected.some((id) => !spec.comparators.some((comparator) => comparator.id === id)))) {
    throw new HostFailure('comparator_denied');
  }
  return selected;
}

function assertRolePool(spec: EngagementSpec, roleProfiles: BlackboxRuntimeOptions['roleProfiles']): void {
  for (const role of ROLES) {
    const reference = roleProfiles[role];
    if (!reference || !spec.providerProfiles.includes(reference)) throw new HostFailure('blackbox_unavailable');
  }
}

function zeroUsage(usage: ResourceUsage): boolean {
  return usage.inputTokens === 0n && usage.outputTokens === 0n && usage.costMicros === 0n &&
    usage.requests === 0n && usage.bytes === 0n;
}

function positiveLimits(snapshot: ResourceSnapshot): boolean {
  return snapshot.limits.inputTokens > 0n && snapshot.limits.outputTokens > 0n &&
    snapshot.limits.costMicros > 0n && snapshot.limits.requests > 0n && snapshot.limits.bytes > 0n;
}

function validateProvisionedRun(
  provisioned: BlackboxProvisionedRun | undefined,
  capability: RunCapability,
  spec: EngagementSpec,
  ctx: ToolContext,
  now: number,
  depsRequireTemplates: boolean,
): BlackboxProvisionedRun {
  if (!provisioned?.evidence || !provisioned.resources || !provisioned.root || !provisioned.rootBudget ||
      typeof provisioned.resources.snapshot !== 'function') {
    throw new HostFailure('blackbox_unavailable');
  }
  const { evidence, root } = provisioned;
  if ((depsRequireTemplates && !ctx.rootBudget) || (ctx.rootBudget && provisioned.rootBudget !== ctx.rootBudget) ||
      (depsRequireTemplates && provisioned.rootBudget !== ctx.rootBudget)) throw new HostFailure('binding_denied');
  if (root.runId !== capability.runId || evidence.runId !== capability.runId ||
      evidence.engagementId !== spec.engagementId || evidence.policyGeneration !== spec.policyGeneration ||
      evidence.policyDigest !== spec.policyDigest ||
      resolve(evidence.operatorRoot) !== resolve(spec.operatorRoot) ||
      resolve(evidence.headPath) !== resolveBlackboxEvidenceHeadPath(spec, capability.runId, depsRequireTemplates)) {
    throw new HostFailure('binding_denied');
  }
  if (!existsSync(evidence.privateKeyPath) || !existsSync(evidence.publicKeyPath)) {
    throw new HostFailure('blackbox_unavailable');
  }

  let snapshot: ResourceSnapshot;
  let genesis: ReturnType<BlackboxRuntimeOptions['evidence']['verifySnapshot']>;
  try {
    genesis = evidence.verifySnapshot(now);
    snapshot = provisioned.resources.snapshot(root);
  } catch {
    throw new HostFailure('blackbox_unavailable');
  }
  if (genesis.receipts.length !== 0 || genesis.head.sequence !== -1 || genesis.head.receiptCount !== 0) {
    throw new HostFailure('blackbox_unavailable');
  }
  if (genesis.head.runId !== capability.runId ||
      genesis.head.policyGeneration !== spec.policyGeneration ||
      genesis.head.policyDigest !== spec.policyDigest) {
    throw new HostFailure('binding_denied');
  }
  if (snapshot.rootId !== root.rootId || snapshot.runId !== capability.runId) {
    throw new HostFailure('binding_denied');
  }
  if (snapshot.status !== 'active' || snapshot.quarantineReason !== null || snapshot.cancellation !== null ||
      snapshot.operations.length !== 0 || snapshot.interruptedOperationIds.length !== 0 ||
      snapshot.unknownRemoteSideEffects.length !== 0 || !zeroUsage(snapshot.settled) ||
      !zeroUsage(snapshot.outstanding) || !zeroUsage(snapshot.projected) ||
      !snapshot.withinCeilings || snapshot.ceilingExceeded || !positiveLimits(snapshot)) {
    throw new HostFailure('binding_denied');
  }
  return provisioned;
}

function safeNumber(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new HostFailure('invalid_blackbox_result');
  return Number(value);
}

function expectedUsage(snapshot: ResourceSnapshot): BlackboxResult['resourceUsage'] {
  const usage = snapshot.projected;
  return {
    requests: safeNumber(usage.requests),
    bytes: safeNumber(usage.bytes),
    inputTokens: safeNumber(usage.inputTokens),
    outputTokens: safeNumber(usage.outputTokens),
    ...(usage.costConfidence === 'known' ? { costUSD: safeNumber(usage.costMicros) / 1_000_000 } : {}),
    costConfidence: usage.costConfidence,
    survivingSideEffects: snapshot.unknownRemoteSideEffects.map((item) => item.operationId),
  };
}

function validateResult(
  raw: BlackboxResult,
  runtime: BlackboxHostRuntime,
  provisioned: BlackboxProvisionedRun,
  capability: RunCapability,
  spec: EngagementSpec,
  roleProfiles: BlackboxRuntimeOptions['roleProfiles'],
  now: number,
): BlackboxResult {
  const parsed = blackboxResultSchema.safeParse(raw);
  if (!parsed.success || !sameJson(raw, parsed.data)) throw new HostFailure('invalid_blackbox_result');
  const result = parsed.data;
  if (!sameJson(runtime.spec, spec) || result.runId !== capability.runId ||
      result.engagementId !== spec.engagementId || result.policyGeneration !== spec.policyGeneration ||
      result.policyDigest !== spec.policyDigest) {
    throw new HostFailure('invalid_blackbox_result');
  }
  if (result.roster.length !== ROLES.length || ROLES.some((role) => {
    const entries = result.roster.filter((entry) => entry.role === role);
    return entries.length !== 1 || entries[0]!.providerProfile !== roleProfiles[role] ||
      !spec.providerProfiles.includes(entries[0]!.providerProfile) || !entries[0]!.provider || !entries[0]!.model;
  })) {
    throw new HostFailure('invalid_blackbox_result');
  }

  let snapshot: ResourceSnapshot;
  let evidenceSnapshot: ReturnType<BlackboxRuntimeOptions['evidence']['verifySnapshot']>;
  try {
    evidenceSnapshot = provisioned.evidence.verifySnapshot(now);
    snapshot = provisioned.resources.snapshot(provisioned.root);
  } catch {
    throw new HostFailure('invalid_blackbox_result');
  }
  const receiptIds = evidenceSnapshot.receipts.map((receipt) => receipt.receiptId);
  if (!result.evidenceHead ||
      !sameJson(result.evidenceHead, evidenceSnapshot.head) || !sameJson(result.receiptIds, receiptIds) ||
      snapshot.rootId !== provisioned.root.rootId || snapshot.runId !== capability.runId ||
      !sameJson(result.resourceUsage, expectedUsage(snapshot))) {
    throw new HostFailure('invalid_blackbox_result');
  }
  return result;
}

const PRODUCTION_ADAPTERS: BlackboxHostAdapters = {
  createRuntime: (options) => BlackboxRuntime.create(options),
  runConductor: (runtime, input) => runBlackboxConductor(runtime as BlackboxRuntime, input),
};

/** @internal Shared implementation for focused tests with injected fakes. */
export function makeBlackboxHostHandlerWithAdapters(
  deps: BlackboxHostFactoryDeps,
  adapters: BlackboxHostAdapters,
): BlackboxHostHandler {
  const claimedRuns = new Map<string, { capability: string; inFlight: boolean; completed: boolean }>();
  return async (rawInput, ctx): Promise<ToolResult> => {
    const durableProvisioning = typeof deps.provisionRunOutcome === 'function';
    const started = Date.now();
    if (ctx.dryRun) return publicFailure('dry_run_denied', started);
    const parsedInput = blackboxDispatchInputSchema.safeParse(rawInput);
    if (!parsedInput.success) return publicFailure('invalid_blackbox_input', started);
    const input = parsedInput.data;
    let runtime: BlackboxHostRuntime | undefined;
    let provisioned: BlackboxProvisionedRun | undefined;
    let result: BlackboxResult | undefined;
    let outcome: ToolResult;
    let primaryError: unknown;
    let completionValidated = false;
    try {
      assertFactoryDependencies(deps);
      assertOpen(ctx.signal);
      const now = deps.now?.() ?? Date.now();
      let spec: EngagementSpec;
      try {
        spec = deps.policyStore.authorize(input.capability, now);
      } catch {
        throw new HostFailure('capability_denied');
      }
      const comparatorIds = authenticatedSelection(spec, input.capability, input.comparatorIds);
      assertRolePool(spec, deps.roleProfiles);
      const capabilityCanonical = canonicalJson(input.capability);
      const previousClaim = claimedRuns.get(input.capability.runId);
      if (previousClaim && (previousClaim.capability !== capabilityCanonical || previousClaim.inFlight ||
          (!durableProvisioning && previousClaim.completed))) {
        throw new HostFailure('capability_denied');
      }
      // The durable registry, not this process-local map, is authoritative for
      // completed replay and request-fingerprint conflicts.
      claimedRuns.set(input.capability.runId, { capability: capabilityCanonical, inFlight: true, completed: previousClaim?.completed ?? false });
      const request = { task: input.task, comparatorIds };
      const provisionOutcome = durableProvisioning
        ? await deps.provisionRunOutcome!({
            capability: input.capability, spec, comparatorIds, task: input.task, request, ctx, now,
          })
        : await deps.provisionRun({
            capability: input.capability, spec, comparatorIds, task: input.task, ctx, now,
          });
      if (durableProvisioning && isReplayOutcome(provisionOutcome)) {
        // Reauthorize policy above, then return the identical durable result
        // before profile resolution, credential work, runtime creation or traffic.
        result = validateReplayResult(provisionOutcome.result, input.capability, spec);
        claimedRuns.set(input.capability.runId, { capability: capabilityCanonical, inFlight: false, completed: true });
        return {
          ...ok('conductor', 'read', Math.max(0, Date.now() - started),
            `blackbox-v1 replay execution ${result.executionStatus}; verification ${result.verificationStatus}.`, result),
          summaryOnly: true,
        };
      }
      provisioned = durableProvisioning
        ? unwrapProvisioned(provisionOutcome)
        : provisionOutcome as BlackboxProvisionedRun | undefined;
      provisioned = validateProvisionedRun(provisioned, input.capability, spec, ctx, now, deps.requireRunPathTemplates === true);
      assertOpen(ctx.signal);
      try {
        runtime = await adapters.createRuntime({
          policyStore: deps.policyStore,
          capability: input.capability,
          roleProfiles: deps.roleProfiles,
          resolveProfile: provisioned.resolveProfile ?? deps.resolveProfile,
          data: deps.data,
          accounting: deps.accounting,
          evidence: provisioned.evidence,
          resources: provisioned.resources,
          root: provisioned.root,
          rootBudget: provisioned.rootBudget,
          requireRunPathTemplates: deps.requireRunPathTemplates === true,
          ...(provisioned.captureProviderTransportTelemetry ? { captureProviderTransportTelemetry: true } : {}),
          ...(deps.operatorImpactAttestation ? { operatorImpactAttestation: deps.operatorImpactAttestation } : {}),
          ...((provisioned.providerWireBytes ?? deps.providerWireBytes)
            ? { providerWireBytes: provisioned.providerWireBytes ?? deps.providerWireBytes } : {}),
          signal: ctx.signal,
          ...(deps.now ? { now: deps.now } : {}),
          ...(provisioned.credentialResolver ? { credentialResolver: provisioned.credentialResolver } : {}),
          ...(provisioned.credentialHandles ? { credentialHandles: provisioned.credentialHandles } : {}),
          ...(provisioned.evidenceReferences ? { evidenceReferences: provisioned.evidenceReferences } : {}),
          ...(provisioned.fetch ? { fetch: provisioned.fetch } : {}),
          ...(provisioned.workspaceRoot ? { workspaceRoot: provisioned.workspaceRoot } : {}),
        });
      } catch {
        throw new HostFailure('blackbox_unavailable');
      }
      if (!sameJson(runtime.spec, spec)) throw new HostFailure('binding_denied');
      authenticatedSelection(runtime.spec, input.capability, comparatorIds);
      assertRolePool(runtime.spec, deps.roleProfiles);
      assertOpen(ctx.signal);
      const rawResult = await adapters.runConductor(runtime, { task: input.task, comparatorIds });
      let finalSpec: EngagementSpec;
      try {
        finalSpec = deps.policyStore.authorize(input.capability, deps.now?.() ?? Date.now());
      } catch {
        throw new HostFailure('capability_denied');
      }
      if (!sameJson(finalSpec, spec)) throw new HostFailure('binding_denied');
      result = validateResult(
        rawResult, runtime, provisioned, input.capability, spec, deps.roleProfiles, deps.now?.() ?? Date.now(),
      );
      completionValidated = true;
      outcome = {
        ...ok('conductor', 'read', Math.max(0, Date.now() - started),
          `blackbox-v1 execution ${result.executionStatus}; verification ${result.verificationStatus}.`, result),
        // Native hosts consume data; models receive only the fixed status summary.
        summaryOnly: true,
      };
    } catch (error) {
      primaryError = error;
      const failedClaim = claimedRuns.get(input.capability.runId);
      if (failedClaim) {
        // A conflicting request may have claimed an already-completed durable
        // run locally. Never leave that completed run latched inFlight: the
        // registry still owns conflict/replay decisions on the next request.
        claimedRuns.set(input.capability.runId, { ...failedClaim, inFlight: false });
      }
      outcome = publicFailure(errorCode(error), started);
    }

    // Legacy embedders retain their original complete-before-cleanup contract.
    if (!durableProvisioning && !primaryError && completionValidated && result) {
      try {
        await provisioned?.complete?.(result);
        claimedRuns.set(input.capability.runId, {
          capability: canonicalJson(input.capability), inFlight: false, completed: true,
        });
      } catch (error) {
        primaryError = error;
        outcome = publicFailure(errorCode(error), started);
      }
    }

    let cleanupError: unknown;
    try {
      await runtime?.close();
    } catch (error) {
      cleanupError = error;
    }
    if (durableProvisioning && !primaryError && !cleanupError && completionValidated && result) {
      try {
        // Supply the validated result before resource cleanup. The provisioner
        // atomically records it in the registry only after cleanup succeeds.
        await provisioned?.complete?.(result);
      } catch (error) {
        primaryError = error;
        outcome = publicFailure(errorCode(error), started);
      }
    }
    try {
      await provisioned?.close?.();
    } catch (error) {
      cleanupError ??= error;
    }
    if (durableProvisioning && !primaryError && !cleanupError && completionValidated && result) {
      claimedRuns.set(input.capability.runId, {
        capability: canonicalJson(input.capability), inFlight: false, completed: true,
      });
    }
    if (cleanupError && !primaryError) return publicFailure('blackbox_failed', started);
    return outcome;
  };
}

/** Production blackbox-v1 handler suitable for main({ blackbox: handler }). */
export function makeBlackboxHostHandler(deps: BlackboxHostFactoryDeps): BlackboxHostHandler {
  return makeBlackboxHostHandlerWithAdapters(deps, PRODUCTION_ADAPTERS);
}

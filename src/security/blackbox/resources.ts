import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Durable, host-owned resource admission and accrual for black-box runs.
 *
 * This module is deliberately independent of src/agent/budget.ts. The SQLite
 * ledger is authoritative for black-box ceilings; integrating it must not also
 * apply the same usage to the legacy in-memory budget.
 *
 * OperationLease and RootHandle contain bearer secrets and are host-only
 * values. They must never be accepted from model-facing tool input. An
 * operation is considered potentially in flight as soon as reserve() commits;
 * the host must register its abort handle before dispatch and must dispatch
 * only when the returned receipt has dispatchAllowed=true.
 */

export const RESOURCE_SCHEMA_VERSION = 1;
const APPLICATION_ID = 0x53424452; // "SBDR"
const MAX_INT64 = (1n << 63n) - 1n;
const HEX_256 = /^[a-f0-9]{64}$/;
const OWNER_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const ROOT_ID = /^root_[a-f0-9]{32}$/;
const ROOT_SECRET = /^roots_[a-f0-9]{64}$/;

export type ResourceRole = 'thinker' | 'worker' | 'verifier';
export type ResourceKind = 'provider' | 'http' | 'process' | 'delegation';
export type RemoteOutcome = 'none' | 'aborted' | 'unknown' | 'completed';
export type CostConfidence = 'known' | 'unknown';

export interface ResourceUsage {
  inputTokens: bigint;
  outputTokens: bigint;
  /** Fixed-point USD millionths. This is a lower bound when confidence is unknown. */
  costMicros: bigint;
  requests: bigint;
  bytes: bigint;
  costConfidence: CostConfidence;
  /**
   * Optional for legacy embedders. New production settlements must set this
   * explicitly; unknown means the byte count is only a lower bound.
   */
  byteConfidence?: CostConfidence;
}

export interface ResourceLimits {
  inputTokens: bigint;
  outputTokens: bigint;
  costMicros: bigint;
  requests: bigint;
  bytes: bigint;
}

export interface RootHandle {
  readonly rootId: string;
  readonly runId: string;
  readonly rootSecret: string;
}

export interface OperationLease {
  readonly operationId: string;
  readonly rootId: string;
  readonly ownerId: string;
  readonly secret: string;
  readonly issuedAt: number;
}

export interface CreateRootInput {
  runId: string;
  limits: ResourceLimits;
  maxDepth: number;
  /** Defaults to false. Even when true, only thinker may create delegation operations. */
  allowDelegation?: boolean;
  /**
   * Host-only durable intent. Generate and journal this handle before opening
   * the resource DB to close the root-secret crash window. Omit for legacy
   * generate-on-create behavior. Supplied handles use ensure-or-conflict.
   */
  handle?: RootHandle;
}

export interface ReserveInput {
  parentOperationId?: string;
  role: ResourceRole;
  depth: number;
  kind: ResourceKind;
  estimate: ResourceUsage;
  /** Host evidence digest for the authorized request; never raw credentials or URLs. */
  requestHash: string;
}

export interface SettlementInput {
  actual: ResourceUsage;
  evidenceHash: string;
  remoteOutcome: Exclude<RemoteOutcome, 'none'> | 'none';
}

export interface ProviderTelemetryInvalidationInput extends SettlementInput {
  /** Host-owned reason for late transport evidence invalidation. */
  reason: string;
}

export interface CancelOperationInput {
  /** Observed usage is evidence only until a final settlement includes it. */
  observed: ResourceUsage;
  evidenceHash: string;
  /** 'none' proves this operation never started and must have zero observed usage. */
  remoteOutcome: RemoteOutcome;
}

export interface CancelRootInput {
  reason: string;
  evidenceHash: string;
}

export interface ReservationReceipt {
  reservationId: string;
  operationId: string;
  rootId: string;
  estimate: ResourceUsage;
  admittedAt: number;
  /** Must be checked on every call, including idempotent replays. */
  dispatchAllowed: boolean;
  previouslyAdmitted?: boolean;
  blockingReason?: string;
}

export interface ProviderTelemetryInvalidationMarker {
  kind: 'provider_telemetry_invalidated';
  version: 1;
  operationId: string;
  rootId: string;
  settlementHash: string;
  reason: string;
  /** Exact original SettlementInput.actual, retained for hash authentication. */
  requestActual: ResourceUsage;
  /** Authenticated observation used by the original conservative settlement. */
  observed: ResourceUsage | null;
  /** Complete pre-invalidation receipt, including its stable ceiling fields. */
  originalReceipt: SettlementReceipt;
}

export interface SettlementReceipt {
  settlementId: string;
  operationId: string;
  rootId: string;
  actual: ResourceUsage;
  evidenceHash: string;
  remoteOutcome: RemoteOutcome;
  settledAt: number;
  withinCeilings: boolean;
  ceilingExceeded: boolean;
  /** Original request hash authenticates replay after a prior cancellation. */
  requestHash?: string;
  /** Present only when authenticated late transport evidence latched bytes unknown. */
  invalidation?: ProviderTelemetryInvalidationMarker;
}

interface ValidatedSettlementRow {
  receipt: SettlementReceipt;
  originalReceipt: SettlementReceipt;
  originalActual: ResourceUsage;
  requestActual?: ResourceUsage;
  observed: ResourceUsage | null;
  marker?: ProviderTelemetryInvalidationMarker;
}

export interface OperationCancellationReceipt {
  cancellationId: string;
  operationId: string;
  rootId: string;
  observed: ResourceUsage;
  evidenceHash: string;
  remoteOutcome: RemoteOutcome;
  cancelledAt: number;
  /** False means abort was recorded and late settlement is still required. */
  terminal: boolean;
  unknownRemoteSideEffects: boolean;
  /** Hash of the original cancellation request, preserved for late-settlement replay. */
  requestHash?: string;
}

export interface RootCancellationReceipt {
  cancellationId: string;
  rootId: string;
  reason: string;
  evidenceHash: string;
  cancelledAt: number;
  /** Host maps these IDs to its registered abort handles and aborts outside the DB lock. */
  abortOperationIds: string[];
}

export interface RecoveryReceipt {
  ownerId: string;
  evidenceHash: string;
  recoveredAt: number;
  interruptedOperationIds: string[];
  quarantinedRootIds: string[];
}

export interface OperationSnapshot {
  operationId: string;
  ownerId: string;
  parentOperationId: string | null;
  role: ResourceRole;
  depth: number;
  kind: ResourceKind;
  state: 'issued' | 'reserved' | 'abort_requested' | 'interrupted' | 'settled' | 'cancelled';
  requestHash: string | null;
  estimate: ResourceUsage | null;
  actual: ResourceUsage | null;
  observed: ResourceUsage | null;
  remoteOutcome: RemoteOutcome | null;
  evidenceHash: string | null;
  unknownRemoteSideEffects: boolean;
}

export interface UnknownRemoteSideEffect {
  operationId: string;
  state: OperationSnapshot['state'];
  remoteOutcome: RemoteOutcome;
  observed: ResourceUsage | null;
  evidenceHash: string | null;
}

export interface ResourceSnapshot {
  rootId: string;
  runId: string;
  status: 'active' | 'cancelled';
  quarantineReason: string | null;
  limits: ResourceLimits;
  settled: ResourceUsage;
  /** Conservation reservations for admitted but not finally settled operations. */
  outstanding: ResourceUsage;
  projected: ResourceUsage;
  /** May be negative after honest over-ceiling actual accrual; never clamped. */
  remaining: ResourceLimits;
  withinCeilings: boolean;
  ceilingExceeded: boolean;
  operations: OperationSnapshot[];
  interruptedOperationIds: string[];
  unknownRemoteSideEffects: UnknownRemoteSideEffect[];
  cancellation: RootCancellationReceipt | null;
}

export interface ResourceEvent {
  sequence: number;
  operationId: string | null;
  rootId: string;
  ownerId: string;
  kind: string;
  at: number;
  evidenceHash: string | null;
  data: unknown;
}

export interface StaticPreflightOperation {
  parentIndex?: number;
  role: ResourceRole;
  depth: number;
  kind: ResourceKind;
  estimate: ResourceUsage;
}

export interface StaticPreflightInput {
  runId: string;
  limits: ResourceLimits;
  maxDepth: number;
  allowDelegation?: boolean;
  operations: StaticPreflightOperation[];
}

export interface PreflightViolation {
  operationIndex: number | null;
  code: string;
  message: string;
}

export interface DryRunReport {
  ok: boolean;
  runId: string;
  limits: ResourceLimits;
  estimatedUsage: ResourceUsage;
  remaining: ResourceLimits;
  withinCeilings: boolean;
  violations: PreflightViolation[];
}

/** Narrow integration surface. Lifecycle, recovery, and evidence inspection stay host-only. */
export interface BlackboxResourceAdapter {
  reserve(lease: OperationLease, input: ReserveInput): ReservationReceipt;
  settle(lease: OperationLease, input: SettlementInput): SettlementReceipt;
  cancel(lease: OperationLease, input: CancelOperationInput): OperationCancellationReceipt;
  snapshot(root: RootHandle): ResourceSnapshot;
}

export class ResourceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ResourceError';
  }
}

export class ResourceConflictError extends ResourceError {
  constructor(message: string) {
    super('conflict', message);
    this.name = 'ResourceConflictError';
  }
}

/** Durable evidence is internally inconsistent, not merely a conflicting retry. */
export class ResourceAccountingCorruptionError extends ResourceConflictError {
  constructor(message: string) {
    super(message);
    this.name = 'ResourceAccountingCorruptionError';
  }
}

interface RootRow {
  root_id: string;
  run_id: string;
  root_secret_hash: string;
  owner_id: string;
  limits_json: string;
  max_depth: number;
  allow_delegation: number;
  status: 'active' | 'cancelled';
  quarantine_reason: string | null;
  cancellation_hash: string | null;
  cancellation_json: string | null;
  created_at: number;
}

interface OperationRow {
  operation_id: string;
  root_id: string;
  owner_id: string;
  lease_secret_hash: string;
  parent_operation_id: string | null;
  role: ResourceRole;
  depth: number;
  kind: ResourceKind;
  request_hash: string | null;
  estimate_json: string | null;
  actual_json: string | null;
  observed_json: string | null;
  state: OperationSnapshot['state'];
  remote_outcome: RemoteOutcome | null;
  evidence_hash: string | null;
  reservation_hash: string | null;
  reservation_json: string | null;
  settlement_hash: string | null;
  settlement_json: string | null;
  cancellation_hash: string | null;
  cancellation_json: string | null;
  created_at: number;
  updated_at: number;
}

function fail(code: string, message: string): never {
  throw new ResourceError(code, message);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(value: string, label = 'evidence hash'): string {
  if (!HEX_256.test(value)) fail('invalid_evidence', `${label} must be a lowercase SHA-256 digest`);
  return value;
}

function secretEquals(actual: string, expectedHex: string): boolean {
  const left = Buffer.from(digest(actual), 'hex');
  const right = Buffer.from(expectedHex, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

function jsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return { $bigint: item.toString() };
    return item;
  });
}

function jsonParse<T>(value: string): T {
  return JSON.parse(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (Object.keys(record).length === 1 && typeof record.$bigint === 'string') {
        return BigInt(record.$bigint);
      }
    }
    return item;
  }) as T;
}

function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return `{"$bigint":${JSON.stringify(value.toString())}}`;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'undefined') return 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) =>
      `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  fail('invalid_input', `Unsupported canonical value: ${typeof value}`);
}

function hashInput(value: unknown): string {
  return digest(canonical(value));
}

function validDimension(value: bigint, label: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_INT64) {
    fail('invalid_usage', `${label} must be an integer between 0 and 2^63-1`);
  }
  return value;
}

function usage(value: ResourceUsage): ResourceUsage {
  if (!value || typeof value !== 'object') fail('invalid_usage', 'Usage is required');
  if (value.costConfidence !== 'known' && value.costConfidence !== 'unknown') {
    fail('invalid_usage', 'costConfidence must be known or unknown');
  }
  if (value.byteConfidence !== undefined && value.byteConfidence !== 'known' && value.byteConfidence !== 'unknown') {
    fail('invalid_usage', 'byteConfidence must be known or unknown');
  }
  return {
    inputTokens: validDimension(value.inputTokens, 'inputTokens'),
    outputTokens: validDimension(value.outputTokens, 'outputTokens'),
    costMicros: validDimension(value.costMicros, 'costMicros'),
    requests: validDimension(value.requests, 'requests'),
    bytes: validDimension(value.bytes, 'bytes'),
    costConfidence: value.costConfidence,
    ...(value.byteConfidence === undefined ? {} : { byteConfidence: value.byteConfidence }),
  };
}

function limits(value: ResourceLimits): ResourceLimits {
  if (!value || typeof value !== 'object') fail('invalid_limits', 'Root limits are required');
  return {
    inputTokens: validDimension(value.inputTokens, 'inputTokens limit'),
    outputTokens: validDimension(value.outputTokens, 'outputTokens limit'),
    costMicros: validDimension(value.costMicros, 'costMicros limit'),
    requests: validDimension(value.requests, 'requests limit'),
    bytes: validDimension(value.bytes, 'bytes limit'),
  };
}

export function zeroUsage(): ResourceUsage {
  return { inputTokens: 0n, outputTokens: 0n, costMicros: 0n, requests: 0n, bytes: 0n, costConfidence: 'known' };
}

/** Generate a host-only bearer handle before any resource DB is opened. */
export function newBlackboxRootHandle(runId: string): RootHandle {
  validateRunId(runId);
  return {
    rootId: `root_${randomBytes(16).toString('hex')}`,
    rootSecret: `roots_${randomBytes(32).toString('hex')}`,
    runId,
  };
}

function zeroLimits(): ResourceLimits {
  return { inputTokens: 0n, outputTokens: 0n, costMicros: 0n, requests: 0n, bytes: 0n };
}

function combinedByteConfidence(left: ResourceUsage, right: ResourceUsage): CostConfidence | undefined {
  if (left.byteConfidence === 'unknown' || right.byteConfidence === 'unknown') return 'unknown';
  if (left.byteConfidence === 'known' || right.byteConfidence === 'known') return 'known';
  return undefined;
}

function addUsage(left: ResourceUsage, right: ResourceUsage): ResourceUsage {
  const byteConfidence = combinedByteConfidence(left, right);
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    costMicros: left.costMicros + right.costMicros,
    requests: left.requests + right.requests,
    bytes: left.bytes + right.bytes,
    costConfidence: left.costConfidence === 'unknown' || right.costConfidence === 'unknown' ? 'unknown' : 'known',
    ...(byteConfidence === undefined ? {} : { byteConfidence }),
  };
}

function maxUsage(left: ResourceUsage, right: ResourceUsage): ResourceUsage {
  const byteConfidence = combinedByteConfidence(left, right);
  return {
    inputTokens: left.inputTokens > right.inputTokens ? left.inputTokens : right.inputTokens,
    outputTokens: left.outputTokens > right.outputTokens ? left.outputTokens : right.outputTokens,
    costMicros: left.costMicros > right.costMicros ? left.costMicros : right.costMicros,
    requests: left.requests > right.requests ? left.requests : right.requests,
    bytes: left.bytes > right.bytes ? left.bytes : right.bytes,
    costConfidence: left.costConfidence === 'unknown' || right.costConfidence === 'unknown' ? 'unknown' : 'known',
    ...(byteConfidence === undefined ? {} : { byteConfidence }),
  };
}

function exceeds(left: ResourceUsage, right: ResourceLimits): boolean {
  return left.inputTokens > right.inputTokens || left.outputTokens > right.outputTokens ||
    left.costMicros > right.costMicros || left.requests > right.requests || left.bytes > right.bytes;
}

function remaining(limitsValue: ResourceLimits, used: ResourceUsage): ResourceLimits {
  return {
    inputTokens: limitsValue.inputTokens - used.inputTokens,
    outputTokens: limitsValue.outputTokens - used.outputTokens,
    costMicros: limitsValue.costMicros - used.costMicros,
    requests: limitsValue.requests - used.requests,
    bytes: limitsValue.bytes - used.bytes,
  };
}

function validateRunId(runId: string): string {
  if (typeof runId !== 'string' || !runId.trim() || runId.length > 200 || /[\x00-\x1f\x7f]/.test(runId)) {
    fail('invalid_run', 'runId must be 1-200 non-control characters');
  }
  return runId;
}

function validateDepth(depth: number): number {
  if (!Number.isSafeInteger(depth) || depth < 0 || depth > 64) {
    fail('invalid_depth', 'depth must be an integer between 0 and 64');
  }
  return depth;
}

function validateRole(role: ResourceRole): ResourceRole {
  if (!['thinker', 'worker', 'verifier'].includes(role)) fail('invalid_role', 'Unknown black-box role');
  return role;
}

function validateKind(kind: ResourceKind): ResourceKind {
  if (!['provider', 'http', 'process', 'delegation'].includes(kind)) fail('invalid_kind', 'Unknown resource kind');
  return kind;
}

function decodeUsage(value: string | null): ResourceUsage | null {
  return value === null ? null : usage(jsonParse<ResourceUsage>(value));
}

function decodeLimits(value: string): ResourceLimits {
  return limits(jsonParse<ResourceLimits>(value));
}

function inspectSchemaWithoutTouchingOriginal(path: string): { version: number; applicationId: number } {
  // Read-only SQLite can still create WAL/SHM sidecars. Inspect a private
  // copy instead, including the WAL so a just-committed newer schema cannot
  // hide behind a stale main-header user_version. The host-only temporary
  // directory and copies are 0700/0600 and are always removed.
  const directory = mkdtempSync(join(tmpdir(), 'shadow-blackbox-schema-'));
  chmodSync(directory, 0o700);
  const copy = join(directory, 'ledger.sqlite');
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) assertRegularFile(path + suffix, `Ledger${suffix}`);
    copyFileSync(path, copy);
    chmodSync(copy, 0o600);
    if (existsSync(path + '-wal')) {
      copyFileSync(path + '-wal', copy + '-wal');
      chmodSync(copy + '-wal', 0o600);
    }
    const inspection = new DatabaseSync(copy, { readOnly: true });
    try {
      return {
        version: (inspection.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version,
        applicationId: (inspection.prepare('PRAGMA application_id').get() as unknown as { application_id: number }).application_id,
      };
    } finally {
      inspection.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertRegularFile(path: string, label: string): void {
  const stat = lstatOrNull(path);
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) {
    fail('unsafe_ledger_path', `${label} must be a regular non-symlink file`);
  }
}

function assertRealDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fail('unsafe_ledger_path', 'Every ledger ancestor must be a real non-symlink directory');
  }
}

function assertDirectoryChain(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  assertRealDirectory(root);
  let current = root;
  for (const segment of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, segment);
    assertRealDirectory(current);
  }
}

function prepareDirectory(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  assertRealDirectory(root);
  let current = root;
  for (const segment of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (!lstatOrNull(current)) mkdirSync(current, { mode: 0o700 });
    assertRealDirectory(current);
  }
  chmodSync(absolute, 0o700);
  assertDirectoryChain(absolute);
}

/**
 * Pure static preflight. It generates no IDs, reads no ledger, opens no DB,
 * and has no provider, target, job, evidence, or process port.
 */
export function staticDryRunPreflight(input: StaticPreflightInput): DryRunReport {
  const violations: PreflightViolation[] = [];
  let rootLimits = zeroLimits();
  try {
    validateRunId(input.runId);
    rootLimits = limits(input.limits);
    validateDepth(input.maxDepth);
    if (!Array.isArray(input.operations)) fail('invalid_preflight', 'operations must be an array');
  } catch (error) {
    violations.push({ operationIndex: null, code: 'invalid_preflight', message: (error as Error).message });
  }

  let estimated = zeroUsage();
  if (Array.isArray(input.operations)) input.operations.forEach((operation, index) => {
    try {
      const estimate = usage(operation.estimate);
      estimated = addUsage(estimated, estimate);
      validateRole(operation.role);
      validateKind(operation.kind);
      validateDepth(operation.depth);
      if (operation.depth > input.maxDepth) {
        violations.push({ operationIndex: index, code: 'depth_exceeded', message: 'Operation exceeds maxDepth' });
      }
      if (operation.kind === 'delegation') {
        if (!input.allowDelegation || operation.role !== 'thinker') {
          violations.push({ operationIndex: index, code: 'delegation_denied', message: 'Black-box role cannot delegate' });
        }
        if (operation.depth + 1 > input.maxDepth) {
          violations.push({ operationIndex: index, code: 'depth_exceeded', message: 'Delegation would exceed maxDepth' });
        }
      }
      if (operation.depth === 0 && operation.parentIndex !== undefined) {
        violations.push({ operationIndex: index, code: 'invalid_parent', message: 'Depth zero cannot have a parent' });
      }
      if (operation.depth > 0) {
        const parentIndex = operation.parentIndex;
        const parent = parentIndex === undefined ? undefined : input.operations[parentIndex];
        if (parentIndex === undefined || !Number.isSafeInteger(parentIndex) || parentIndex < 0 || parentIndex >= index || !parent) {
          violations.push({ operationIndex: index, code: 'invalid_parent', message: 'Depth requires an earlier parent operation' });
        } else if (parent.kind !== 'delegation' || parent.depth + 1 !== operation.depth) {
          violations.push({ operationIndex: index, code: 'invalid_parent', message: 'Parent must be a delegation at the preceding depth' });
        }
      }
      if (estimate.costConfidence === 'unknown') {
        violations.push({ operationIndex: index, code: 'unknown_cost', message: 'Unknown cost cannot prove a finite root ceiling' });
      }
      if (estimate.byteConfidence === 'unknown') {
        violations.push({ operationIndex: index, code: 'unknown_bytes', message: 'Unknown bytes are a lower bound and cannot prove admission' });
      }
    } catch (error) {
      violations.push({ operationIndex: index, code: 'invalid_operation', message: (error as Error).message });
    }
  });

  const ceilingExceeded = exceeds(estimated, rootLimits);
  const withinCeilings = !ceilingExceeded && estimated.costConfidence === 'known' && estimated.byteConfidence !== 'unknown';
  if (ceilingExceeded) {
    violations.push({ operationIndex: null, code: 'root_exhausted', message: 'Aggregate estimate exceeds a root ceiling' });
  }
  return {
    ok: violations.length === 0 && withinCeilings,
    runId: input.runId,
    limits: rootLimits,
    estimatedUsage: estimated,
    remaining: remaining(rootLimits, estimated),
    withinCeilings,
    violations,
  };
}

export interface BlackboxRunResourcesOptions {
  /** Stable host owner identity. Use a fresh identity after a confirmed crash. */
  ownerId?: string;
  now?: () => number;
  /**
   * Production composition must enable this. Final remote usage then needs an
   * explicit byteConfidence; absent legacy telemetry becomes unknown/quarantined
   * instead of being silently treated as exact. Estimates are unaffected.
   */
  strictFinalUsageConfidence?: boolean;
}

export class BlackboxRunResources implements BlackboxResourceAdapter {
  readonly path: string;
  readonly ownerId: string;
  private db: DatabaseSync;
  private readonly now: () => number;
  private readonly strictFinalUsageConfidence: boolean;
  private closed = false;
  private connectionHealthy = true;

  constructor(path: string, options: BlackboxRunResourcesOptions = {}) {
    this.path = resolve(path);
    this.ownerId = options.ownerId ?? `owner_${randomUUID()}`;
    if (!OWNER_ID.test(this.ownerId)) fail('invalid_owner', 'ownerId has an invalid format');
    this.now = options.now ?? Date.now;
    this.strictFinalUsageConfidence = options.strictFinalUsageConfidence === true;

    const directory = dirname(this.path);
    prepareDirectory(directory);
    assertRegularFile(this.path, 'Ledger');

    const existing = lstatOrNull(this.path);
    let version = 0;
    let applicationId = 0;
    if (existing?.size) {
      // Inspect before chmod, WAL, migration, or any other write. Newer and
      // unrecognized nonempty v0 databases fail closed and remain untouched.
      const inspection = inspectSchemaWithoutTouchingOriginal(this.path);
      version = inspection.version;
      applicationId = inspection.applicationId;
      if (version > RESOURCE_SCHEMA_VERSION) {
        fail('newer_schema', `Resource ledger uses newer schema ${version}; update Shadow before opening it`);
      }
      if (version === 0) fail('unrecognized_schema', 'Nonempty version-0 resource ledger is not recognized');
      if (applicationId !== APPLICATION_ID) fail('unrecognized_schema', 'Resource ledger application identity does not match');
    } else if (!existing) {
      closeSync(openSync(this.path, 'wx', 0o600));
    }

    this.db = new DatabaseSync(this.path);
    try {
      chmodSync(this.path, 0o600);
      this.db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;');
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      if (version === 0) this.initializeSchema();
      this.assertCurrentSchema();
      this.secureFiles();
      this.transaction(() => {
        const owner = this.db.prepare('SELECT state FROM owners WHERE owner_id=?').get(this.ownerId) as unknown as { state: string } | undefined;
        if (owner?.state === 'confirmed_dead') fail('dead_owner', 'A confirmed-dead owner identity cannot be reopened');
        if (owner) {
          this.db.prepare('UPDATE owners SET last_opened=? WHERE owner_id=?').run(this.now(), this.ownerId);
        } else {
          this.db.prepare('INSERT INTO owners(owner_id,state,created_at,last_opened) VALUES (?,?,?,?)')
            .run(this.ownerId, 'live', this.now(), this.now());
        }
      });
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the original failure */ }
      throw error;
    }
  }

  private initializeSchema(): void {
    this.transaction(() => {
      this.db.exec(`
        PRAGMA application_id=${APPLICATION_ID};
        CREATE TABLE owners (
          owner_id TEXT PRIMARY KEY,
          state TEXT NOT NULL CHECK(state IN ('live','confirmed_dead')),
          created_at INTEGER NOT NULL,
          last_opened INTEGER NOT NULL
        );
        CREATE TABLE roots (
          root_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          root_secret_hash TEXT NOT NULL,
          owner_id TEXT NOT NULL REFERENCES owners(owner_id),
          limits_json TEXT NOT NULL,
          max_depth INTEGER NOT NULL CHECK(max_depth>=0 AND max_depth<=64),
          allow_delegation INTEGER NOT NULL CHECK(allow_delegation IN (0,1)),
          status TEXT NOT NULL CHECK(status IN ('active','cancelled')),
          quarantine_reason TEXT,
          cancellation_hash TEXT,
          cancellation_json TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE operations (
          operation_id TEXT PRIMARY KEY,
          root_id TEXT NOT NULL REFERENCES roots(root_id),
          owner_id TEXT NOT NULL REFERENCES owners(owner_id),
          lease_secret_hash TEXT NOT NULL,
          parent_operation_id TEXT REFERENCES operations(operation_id),
          role TEXT NOT NULL CHECK(role IN ('thinker','worker','verifier')),
          depth INTEGER NOT NULL CHECK(depth>=0 AND depth<=64),
          kind TEXT NOT NULL CHECK(kind IN ('provider','http','process','delegation')),
          request_hash TEXT,
          estimate_json TEXT,
          actual_json TEXT,
          observed_json TEXT,
          state TEXT NOT NULL CHECK(state IN ('issued','reserved','abort_requested','interrupted','settled','cancelled')),
          remote_outcome TEXT CHECK(remote_outcome IS NULL OR remote_outcome IN ('none','aborted','unknown','completed')),
          evidence_hash TEXT,
          reservation_hash TEXT,
          reservation_json TEXT,
          settlement_hash TEXT,
          settlement_json TEXT,
          cancellation_hash TEXT,
          cancellation_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          operation_id TEXT REFERENCES operations(operation_id),
          root_id TEXT NOT NULL REFERENCES roots(root_id),
          owner_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          at INTEGER NOT NULL,
          evidence_hash TEXT,
          data_json TEXT NOT NULL
        );
        CREATE TABLE recoveries (
          owner_id TEXT PRIMARY KEY REFERENCES owners(owner_id),
          evidence_hash TEXT NOT NULL,
          receipt_json TEXT NOT NULL
        );
        CREATE INDEX operations_root ON operations(root_id,operation_id);
        CREATE INDEX operations_owner ON operations(owner_id,state);
        CREATE INDEX events_root ON events(root_id,sequence);
        CREATE TRIGGER events_are_append_only_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT,'resource events are append-only'); END;
        CREATE TRIGGER events_are_append_only_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT,'resource events are append-only'); END;
        PRAGMA user_version=${RESOURCE_SCHEMA_VERSION};
      `);
    });
  }

  private assertCurrentSchema(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version;
    const applicationId = (this.db.prepare('PRAGMA application_id').get() as unknown as { application_id: number }).application_id;
    if (version !== RESOURCE_SCHEMA_VERSION || applicationId !== APPLICATION_ID) {
      fail('unrecognized_schema', 'Resource ledger schema or application identity is unsupported');
    }
    const tables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as unknown as Array<{ name: string }>).map((row) => row.name));
    for (const required of ['owners', 'roots', 'operations', 'events', 'recoveries']) {
      if (!tables.has(required)) fail('unrecognized_schema', `Resource ledger is missing ${required}`);
    }
  }

  private secureFiles(): void {
    assertDirectoryChain(dirname(this.path));
    chmodSync(dirname(this.path), 0o700);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = this.path + suffix;
      assertRegularFile(path, `Ledger${suffix || ''}`);
      if (existsSync(path)) chmodSync(path, 0o600);
    }
    assertDirectoryChain(dirname(this.path));
  }


  private reopenAfterRollbackFailure(): void {
    // SQLite closes any still-open transaction when its connection closes.
    // Reopening is therefore required before another BEGIN IMMEDIATE: issuing
    // that BEGIN on the old, potentially active connection can strand quarantine.
    this.connectionHealthy = false;
    try { this.db.exec('ROLLBACK'); } catch { /* close below is the final rollback barrier */ }
    this.db.close();
    const recovered = new DatabaseSync(this.path);
    try {
      recovered.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;');
      recovered.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.db = recovered;
      this.assertCurrentSchema();
      this.secureFiles();
      this.connectionHealthy = true;
    } catch (error) {
      try { recovered.close(); } catch { /* preserve the recovery failure */ }
      throw error;
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = fn();
    } catch (error) {
      this.handleTransactionError(error);
    }
    try {
      this.db.exec('COMMIT');
    } catch (error) {
      // COMMIT can fail after SQLite has accepted the transaction. Never
      // reuse this connection for quarantine or a later operation.
      this.connectionHealthy = false;
      this.handleTransactionError(error);
    }
    try {
      this.secureFiles();
    } catch (error) {
      // The commit has already returned, so its outcome and the old
      // connection's state must be re-established before further writes.
      this.connectionHealthy = false;
      this.handleTransactionError(error);
    }
    return result;
  }

  private handleTransactionError(error: unknown): never {
    let rollbackFailure: unknown;
    try { this.db.exec('ROLLBACK'); } catch (rollbackError) { rollbackFailure = rollbackError; }
    let fileFailure: unknown;
    try { this.secureFiles(); } catch (secureError) { fileFailure = secureError; }
    const causes = [error, rollbackFailure, fileFailure].filter((cause) => cause !== undefined);
    if (rollbackFailure || !this.connectionHealthy) {
      try {
        this.reopenAfterRollbackFailure();
      } catch (recoveryError) {
        throw new AggregateError([...causes, recoveryError], 'Transaction, rollback, and connection recovery all failed');
      }
      // The old connection is closed and any uncommitted work is gone. The
      // caller can now latch quarantine on the recovered connection.
      if (rollbackFailure) {
        throw new AggregateError(causes, 'Transaction rollback required connection recovery');
      }
      if (fileFailure) throw new AggregateError(causes, 'Transaction file hardening failed');
      throw error;
    }
    if (fileFailure) throw new AggregateError(causes, 'Transaction file hardening failed');
    throw error;
  }

  private failAfterRollback(rootId: string, invalidate: boolean, error: unknown): never {
    const structuralCorruption = error instanceof ResourceAccountingCorruptionError;
    // Never issue a fresh BEGIN on a connection whose old transaction may
    // still be active. Retry recovery before latching evidence; if recovery
    // fails, report both failures instead of claiming durable quarantine.
    if (!this.connectionHealthy) {
      try {
        this.reopenAfterRollbackFailure();
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], 'Operation and quarantine recovery both failed');
      }
    }
    try {
      this.latchQuarantineAfterRollback(rootId, invalidate, structuralCorruption);
    } catch (evidenceError) {
      throw new AggregateError([error, evidenceError], 'Operation failed and quarantine preservation failed');
    }
    throw error;
  }

  private latchQuarantineAfterRollback(rootId: string, invalidate: boolean, structuralCorruption: boolean): void {
    // Runs only after transaction() has rolled back. Keep the original error
    // separate from best-effort evidence preservation; callers decide whether
    // the operation or the evidence failure is more actionable.
    this.transaction(() => {
      if (structuralCorruption) {
        // Structural corruption must not be hidden by an older usage reason.
        this.db.prepare("UPDATE roots SET quarantine_reason='invalid_accounting' WHERE root_id=?").run(rootId);
      } else if (invalidate) {
        // Ordinary conflicting retries retain the established conservative
        // classification; they do not prove durable-row corruption.
        this.db.prepare("UPDATE roots SET quarantine_reason=COALESCE(quarantine_reason,'invalid_accounting') WHERE root_id=?").run(rootId);
      } else {
        this.reassertRootQuarantine(rootId);
      }
    });
  }

  private event(rootId: string, operationId: string | null, ownerId: string, kind: string, evidenceHash: string | null, data: unknown): void {
    this.db.prepare(`INSERT INTO events(operation_id,root_id,owner_id,kind,at,evidence_hash,data_json)
      VALUES (?,?,?,?,?,?,?)`).run(operationId, rootId, ownerId, kind, this.now(), evidenceHash, jsonStringify(data));
  }

  private rootRow(root: RootHandle): RootRow {
    const row = this.db.prepare('SELECT * FROM roots WHERE root_id=?').get(root.rootId) as unknown as RootRow | undefined;
    if (!row) fail('unknown_root', 'Unknown resource root');
    if (!secretEquals(root.rootSecret, row.root_secret_hash)) fail('invalid_root_handle', 'Root bearer secret does not match');
    return row;
  }

  private operationRow(lease: OperationLease): OperationRow {
    const row = this.db.prepare('SELECT * FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as OperationRow | undefined;
    if (!row) fail('unknown_operation', 'Unknown host-issued operation');
    if (row.root_id !== lease.rootId || row.owner_id !== lease.ownerId || !secretEquals(lease.secret, row.lease_secret_hash)) {
      fail('invalid_operation_lease', 'Operation bearer lease does not match the durable operation');
    }
    return row;
  }

  private requireActiveRoot(row: RootRow): void {
    if (row.status === 'cancelled') fail('root_cancelled', 'Cancellation linearization point has passed; no new operation may reserve');
    if (row.quarantine_reason) fail('root_quarantined', `Root is quarantined: ${row.quarantine_reason}`);
  }

  createRoot(input: CreateRootInput): RootHandle {
    const runId = validateRunId(input.runId);
    const rootLimits = limits(input.limits);
    const maxDepth = validateDepth(input.maxDepth);
    if (typeof input.allowDelegation !== 'undefined' && typeof input.allowDelegation !== 'boolean') {
      fail('invalid_delegation_policy', 'allowDelegation must be boolean');
    }
    const allowDelegation = input.allowDelegation === true;
    const handle = input.handle ?? newBlackboxRootHandle(runId);
    if (handle.runId !== runId || !ROOT_ID.test(handle.rootId) || !ROOT_SECRET.test(handle.rootSecret)) {
      fail('invalid_root_handle', 'Supplied root handle has an invalid ID, secret, or run binding');
    }
    this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM roots WHERE root_id=?').get(handle.rootId) as unknown as RootRow | undefined;
      if (existing) {
        const sameLimits = existing.limits_json !== null && canonical(decodeLimits(existing.limits_json)) === canonical(rootLimits);
        if (existing.run_id !== runId || !secretEquals(handle.rootSecret, existing.root_secret_hash) ||
            existing.owner_id !== this.ownerId || !sameLimits || existing.max_depth !== maxDepth ||
            existing.allow_delegation !== (allowDelegation ? 1 : 0) || existing.status !== 'active' || existing.quarantine_reason !== null) {
          throw new ResourceConflictError('Root ID was already created with a different handle, owner, configuration, or status');
        }
        return;
      }
      this.db.prepare(`INSERT INTO roots(root_id,run_id,root_secret_hash,owner_id,limits_json,max_depth,allow_delegation,status,created_at)
        VALUES (?,?,?,?,?,?,?,'active',?)`).run(
        handle.rootId, runId, digest(handle.rootSecret), this.ownerId, jsonStringify(rootLimits), maxDepth,
        allowDelegation ? 1 : 0, this.now(),
      );
      this.event(handle.rootId, null, this.ownerId, 'root_created', null, { runId, limits: rootLimits, maxDepth, allowDelegation });
    });
    return handle;
  }

  issueOperation(root: RootHandle): OperationLease {
    const operationId = `op_${randomBytes(16).toString('hex')}`;
    const secret = `ops_${randomBytes(32).toString('hex')}`;
    const issuedAt = this.now();
    this.transaction(() => {
      const rootRow = this.rootRow(root);
      this.requireActiveRoot(rootRow);
      const owner = this.db.prepare('SELECT state FROM owners WHERE owner_id=?').get(this.ownerId) as unknown as { state: string } | undefined;
      if (owner?.state !== 'live') fail('dead_owner', 'Operation issuer is not a live host owner');
      this.db.prepare(`INSERT INTO operations(
        operation_id,root_id,owner_id,lease_secret_hash,role,depth,kind,state,created_at,updated_at
      ) VALUES (?,?,?,?,'thinker',0,'process','issued',?,?)`).run(
        operationId, root.rootId, this.ownerId, digest(secret), issuedAt, issuedAt,
      );
      this.event(root.rootId, operationId, this.ownerId, 'operation_issued', null, { issuedAt });
    });
    return { operationId, rootId: root.rootId, ownerId: this.ownerId, secret, issuedAt };
  }

  private latchedProviderTelemetryUsage(actual: ResourceUsage): ResourceUsage {
    // Zero is always a conservative lower bound. Keeping the old count could
    // overstate usage when the invalidated recorder itself was malformed.
    return { ...actual, bytes: 0n, byteConfidence: 'unknown' };
  }

  private receiptWithProviderTelemetryLatch(marker: ProviderTelemetryInvalidationMarker): SettlementReceipt {
    return {
      ...marker.originalReceipt,
      actual: this.latchedProviderTelemetryUsage(marker.originalReceipt.actual),
      withinCeilings: false,
      ceilingExceeded: marker.originalReceipt.ceilingExceeded,
      invalidation: marker,
    };
  }

  private providerTelemetryInvalidationHash(marker: ProviderTelemetryInvalidationMarker): string {
    return hashInput({ kind: 'provider_telemetry_invalidated', marker });
  }

  private validateSettlementReceiptIdentity(receipt: SettlementReceipt, operation: OperationRow): void {
    if (receipt.operationId !== operation.operation_id || receipt.rootId !== operation.root_id ||
        receipt.remoteOutcome !== operation.remote_outcome || receipt.evidenceHash !== operation.evidence_hash ||
        typeof receipt.evidenceHash !== 'string' || !HEX_256.test(receipt.evidenceHash) ||
        (receipt.requestHash !== undefined && receipt.requestHash !== operation.settlement_hash) ||
        typeof receipt.withinCeilings !== 'boolean' || typeof receipt.ceilingExceeded !== 'boolean') {
      throw new ResourceAccountingCorruptionError('Settlement receipt and durable accounting row disagree');
    }
  }

  private validateObservedEvidence(operation: OperationRow, observed: ResourceUsage | null): void {
    if (!observed) return;
    if (!operation.cancellation_json || !operation.cancellation_hash) {
      throw new ResourceAccountingCorruptionError('Observed usage has no authenticated cancellation receipt');
    }
    const cancellation = jsonParse<OperationCancellationReceipt>(operation.cancellation_json);
    const cancellationHash = hashInput({
      observed: cancellation.observed,
      evidenceHash: cancellation.evidenceHash,
      remoteOutcome: cancellation.remoteOutcome,
    });
    if (cancellation.operationId !== operation.operation_id || cancellation.rootId !== operation.root_id ||
        cancellation.terminal || cancellation.remoteOutcome === 'none' || cancellation.remoteOutcome === 'completed' ||
        canonical(cancellation.observed) !== canonical(observed) ||
        (cancellation.requestHash === undefined ? cancellationHash !== operation.cancellation_hash : cancellation.requestHash !== operation.cancellation_hash) ||
        (operation.state !== 'settled' && operation.evidence_hash !== cancellation.evidenceHash)) {
      throw new ResourceAccountingCorruptionError('Observed usage and authenticated cancellation receipt disagree');
    }
  }

  private validateActualIncludesObserved(actual: ResourceUsage, observed: ResourceUsage | null, stored = false): void {
    if (observed && (actual.inputTokens < observed.inputTokens || actual.outputTokens < observed.outputTokens ||
      actual.costMicros < observed.costMicros || actual.requests < observed.requests || actual.bytes < observed.bytes)) {
      if (stored) throw new ResourceAccountingCorruptionError('Final actual usage must include all previously observed abort usage');
      throw new ResourceConflictError('Final actual usage must include all previously observed abort usage');
    }
  }

  private validateProviderTelemetryLatch(
    operation: OperationRow,
    receipt: SettlementReceipt,
    storedActual: ResourceUsage,
    observed: ResourceUsage | null,
  ): ValidatedSettlementRow | null {
    const rows = this.db.prepare(`SELECT operation_id,root_id,owner_id,evidence_hash,data_json FROM events
      WHERE operation_id=? AND kind='provider_telemetry_invalidated' ORDER BY sequence`)
      .all(operation.operation_id) as unknown as Array<{
      operation_id: string | null;
      root_id: string;
      owner_id: string;
      evidence_hash: string | null;
      data_json: string;
    }>;
    if (rows.length === 0) {
      if (receipt.invalidation !== undefined) {
        throw new ResourceAccountingCorruptionError('Latched settlement is missing its invalidation marker');
      }
      return null;
    }
    if (rows.length !== 1) throw new ResourceAccountingCorruptionError('Duplicate provider telemetry invalidation markers');
    const row = rows[0]!;
    const marker = jsonParse<ProviderTelemetryInvalidationMarker>(row.data_json);
    if (row.operation_id !== operation.operation_id || row.root_id !== operation.root_id ||
        row.owner_id !== operation.owner_id || row.evidence_hash !== this.providerTelemetryInvalidationHash(marker) ||
        marker.kind !== 'provider_telemetry_invalidated' || marker.version !== 1 ||
        marker.operationId !== operation.operation_id || marker.rootId !== operation.root_id ||
        marker.settlementHash !== operation.settlement_hash ||
        typeof marker.reason !== 'string' || !marker.reason.trim() || marker.reason.length > 500 ||
        !marker.originalReceipt || marker.originalReceipt.invalidation !== undefined ||
        operation.state !== 'settled' || operation.remote_outcome === 'none') {
      throw new ResourceAccountingCorruptionError('Provider telemetry invalidation marker is not bound to the settled row');
    }
    const originalReceipt = marker.originalReceipt;
    this.validateSettlementReceiptIdentity(originalReceipt, operation);
    const requestActual = usage(marker.requestActual);
    const originalActual = usage(originalReceipt.actual);
    const markerObserved = marker.observed === null ? null : usage(marker.observed);
    if (canonical(markerObserved) !== canonical(observed) ||
        hashInput({ actual: requestActual, evidenceHash: originalReceipt.evidenceHash, remoteOutcome: originalReceipt.remoteOutcome }) !== operation.settlement_hash ||
        canonical(this.conservativeUsage(requestActual, markerObserved, originalReceipt.remoteOutcome)) !== canonical(originalActual)) {
      throw new ResourceAccountingCorruptionError('Provider telemetry invalidation does not authenticate the original request');
    }
    const latchedActual = this.latchedProviderTelemetryUsage(originalActual);
    const expectedReceipt = this.receiptWithProviderTelemetryLatch(marker);
    if (canonical(receipt) !== canonical(expectedReceipt) || canonical(storedActual) !== canonical(latchedActual)) {
      throw new ResourceAccountingCorruptionError('Provider telemetry latch and durable receipt disagree');
    }
    return { receipt, originalReceipt, originalActual, requestActual, observed, marker };
  }

  /** Validate one settled row and, when present, its authenticated late latch. */
  private validateSettlementRow(operation: OperationRow, requested?: SettlementInput): ValidatedSettlementRow {
    if (operation.state !== 'settled' || !operation.settlement_json || !operation.settlement_hash || !operation.actual_json) {
      throw new ResourceAccountingCorruptionError('Settlement receipt and durable accounting row disagree');
    }
    const receipt = jsonParse<SettlementReceipt>(operation.settlement_json);
    const storedActual = decodeUsage(operation.actual_json);
    if (!storedActual) throw new ResourceAccountingCorruptionError('Settlement is missing durable actual usage');
    this.validateSettlementReceiptIdentity(receipt, operation);
    const observed = decodeUsage(operation.observed_json);
    this.validateObservedEvidence(operation, observed);
    const latched = this.validateProviderTelemetryLatch(operation, receipt, storedActual, observed);
    const originalReceipt = latched?.originalReceipt ?? receipt;
    const originalActual = latched?.originalActual ?? storedActual;
    const requestActual = latched?.requestActual ?? requested?.actual ?? storedActual;
    if (requested) {
      const requestedHash = hashInput({
        actual: usage(requested.actual), evidenceHash: evidence(requested.evidenceHash), remoteOutcome: requested.remoteOutcome,
      });
      if (operation.settlement_hash !== requestedHash || requested.evidenceHash !== receipt.evidenceHash ||
          requested.remoteOutcome !== receipt.remoteOutcome ||
          (latched && canonical(usage(requested.actual)) !== canonical(requestActual))) {
        throw new ResourceConflictError('Operation ID was already settled with different actual usage or evidence');
      }
    }
    if (!latched && !this.authenticateSettlementRequest(receipt, operation, observed)) {
      throw new ResourceAccountingCorruptionError('Settlement receipt and durable accounting row disagree');
    }
    this.validateActualIncludesObserved(originalActual, observed, true);
    this.validateStoredFinalUsage(originalActual, usage(requestActual), observed, originalReceipt.remoteOutcome);
    this.assertNoRemoteUsage(originalActual, observed, originalReceipt.remoteOutcome, this.priorRemoteOutcome(operation), true);
    return {
      receipt, originalReceipt, originalActual, requestActual: usage(requestActual), observed,
      ...(latched?.marker ? { marker: latched.marker } : {}),
    };
  }

  private validateRootProviderTelemetryLatches(rootId: string): void {
    const markers = this.db.prepare(`SELECT e.operation_id,e.root_id,e.owner_id FROM events e
      LEFT JOIN operations o ON o.operation_id=e.operation_id
      WHERE e.kind='provider_telemetry_invalidated' AND (e.root_id=? OR o.root_id=?)
      ORDER BY e.sequence`).all(rootId, rootId) as unknown as Array<{
      operation_id: string | null;
      root_id: string;
      owner_id: string;
    }>;
    for (const marker of markers) {
      if (!marker.operation_id || marker.root_id !== rootId) {
        throw new ResourceAccountingCorruptionError('Provider telemetry invalidation marker has no operation binding');
      }
      const operation = this.db.prepare('SELECT * FROM operations WHERE operation_id=?').get(marker.operation_id) as unknown as OperationRow | undefined;
      if (!operation || operation.root_id !== rootId || marker.owner_id !== operation.owner_id) {
        throw new ResourceAccountingCorruptionError('Provider telemetry invalidation marker is cross-root or dangling');
      }
    }
    const rows = this.db.prepare('SELECT * FROM operations WHERE root_id=?').all(rootId) as unknown as OperationRow[];
    for (const operation of rows) {
      const marker = markers.some((item) => item.operation_id === operation.operation_id);
      if (operation.state === 'settled' || operation.settlement_json || operation.settlement_hash || marker) {
        this.validateSettlementRow(operation);
      }
    }
  }

  private accounting(rootId: string): { settled: ResourceUsage; outstanding: ResourceUsage; projected: ResourceUsage } {
    const rows = this.db.prepare('SELECT state,estimate_json,actual_json,observed_json FROM operations WHERE root_id=?').all(rootId) as unknown as Array<{
      state: OperationSnapshot['state']; estimate_json: string | null; actual_json: string | null; observed_json: string | null;
    }>;
    let settled = zeroUsage();
    let outstanding = zeroUsage();
    for (const row of rows) {
      if (row.state === 'settled' || row.state === 'cancelled') {
        settled = addUsage(settled, decodeUsage(row.actual_json) ?? zeroUsage());
      } else if (row.state === 'reserved' || row.state === 'abort_requested' || row.state === 'interrupted') {
        const estimate = decodeUsage(row.estimate_json) ?? zeroUsage();
        const observed = decodeUsage(row.observed_json);
        // Observed abort usage replaces, rather than adds to, the estimate for
        // conservation. If more was sent than estimated, the excess still
        // constrains admission; final actual settlement replaces both.
        outstanding = addUsage(outstanding, observed ? maxUsage(estimate, observed) : estimate);
      }
    }
    return { settled, outstanding, projected: addUsage(settled, outstanding) };
  }

  private ceilingState(
    projected: ResourceUsage,
    rootLimits: ResourceLimits,
    finalBytes?: CostConfidence | 'unlabelled',
  ): { withinCeilings: boolean; ceilingExceeded: boolean } {
    const ceilingExceeded = exceeds(projected, rootLimits);
    const confidenceBlocked = projected.costConfidence !== 'known' || projected.byteConfidence === 'unknown' ||
      finalBytes === 'unknown' || (this.strictFinalUsageConfidence && finalBytes === 'unlabelled');
    return { withinCeilings: !ceilingExceeded && !confidenceBlocked, ceilingExceeded };
  }

  private conservativeUsage(
    requested: ResourceUsage,
    observed: ResourceUsage | null,
    remoteOutcome: RemoteOutcome,
  ): ResourceUsage {
    const unknownBytes = requested.byteConfidence === 'unknown' || observed?.byteConfidence === 'unknown' ||
      (this.strictFinalUsageConfidence && remoteOutcome !== 'none' &&
        (requested.byteConfidence === undefined ||
          (observed !== null && observed.byteConfidence === undefined)));
    return {
      ...requested,
      costConfidence: requested.costConfidence === 'unknown' || observed?.costConfidence === 'unknown' ? 'unknown' : 'known',
      ...(unknownBytes ? { byteConfidence: 'unknown' as const }
        : requested.byteConfidence === undefined ? {} : { byteConfidence: requested.byteConfidence }),
    };
  }

  private authenticateSettlementRequest(
    receipt: SettlementReceipt,
    operation: OperationRow,
    observed: ResourceUsage | null,
  ): boolean {
    if (receipt.requestHash !== undefined && receipt.requestHash !== operation.settlement_hash) return false;
    const storedActual = decodeUsage(operation.actual_json);
    if (!storedActual || canonical(receipt.actual) !== canonical(storedActual)) return false;
    // Legacy receipts did not carry requestHash and may store a conservatively
    // latched actual rather than the originally hashed request. Try every
    // original confidence label, requiring BOTH the original hash and the
    // conservative transformation to reproduce the durable actual.
    for (const costConfidence of ['known', 'unknown'] as const) {
      for (const byteConfidence of [undefined, 'known', 'unknown'] as const) {
        const candidate: ResourceUsage = {
          ...storedActual,
          costConfidence,
          ...(byteConfidence === undefined ? {} : { byteConfidence }),
        };
        if (byteConfidence === undefined) delete candidate.byteConfidence;
        if (hashInput({
          actual: candidate,
          evidenceHash: receipt.evidenceHash,
          remoteOutcome: receipt.remoteOutcome,
        }) !== operation.settlement_hash) continue;
        if (canonical(this.conservativeUsage(candidate, observed, receipt.remoteOutcome)) === canonical(storedActual)) {
          return true;
        }
      }
    }
    return false;
  }

  private validateStoredFinalUsage(
    actual: ResourceUsage,
    requested: ResourceUsage,
    observed: ResourceUsage | null,
    remoteOutcome: RemoteOutcome,
  ): void {
    if (observed?.costConfidence === 'unknown' && actual.costConfidence !== 'unknown') {
      throw new ResourceAccountingCorruptionError('Settled cost confidence conflicts with unknown abort evidence');
    }
    if (observed?.byteConfidence === 'unknown' && actual.byteConfidence !== 'unknown') {
      throw new ResourceAccountingCorruptionError('Settled byte confidence conflicts with unknown abort evidence');
    }
    if (!this.strictFinalUsageConfidence || remoteOutcome === 'none') return;
    // A legacy row cannot become exact merely by being replayed under a
    // strict production owner. Unknown latched actuals remain valid evidence.
    if (actual.byteConfidence === undefined ||
        (actual.byteConfidence === 'known' &&
          (requested.byteConfidence === undefined || (observed !== null && observed.byteConfidence === undefined)))) {
      throw new ResourceAccountingCorruptionError('Explicit final byte confidence is required for remote usage');
    }
  }

  private priorRemoteOutcome(operation: OperationRow): RemoteOutcome | null {
    if (operation.cancellation_json) {
      try {
        return jsonParse<OperationCancellationReceipt>(operation.cancellation_json).remoteOutcome;
      } catch {
        return 'unknown';
      }
    }
    return operation.remote_outcome;
  }

  private assertNoRemoteUsage(
    actual: ResourceUsage,
    observed: ResourceUsage | null,
    remoteOutcome: RemoteOutcome,
    priorOutcome?: RemoteOutcome | null,
    stored = false,
  ): void {
    if (remoteOutcome !== 'none') return;
    const zero = actual.inputTokens === 0n && actual.outputTokens === 0n && actual.costMicros === 0n &&
      actual.requests === 0n && actual.bytes === 0n;
    const known = actual.costConfidence === 'known' &&
      (actual.byteConfidence === 'known' || (!this.strictFinalUsageConfidence && actual.byteConfidence === undefined));
    const contradicted = observed !== null && (
      observed.inputTokens !== 0n || observed.outputTokens !== 0n || observed.costMicros !== 0n ||
      observed.requests !== 0n || observed.bytes !== 0n || observed.costConfidence !== 'known' ||
      observed.byteConfidence === 'unknown' ||
      (this.strictFinalUsageConfidence && observed.byteConfidence !== 'known')
    );
    const priorContradiction = priorOutcome !== undefined && priorOutcome !== null && priorOutcome !== 'none';
    if (!zero || !known || contradicted || priorContradiction) {
      if (stored) throw new ResourceAccountingCorruptionError("Remote outcome 'none' requires zero known usage and no contrary abort evidence");
      throw new ResourceConflictError("Remote outcome 'none' requires zero known usage and no contrary abort evidence");
    }
  }

  private finalByteConfidence(rootId: string): CostConfidence | 'unlabelled' | undefined {
    const rows = this.db.prepare('SELECT state,remote_outcome,actual_json,observed_json FROM operations WHERE root_id=?').all(rootId) as unknown as Array<{
      state: OperationSnapshot['state']; remote_outcome: RemoteOutcome | null; actual_json: string | null; observed_json: string | null;
    }>;
    let result: CostConfidence | 'unlabelled' | undefined;
    const include = (value: ResourceUsage | null): void => {
      if (!value) return;
      const confidence = value.byteConfidence === undefined ? 'unlabelled' : value.byteConfidence;
      if (confidence === 'unknown' || result === 'unknown') result = 'unknown';
      else if (confidence === 'unlabelled' || result === 'unlabelled') result = 'unlabelled';
      else result = 'known';
    };
    for (const row of rows) {
      // Proven no-socket/zero outcomes carry no remote byte evidence. Never
      // use admission estimates as a substitute for final transport evidence.
      if ((row.state === 'settled' || row.state === 'cancelled') && row.remote_outcome === 'none') continue;
      if (row.state === 'settled' || row.state === 'cancelled') {
        include(decodeUsage(row.actual_json));
        include(decodeUsage(row.observed_json));
      } else if (['reserved', 'abort_requested', 'interrupted'].includes(row.state)) {
        include(decodeUsage(row.observed_json));
      }
    }
    return result;
  }

  private rootAccountingState(rootId: string, projected?: ResourceUsage): {
    ceilings: { withinCeilings: boolean; ceilingExceeded: boolean };
    quarantineReason: string | null;
  } {
    const root = this.db.prepare('SELECT * FROM roots WHERE root_id=?').get(rootId) as unknown as RootRow;
    const usage = projected ?? this.accounting(rootId).projected;
    const finalBytes = this.finalByteConfidence(rootId);
    const ceilings = this.ceilingState(usage, decodeLimits(root.limits_json), finalBytes);
    const quarantineReason = ceilings.withinCeilings ? null : ceilings.ceilingExceeded ? 'ceiling_exceeded_by_actual_usage'
      : finalBytes === 'unknown' || (this.strictFinalUsageConfidence && finalBytes === 'unlabelled') || usage.byteConfidence === 'unknown'
        ? 'actual_bytes_unknown' : 'actual_cost_unknown';
    return { ceilings, quarantineReason };
  }

  private reassertRootQuarantine(rootId: string): void {
    try {
      const { quarantineReason } = this.rootAccountingState(rootId);
      if (quarantineReason) {
        this.db.prepare('UPDATE roots SET quarantine_reason=COALESCE(quarantine_reason,?) WHERE root_id=?').run(quarantineReason, rootId);
      }
    } catch (error) {
      // Structural evidence corruption is more specific than an earlier
      // conservative usage quarantine and must not be hidden by COALESCE.
      this.db.prepare("UPDATE roots SET quarantine_reason='invalid_accounting' WHERE root_id=?").run(rootId);
      throw error;
    }
  }

  private validateParent(rootId: string, input: ReserveInput): void {
    if (input.depth === 0) {
      if (input.parentOperationId !== undefined) fail('invalid_parent', 'Depth zero cannot have a parent operation');
      return;
    }
    if (!input.parentOperationId) fail('invalid_parent', 'Positive depth requires a parent operation');
    const parent = this.db.prepare('SELECT * FROM operations WHERE operation_id=?').get(input.parentOperationId) as unknown as OperationRow | undefined;
    if (!parent || parent.root_id !== rootId) fail('invalid_parent', 'Parent must belong to the same immutable root');
    if (parent.kind !== 'delegation' || parent.depth + 1 !== input.depth || parent.state !== 'reserved') {
      fail('invalid_parent', 'Parent must be an admitted delegation at the preceding depth');
    }
  }

  private validateDelegation(root: RootRow, input: ReserveInput): void {
    if (input.depth > root.max_depth) fail('depth_exceeded', 'Operation exceeds the hard delegation depth cap');
    if (input.kind === 'delegation') {
      if (!root.allow_delegation || input.role !== 'thinker') {
        fail('delegation_denied', 'Black-box non-delegation policy denies this role before job creation');
      }
      if (input.depth + 1 > root.max_depth) fail('depth_exceeded', 'Delegation would exceed the hard depth cap');
    }
  }

  reserve(lease: OperationLease, input: ReserveInput): ReservationReceipt {
    const requestHash = evidence(input.requestHash, 'request hash');
    const estimate = usage(input.estimate);
    validateRole(input.role);
    validateKind(input.kind);
    validateDepth(input.depth);
    const reservationHash = hashInput({ parentOperationId: input.parentOperationId ?? null, role: input.role, depth: input.depth, kind: input.kind, estimate, requestHash });
    let authenticatedRootId: string | undefined;

    try {
      return this.transaction(() => {
        const operation = this.operationRow(lease);
        authenticatedRootId = operation.root_id;
        // Admission must not trust accounting while a durable marker or its
        // bound settlement is inconsistent, even if quarantine was cleared.
        this.validateRootProviderTelemetryLatches(operation.root_id);
        if (operation.reservation_json && operation.reservation_hash) {
          if (operation.reservation_hash !== reservationHash) {
            throw new ResourceConflictError('Operation ID was already reserved with a different request');
          }
          const original = jsonParse<ReservationReceipt>(operation.reservation_json);
          // The operation lease was verified above; replay still rechecks current
          // root admission before allowing the host to dispatch.
          const actualRoot = this.db.prepare('SELECT * FROM roots WHERE root_id=?').get(operation.root_id) as unknown as RootRow;
          const blockingReason = actualRoot.status === 'cancelled' ? 'root_cancelled' : actualRoot.quarantine_reason ? 'root_quarantined' :
            operation.state === 'reserved' ? null : 'operation_no_longer_admitted';
          if (!blockingReason) return original;
          return { ...original, dispatchAllowed: false, previouslyAdmitted: true, blockingReason };
        }
        if (operation.state !== 'issued') fail('operation_not_issued', 'Only a newly host-issued operation can be reserved');
        const root = this.db.prepare('SELECT * FROM roots WHERE root_id=?').get(operation.root_id) as unknown as RootRow;
        this.requireActiveRoot(root);
        this.validateParent(operation.root_id, input);
        this.validateDelegation(root, input);
        if (estimate.costConfidence === 'unknown') fail('unknown_cost', 'Unknown cost cannot prove a finite root ceiling');
        if (estimate.byteConfidence === 'unknown') fail('unknown_bytes', 'Unknown bytes are a lower bound and cannot prove admission');
        const rootLimits = decodeLimits(root.limits_json);
        const current = this.accounting(operation.root_id);
        const projected = addUsage(current.projected, estimate);
        if (exceeds(projected, rootLimits)) fail('root_exhausted', 'Reservation would exceed an immutable root budget ceiling');

        const admittedAt = this.now();
        const receipt: ReservationReceipt = {
          reservationId: `rsv_${randomBytes(16).toString('hex')}`,
          operationId: operation.operation_id,
          rootId: operation.root_id,
          estimate,
          admittedAt,
          dispatchAllowed: true,
        };
        this.db.prepare(`UPDATE operations SET parent_operation_id=?,role=?,depth=?,kind=?,request_hash=?,estimate_json=?,
          state='reserved',reservation_hash=?,reservation_json=?,updated_at=? WHERE operation_id=? AND state='issued'`).run(
          input.parentOperationId ?? null, input.role, input.depth, input.kind, requestHash, jsonStringify(estimate),
          reservationHash, jsonStringify(receipt), admittedAt, operation.operation_id,
        );
        this.event(operation.root_id, operation.operation_id, operation.owner_id, 'reserved', requestHash, {
          parentOperationId: input.parentOperationId ?? null, role: input.role, depth: input.depth, kind: input.kind, estimate,
        });
        return receipt;
      });
    } catch (error) {
      if (authenticatedRootId && error instanceof ResourceAccountingCorruptionError) {
        this.failAfterRollback(authenticatedRootId, true, error);
      }
      throw error;
    }
  }

  settle(lease: OperationLease, input: SettlementInput): SettlementReceipt {
    const requestedActual = usage(input.actual);
    const evidenceHash = evidence(input.evidenceHash);
    if (!['none', 'aborted', 'unknown', 'completed'].includes(input.remoteOutcome)) fail('invalid_remote_outcome', 'Unknown remote outcome');
    // The original request is the idempotency key. The stored actual may be
    // more conservative than that request when abort evidence was unknown.
    const settlementHash = hashInput({ actual: requestedActual, evidenceHash, remoteOutcome: input.remoteOutcome });
    let replayValidation = false;
    let mutationAttempted = false;
    let authenticatedRootId: string | undefined;

    try {
      return this.transaction(() => {
        const operation = this.operationRow(lease);
        authenticatedRootId = operation.root_id;
        const observed = decodeUsage(operation.observed_json);
        const priorOutcome = this.priorRemoteOutcome(operation);
        const hasSettlementArtifact = operation.settlement_json !== null || operation.settlement_hash !== null;
        if (hasSettlementArtifact || operation.state === 'settled') {
          replayValidation = true;
          if (!operation.settlement_json || !operation.settlement_hash || operation.state !== 'settled') {
            throw new ResourceAccountingCorruptionError('Settlement receipt and durable accounting row disagree');
          }
        }
        if (operation.settlement_json && operation.settlement_hash) {
          replayValidation = true;
          if (operation.settlement_hash !== settlementHash) {
            throw new ResourceConflictError('Operation ID was already settled with different actual usage or evidence');
          }
          const validated = this.validateSettlementRow(operation, input);
          // Healing a missing legacy quarantine is part of replay validation,
          // not a reason to return an apparently healthy historical receipt.
          this.reassertRootQuarantine(operation.root_id);
          return validated.receipt;
        }

        if (operation.state === 'cancelled') throw new ResourceConflictError('A terminally cancelled operation cannot later settle');
        if (!['reserved', 'abort_requested', 'interrupted'].includes(operation.state) || !operation.reservation_json) {
          fail('operation_not_admitted', 'Only an admitted operation can settle resource usage');
        }
        this.validateObservedEvidence(operation, observed);
        const actual = this.conservativeUsage(requestedActual, observed, input.remoteOutcome);
        this.assertNoRemoteUsage(actual, observed, input.remoteOutcome, priorOutcome);
        this.validateActualIncludesObserved(actual, observed);
        const settledAt = this.now();
        mutationAttempted = true;
        this.db.prepare(`UPDATE operations SET actual_json=?,observed_json=?,state='settled',remote_outcome=?,evidence_hash=?,
          settlement_hash=?,settlement_json=NULL,updated_at=? WHERE operation_id=?`).run(
          jsonStringify(actual), operation.observed_json, input.remoteOutcome, evidenceHash, settlementHash, settledAt, operation.operation_id,
        );
        const state = this.rootAccountingState(operation.root_id);
        if (state.quarantineReason) {
          this.db.prepare('UPDATE roots SET quarantine_reason=COALESCE(quarantine_reason,?) WHERE root_id=?')
            .run(state.quarantineReason, operation.root_id);
        }
        const receipt: SettlementReceipt = {
          settlementId: `set_${randomBytes(16).toString('hex')}`,
          operationId: operation.operation_id,
          rootId: operation.root_id,
          actual,
          evidenceHash,
          remoteOutcome: input.remoteOutcome,
          settledAt,
          ...state.ceilings,
          requestHash: settlementHash,
        };
        this.db.prepare('UPDATE operations SET settlement_json=? WHERE operation_id=?').run(jsonStringify(receipt), operation.operation_id);
        this.event(operation.root_id, operation.operation_id, operation.owner_id, 'settled', evidenceHash, {
          actual, remoteOutcome: input.remoteOutcome, ...state.ceilings,
        });
        this.validateRootProviderTelemetryLatches(operation.root_id);
        return receipt;
      });
    } catch (error) {
      if (authenticatedRootId) this.failAfterRollback(authenticatedRootId, replayValidation || mutationAttempted, error);
      throw error;
    }
  }

  /** Atomically latch late transport uncertainty without changing the original request hash. */
  invalidateProviderTelemetry(lease: OperationLease, input: ProviderTelemetryInvalidationInput): SettlementReceipt {
    const requestedActual = usage(input.actual);
    const evidenceHash = evidence(input.evidenceHash);
    if (!['none', 'aborted', 'unknown', 'completed'].includes(input.remoteOutcome)) fail('invalid_remote_outcome', 'Unknown remote outcome');
    if (input.remoteOutcome === 'none') throw new ResourceConflictError('No-socket settlements cannot be invalidated as remote usage');
    if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 500) {
      fail('invalid_invalidation', 'Invalidation reason must be 1-500 characters');
    }
    const settlementHash = hashInput({ actual: requestedActual, evidenceHash, remoteOutcome: input.remoteOutcome });
    let authenticatedRootId: string | undefined;
    try {
      return this.transaction(() => {
        const operation = this.operationRow(lease);
        authenticatedRootId = operation.root_id;
        if (operation.settlement_hash !== settlementHash) {
          throw new ResourceConflictError('Late telemetry invalidation does not match the original settlement request');
        }
        const validated = this.validateSettlementRow(operation, input);
        if (validated.marker) {
          if (validated.marker.reason !== input.reason) {
            throw new ResourceAccountingCorruptionError('Late telemetry invalidation conflicts with durable evidence');
          }
          this.reassertRootQuarantine(operation.root_id);
          return validated.receipt;
        }
        const marker: ProviderTelemetryInvalidationMarker = {
          kind: 'provider_telemetry_invalidated', version: 1,
          operationId: operation.operation_id, rootId: operation.root_id,
          settlementHash, reason: input.reason,
          requestActual: validated.requestActual ?? requestedActual,
          observed: validated.observed,
          originalReceipt: validated.originalReceipt,
        };
        const latchedReceipt = this.receiptWithProviderTelemetryLatch(marker);
        const latchedActual = this.latchedProviderTelemetryUsage(validated.originalActual);
        this.event(operation.root_id, operation.operation_id, operation.owner_id,
          'provider_telemetry_invalidated', this.providerTelemetryInvalidationHash(marker), marker);
        this.db.prepare('UPDATE operations SET actual_json=?,settlement_json=?,updated_at=? WHERE operation_id=?')
          .run(jsonStringify(latchedActual), jsonStringify(latchedReceipt), this.now(), operation.operation_id);
        const state = this.rootAccountingState(operation.root_id);
        this.db.prepare('UPDATE roots SET quarantine_reason=COALESCE(quarantine_reason,?) WHERE root_id=?')
          .run(state.quarantineReason ?? 'actual_bytes_unknown', operation.root_id);
        return this.validateSettlementRow(this.operationRow(lease), input).receipt;
      });
    } catch (error) {
      if (authenticatedRootId) this.failAfterRollback(authenticatedRootId, true, error);
      throw error;
    }
  }

  cancel(lease: OperationLease, input: CancelOperationInput): OperationCancellationReceipt {
    const observed = usage(input.observed);
    const evidenceHash = evidence(input.evidenceHash);
    if (!['none', 'aborted', 'unknown', 'completed'].includes(input.remoteOutcome)) fail('invalid_remote_outcome', 'Unknown remote outcome');
    const cancellationHash = hashInput({ observed, evidenceHash, remoteOutcome: input.remoteOutcome });
    let replayValidation = false;
    let mutationAttempted = false;
    let authenticatedRootId: string | undefined;

    try {
      return this.transaction(() => {
        const operation = this.operationRow(lease);
        authenticatedRootId = operation.root_id;
        const hasCancellationArtifact = operation.cancellation_json !== null || operation.cancellation_hash !== null;
        const root = this.db.prepare('SELECT status,cancellation_json,cancellation_hash FROM roots WHERE root_id=?').get(operation.root_id) as unknown as {
          status: string;
          cancellation_json: string | null;
          cancellation_hash: string | null;
        };
        const rootCancelled = root.status === 'cancelled' || root.cancellation_json !== null || root.cancellation_hash !== null;
        if (hasCancellationArtifact || (operation.state === 'cancelled' && !rootCancelled)) {
          replayValidation = true;
          if (!operation.cancellation_json || !operation.cancellation_hash) {
            throw new ResourceAccountingCorruptionError('Cancellation receipt and durable accounting row disagree');
          }
        }
        if (operation.cancellation_json && operation.cancellation_hash) {
          replayValidation = true;
          if (operation.cancellation_hash !== cancellationHash) {
            throw new ResourceConflictError('Operation ID was already cancelled with different evidence');
          }
          const existing = jsonParse<OperationCancellationReceipt>(operation.cancellation_json);
          const storedObserved = decodeUsage(operation.observed_json);
          const storedActual = decodeUsage(operation.actual_json);
          if (!storedObserved || existing.operationId !== operation.operation_id || existing.rootId !== operation.root_id ||
              existing.evidenceHash !== evidenceHash || existing.remoteOutcome !== input.remoteOutcome ||
              canonical(existing.observed) !== canonical(storedObserved) ||
              (existing.requestHash === undefined
                ? hashInput({ observed: existing.observed, evidenceHash: existing.evidenceHash, remoteOutcome: existing.remoteOutcome }) !== operation.cancellation_hash
                : existing.requestHash !== operation.cancellation_hash)) {
            throw new ResourceAccountingCorruptionError('Cancellation receipt and durable accounting row disagree');
          }
          if (existing.terminal) {
            if (operation.evidence_hash !== existing.evidenceHash) {
              throw new ResourceAccountingCorruptionError('Terminal cancellation evidence is not bound to the operation');
            }
            if (operation.state !== 'cancelled' || !storedActual ||
                canonical(storedActual) !== canonical(storedObserved) || existing.remoteOutcome !== 'none' ||
                operation.remote_outcome !== 'none') {
              throw new ResourceAccountingCorruptionError('Terminal cancellation receipt and durable accounting row disagree');
            }
            this.assertNoRemoteUsage(storedActual, storedObserved, existing.remoteOutcome, undefined, true);
          } else if (!existing.terminal && (existing.remoteOutcome === 'none' || existing.remoteOutcome === 'completed')) {
            throw new ResourceAccountingCorruptionError('Nonterminal cancellation receipt has a terminal remote outcome');
          } else if (operation.state === 'abort_requested') {
            if (operation.evidence_hash !== existing.evidenceHash) {
              throw new ResourceAccountingCorruptionError('Abort evidence is not bound to the operation');
            }
            if (existing.remoteOutcome !== operation.remote_outcome) {
              throw new ResourceAccountingCorruptionError('Nonterminal cancellation receipt and durable accounting row disagree');
            }
          } else if (operation.state === 'settled' && operation.settlement_json && operation.settlement_hash) {
            // A nonterminal abort record is historical evidence, not the
            // operation's current state. Validate the complete settlement and
            // any authenticated late latch before replaying the abort receipt.
            const validated = this.validateSettlementRow(operation);
            const actual = validated.originalActual;
            this.validateActualIncludesObserved(actual, storedObserved, true);
            if ((storedObserved.costConfidence === 'unknown' && actual.costConfidence !== 'unknown') ||
                (storedObserved.byteConfidence === 'unknown' && actual.byteConfidence !== 'unknown')) {
              throw new ResourceAccountingCorruptionError('Late settlement upgraded unknown abort confidence');
            }
          } else {
            throw new ResourceAccountingCorruptionError('Cancellation receipt and durable accounting row disagree');
          }
          this.reassertRootQuarantine(operation.root_id);
          return existing;
        }

        if (operation.state === 'settled' || operation.state === 'cancelled') {
          throw new ResourceConflictError('Settled or terminally cancelled operations cannot be cancelled again');
        }
        const terminal = input.remoteOutcome === 'none';
        if (terminal) {
          this.assertNoRemoteUsage(observed, observed, input.remoteOutcome, this.priorRemoteOutcome(operation));
        } else if (operation.state === 'issued' || !operation.reservation_json) {
          fail('operation_not_admitted', 'An issued but unadmitted operation has no remote operation to abort');
        }
        if (input.remoteOutcome === 'completed') fail('invalid_cancellation', 'Completed operations must settle rather than cancel');

        const cancelledAt = this.now();
        const unknownRemoteSideEffects = !terminal;
        const receipt: OperationCancellationReceipt = {
          cancellationId: `cxl_${randomBytes(16).toString('hex')}`,
          operationId: operation.operation_id,
          rootId: operation.root_id,
          observed,
          evidenceHash,
          remoteOutcome: input.remoteOutcome,
          cancelledAt,
          terminal,
          unknownRemoteSideEffects,
          requestHash: cancellationHash,
        };
        mutationAttempted = true;
        if (terminal) {
          this.db.prepare(`UPDATE operations SET actual_json=?,observed_json=?,state='cancelled',remote_outcome='none',evidence_hash=?,
            cancellation_hash=?,cancellation_json=?,updated_at=? WHERE operation_id=?`).run(
            jsonStringify(observed), jsonStringify(observed), evidenceHash, cancellationHash, jsonStringify(receipt), cancelledAt, operation.operation_id,
          );
        } else {
          // Deliberately nonterminal: keep the full estimate outstanding and do
          // not add observed usage yet. Final actual settlement must include it.
          this.db.prepare(`UPDATE operations SET observed_json=?,state='abort_requested',remote_outcome=?,evidence_hash=?,
            cancellation_hash=?,cancellation_json=?,updated_at=? WHERE operation_id=?`).run(
            jsonStringify(observed), input.remoteOutcome, evidenceHash, cancellationHash, jsonStringify(receipt), cancelledAt, operation.operation_id,
          );
        }
        this.event(operation.root_id, operation.operation_id, operation.owner_id, terminal ? 'cancelled' : 'abort_recorded', evidenceHash, {
          observed, remoteOutcome: input.remoteOutcome, terminal, unknownRemoteSideEffects,
        });
        return receipt;
      });
    } catch (error) {
      if (authenticatedRootId) this.failAfterRollback(authenticatedRootId, replayValidation || mutationAttempted, error);
      throw error;
    }
  }

  cancelRoot(root: RootHandle, input: CancelRootInput): RootCancellationReceipt {
    const evidenceHash = evidence(input.evidenceHash);
    if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 500) {
      fail('invalid_cancellation', 'Cancellation reason must be 1-500 characters');
    }
    const cancellationHash = hashInput({ reason: input.reason, evidenceHash });
    return this.transaction(() => {
      const rootRow = this.rootRow(root);
      if (rootRow.cancellation_json && rootRow.cancellation_hash) {
        if (rootRow.cancellation_hash !== cancellationHash) {
          throw new ResourceConflictError('Root was already cancelled with a different reason or evidence');
        }
        return jsonParse<RootCancellationReceipt>(rootRow.cancellation_json);
      }
      const cancelledAt = this.now();
      const active = this.db.prepare(`SELECT * FROM operations WHERE root_id=? AND state IN ('issued','reserved','abort_requested','interrupted')
        ORDER BY operation_id`).all(root.rootId) as unknown as OperationRow[];
      const abortOperationIds: string[] = [];
      for (const operation of active) {
        if (operation.state === 'issued') {
          const zero = zeroUsage();
          this.db.prepare(`UPDATE operations SET actual_json=?,observed_json=?,state='cancelled',remote_outcome='none',updated_at=?
            WHERE operation_id=?`).run(jsonStringify(zero), jsonStringify(zero), cancelledAt, operation.operation_id);
        } else {
          abortOperationIds.push(operation.operation_id);
          this.db.prepare(`UPDATE operations SET state=CASE WHEN state='interrupted' THEN 'interrupted' ELSE 'abort_requested' END,
            remote_outcome='unknown',updated_at=? WHERE operation_id=?`).run(cancelledAt, operation.operation_id);
        }
        this.event(root.rootId, operation.operation_id, operation.owner_id, 'root_cancellation', evidenceHash, {
          reason: input.reason, previousState: operation.state, remoteOutcome: operation.state === 'issued' ? 'none' : 'unknown',
        });
      }
      const receipt: RootCancellationReceipt = {
        cancellationId: `rcx_${randomBytes(16).toString('hex')}`,
        rootId: root.rootId,
        reason: input.reason,
        evidenceHash,
        cancelledAt,
        abortOperationIds,
      };
      this.db.prepare(`UPDATE roots SET status='cancelled',cancellation_hash=?,cancellation_json=? WHERE root_id=?`)
        .run(cancellationHash, jsonStringify(receipt), root.rootId);
      this.event(root.rootId, null, this.ownerId, 'root_cancelled', evidenceHash, { reason: input.reason, abortOperationIds });
      return receipt;
    });
  }

  /**
   * Marks only a host-confirmed dead owner's work interrupted. SQLite cannot
   * prove process liveness; callers must supply independent proof and its digest.
   * Opening another connection never triggers a global orphan sweep.
   */
  recoverConfirmedDeadOwner(ownerId: string, evidenceHash: string): RecoveryReceipt {
    evidence(evidenceHash);
    if (!OWNER_ID.test(ownerId)) fail('invalid_owner', 'ownerId has an invalid format');
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT receipt_json,evidence_hash FROM recoveries WHERE owner_id=?').get(ownerId) as unknown as { receipt_json: string; evidence_hash: string } | undefined;
      if (existing) {
        if (existing.evidence_hash !== evidenceHash) throw new ResourceConflictError('Owner was already recovered with different evidence');
        return jsonParse<RecoveryReceipt>(existing.receipt_json);
      }
      const owner = this.db.prepare('SELECT state FROM owners WHERE owner_id=?').get(ownerId) as unknown as { state: string } | undefined;
      if (!owner) fail('unknown_owner', 'Cannot recover an unknown owner');
      const operations = this.db.prepare(`SELECT operation_id,root_id,state,reservation_json FROM operations
        WHERE owner_id=? AND state IN ('issued','reserved','abort_requested','interrupted') ORDER BY operation_id`).all(ownerId) as unknown as OperationRow[];
      const roots = this.db.prepare(`SELECT DISTINCT root_id FROM roots WHERE owner_id=?
        UNION SELECT DISTINCT root_id FROM operations WHERE owner_id=? ORDER BY root_id`).all(ownerId, ownerId) as unknown as Array<{ root_id: string }>;
      const recoveredAt = this.now();
      const interruptedOperationIds: string[] = [];
      for (const operation of operations) {
        if (operation.state !== 'interrupted') interruptedOperationIds.push(operation.operation_id);
        this.db.prepare(`UPDATE operations SET state='interrupted',remote_outcome=?,updated_at=? WHERE operation_id=?`).run(
          operation.reservation_json ? 'unknown' : 'none', recoveredAt, operation.operation_id,
        );
        this.event(operation.root_id, operation.operation_id, ownerId, 'owner_recovery_interrupted', evidenceHash, {
          previousState: operation.state, hadReservation: operation.reservation_json !== null,
        });
      }
      for (const root of roots) {
        this.db.prepare("UPDATE roots SET quarantine_reason=COALESCE(quarantine_reason,'owner_recovery_unknown') WHERE root_id=?").run(root.root_id);
      }
      this.db.prepare("UPDATE owners SET state='confirmed_dead' WHERE owner_id=?").run(ownerId);
      const receipt: RecoveryReceipt = {
        ownerId,
        evidenceHash,
        recoveredAt,
        interruptedOperationIds,
        quarantinedRootIds: roots.map((root) => root.root_id),
      };
      this.db.prepare('INSERT INTO recoveries(owner_id,evidence_hash,receipt_json) VALUES (?,?,?)')
        .run(ownerId, evidenceHash, jsonStringify(receipt));
      return receipt;
    });
  }

  snapshot(root: RootHandle): ResourceSnapshot {
    this.rootRow(root);
    let structuralFailure = false;
    try {
      this.validateRootProviderTelemetryLatches(root.rootId);
    } catch {
      structuralFailure = true;
      // A snapshot may be called from inside a settlement transaction. Never
      // begin a nested quarantine transaction or overwrite that transaction's
      // error path; top-level snapshots persist the structural classification.
      if (!this.db.isTransaction) {
        this.db.prepare("UPDATE roots SET quarantine_reason='invalid_accounting' WHERE root_id=?").run(root.rootId);
      }
    }
    this.reassertRootQuarantine(root.rootId);
    const rootRow = this.rootRow(root);
    const rootLimits = decodeLimits(rootRow.limits_json);
    const accounting = this.accounting(root.rootId);
    const rows = this.db.prepare('SELECT * FROM operations WHERE root_id=? ORDER BY created_at,operation_id').all(root.rootId) as unknown as OperationRow[];
    const operations = rows.map((row): OperationSnapshot => {
      const admitted = row.reservation_json !== null;
      const unknownRemoteSideEffects = admitted && (
        row.state === 'reserved' || row.state === 'abort_requested' || row.state === 'interrupted' ||
        row.remote_outcome === 'aborted' || row.remote_outcome === 'unknown'
      );
      return {
        operationId: row.operation_id,
        ownerId: row.owner_id,
        parentOperationId: row.parent_operation_id,
        role: row.role,
        depth: row.depth,
        kind: row.kind,
        state: row.state,
        requestHash: row.request_hash,
        estimate: decodeUsage(row.estimate_json),
        actual: decodeUsage(row.actual_json),
        observed: decodeUsage(row.observed_json),
        remoteOutcome: row.remote_outcome,
        evidenceHash: row.evidence_hash,
        unknownRemoteSideEffects,
      };
    });
    const state = this.rootAccountingState(root.rootId, accounting.projected);
    const ceilings = state.ceilings;
    return {
      rootId: root.rootId,
      runId: rootRow.run_id,
      status: rootRow.status,
      quarantineReason: structuralFailure ? 'invalid_accounting' : rootRow.quarantine_reason ?? state.quarantineReason,
      limits: rootLimits,
      settled: accounting.settled,
      outstanding: accounting.outstanding,
      projected: accounting.projected,
      remaining: remaining(rootLimits, accounting.projected),
      withinCeilings: structuralFailure ? false : ceilings.withinCeilings,
      ceilingExceeded: ceilings.ceilingExceeded,
      operations,
      interruptedOperationIds: operations.filter((operation) => operation.state === 'interrupted').map((operation) => operation.operationId),
      unknownRemoteSideEffects: operations.filter((operation) => operation.unknownRemoteSideEffects).map((operation) => ({
        operationId: operation.operationId,
        state: operation.state,
        remoteOutcome: operation.remoteOutcome ?? 'unknown',
        observed: operation.observed,
        evidenceHash: operation.evidenceHash,
      })),
      cancellation: rootRow.cancellation_json ? jsonParse<RootCancellationReceipt>(rootRow.cancellation_json) : null,
    };
  }

  listEvents(root: RootHandle): ResourceEvent[] {
    this.rootRow(root);
    return (this.db.prepare('SELECT * FROM events WHERE root_id=? ORDER BY sequence').all(root.rootId) as unknown as Array<{
      sequence: number; operation_id: string | null; root_id: string; owner_id: string; kind: string; at: number; evidence_hash: string | null; data_json: string;
    }>).map((row) => ({
      sequence: row.sequence,
      operationId: row.operation_id,
      rootId: row.root_id,
      ownerId: row.owner_id,
      kind: row.kind,
      at: row.at,
      evidenceHash: row.evidence_hash,
      data: jsonParse<unknown>(row.data_json),
    }));
  }

  close(): void {
    if (this.closed) return;
    this.secureFiles();
    this.db.close();
    this.closed = true;
    this.secureFiles();
  }
}

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from 'node:fs';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  blackboxResultSchema,
  canonicalJson,
  runCapabilitySchema,
  sha256,
  type BlackboxResult,
  type RunCapability,
} from './contract.js';
import type { RootHandle } from './resources.js';

const REGISTRY_SCHEMA_VERSION = 2;
const REGISTRY_APPLICATION_ID = 0x42424c52; // BB LR: blackbox run registry
const LOCK_SCHEMA_VERSION = 1;
const ADMIN_SCHEMA_VERSION = 1;
const ADMIN_APPLICATION_ID = 0x42424c41; // BB LA: blackbox lifecycle administration
const HEX_256 = /^[a-f0-9]{64}$/;
const RUN_ID = /^run_[a-f0-9]{32}$/;
const ROOT_ID = /^root_[a-f0-9]{32}$/;
const ROOT_SECRET = /^roots_[a-f0-9]{64}$/;
const OWNER_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const REQUEST_DOMAIN = 'shadow.blackbox.run-request.v1';
const RESULT_DOMAIN = 'shadow.blackbox.run-result.v1';

export type BlackboxRunState = 'provisioning' | 'ready' | 'completed' | 'failed' | 'uncertain';

export interface BlackboxRunRecoveryAuthorization {
  /** The phase the host has independently inspected and authorized to resume. */
  readonly phase: Exclude<BlackboxRunState, 'completed'>;
  /** Digest of host evidence; SQLite cannot prove process liveness or remote side effects. */
  readonly evidenceHash: string;
  readonly proof: 'idempotent_provisioning' | 'dead_owner_clean_root' | 'clean_failure' | 'operator_confirmed';
  readonly expectedOwnerId?: string;
}

export interface BlackboxRunRecord {
  readonly runId: string;
  readonly nonce: string;
  readonly capabilityHash: string;
  readonly requestHash?: string;
  readonly state: BlackboxRunState;
  readonly rootId?: string;
  readonly rootSecret?: string;
  readonly ownerId?: string;
  readonly result?: BlackboxResult;
  readonly recovery?: BlackboxRunRecoveryAuthorization;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RunRow {
  run_id: string;
  nonce: string;
  capability_hash: string;
  request_hash: string | null;
  state: BlackboxRunState;
  root_id: string | null;
  root_secret: string | null;
  owner_id: string | null;
  result_hash: string | null;
  result_json: string | null;
  recovery_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface BlackboxRunClaim {
  readonly created: boolean;
  readonly record: BlackboxRunRecord;
}

export type BlackboxRunRequestDecision = 'provision' | 'resume' | 'replay' | 'operator_recovery';

export interface BlackboxRunRequestClaim extends BlackboxRunClaim {
  readonly decision: BlackboxRunRequestDecision;
  /** Present only for decision=replay. Always reauthorize policy before returning it. */
  readonly result?: BlackboxResult;
}

const recoveryAuthorizationSchema = z.object({
  phase: z.enum(['provisioning', 'ready', 'failed', 'uncertain']),
  evidenceHash: z.string().regex(HEX_256),
  proof: z.enum(['idempotent_provisioning', 'dead_owner_clean_root', 'clean_failure', 'operator_confirmed']),
  expectedOwnerId: z.string().regex(OWNER_ID).optional(),
}).strict();

const V1_RUNS_TABLE_SQL = `CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  capability_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('provisioning','ready','completed','failed')),
  root_id TEXT,
  root_secret TEXT,
  owner_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK((root_id IS NULL) = (root_secret IS NULL))
)`;

const ADMIN_STATE_TABLE_SQL = `CREATE TABLE administrative_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  cleanup_reason TEXT NOT NULL,
  cleanup_started_at INTEGER NOT NULL
)`;

const RUNS_TABLE_SQL = `CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  capability_hash TEXT NOT NULL,
  request_hash TEXT,
  state TEXT NOT NULL CHECK(state IN ('provisioning','ready','completed','failed','uncertain')),
  root_id TEXT,
  root_secret TEXT,
  owner_id TEXT,
  result_hash TEXT,
  result_json TEXT,
  recovery_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK((root_id IS NULL) = (root_secret IS NULL)),
  CHECK((result_hash IS NULL) = (result_json IS NULL)),
  CHECK(state = 'completed' OR result_json IS NULL),
  CHECK(result_json IS NULL OR request_hash IS NOT NULL)
)`;

export class BlackboxRunRegistryConflictError extends Error {
  readonly code = 'conflict';

  constructor(message: string) {
    super(message);
    this.name = 'BlackboxRunRegistryConflictError';
  }
}

function conflict(message: string): never {
  throw new BlackboxRunRegistryConflictError(message);
}

function safeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative safe integer`);
  return value;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertRealDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('blackbox registry ancestor must be a real non-symlink directory');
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
  // Only the registry's own directory is mode-normalized. Existing ancestors
  // are inspected but never chmodded as a side effect of opening a registry.
  chmodSync(absolute, 0o700);
  assertDirectoryChain(absolute);
}

function assertRegularFile(path: string, label: string): void {
  const stat = lstatOrNull(path);
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) {
    throw new Error(`${label} must be a regular non-symlink file`);
  }
}

function prepareFile(path: string, chmodExisting = true): void {
  prepareDirectory(dirname(path));
  assertRegularFile(path, 'blackbox registry path');
  if (!lstatOrNull(path)) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      // Another constructor may win the create between lstat and open. Accept
      // only that race; the regular-file/symlink checks below still apply.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (chmodExisting) chmodSync(path, 0o600);
  assertDirectoryChain(dirname(path));
  assertRegularFile(path, 'blackbox registry path');
}

function secureDatabaseFiles(path: string): void {
  assertDirectoryChain(dirname(path));
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const candidate = path + suffix;
    assertRegularFile(candidate, `blackbox registry${suffix} path`);
    if (existsSync(candidate)) chmodSync(candidate, 0o600);
  }
  assertDirectoryChain(dirname(path));
}

function normalizedSchema(sql: string): string {
  return sql.trim().replace(/\s+/g, ' ');
}

function assertExactSchema(
  objects: Array<{ type: string; name: string; sql: string | null }>,
  expectedSql: string,
): void {
  if (objects.length !== 1 || objects[0]!.type !== 'table' || objects[0]!.name !== 'runs' ||
      objects[0]!.sql === null || normalizedSchema(objects[0]!.sql) !== normalizedSchema(expectedSql)) {
    throw new Error('blackbox run registry table schema does not exactly match its declared version');
  }
}

/** Registry-adjacent administrative state; deliberately outside the exact runs schema. */
export function blackboxRunRegistryAdminPath(registryPath: string): string {
  return `${resolve(registryPath)}.admin.sqlite`;
}

interface AdminMarker {
  readonly reason: string;
  readonly startedAt: number;
}

function openRegistryAdmin(registryPath: string): DatabaseSync {
  const path = blackboxRunRegistryAdminPath(registryPath);
  prepareFile(path);
  secureDatabaseFiles(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
    db.exec('BEGIN IMMEDIATE');
    const version = (db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version;
    const applicationId = (db.prepare('PRAGMA application_id').get() as unknown as { application_id: number }).application_id;
    const objects = db.prepare(`SELECT type,name,sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`).all() as unknown as Array<{ type: string; name: string; sql: string | null }>;
    if (version === 0) {
      if (applicationId !== 0 || objects.length !== 0) throw new Error('nonempty version-0 blackbox registry admin database is not recognized');
      db.exec(`PRAGMA application_id=${ADMIN_APPLICATION_ID};${ADMIN_STATE_TABLE_SQL};PRAGMA user_version=${ADMIN_SCHEMA_VERSION};`);
    } else {
      if (version !== ADMIN_SCHEMA_VERSION || applicationId !== ADMIN_APPLICATION_ID || objects.length !== 1 ||
          objects[0]!.type !== 'table' || objects[0]!.name !== 'administrative_state' || objects[0]!.sql === null ||
          normalizedSchema(objects[0]!.sql) !== normalizedSchema(ADMIN_STATE_TABLE_SQL)) {
        throw new Error('unsupported or malformed blackbox registry admin schema');
      }
    }
    return db;
  } catch (error) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    try { db.close(); } catch { /* preserve the original error */ }
    throw error;
  }
}

function readAdminMarker(db: DatabaseSync): AdminMarker | undefined {
  const row = db.prepare('SELECT cleanup_reason,cleanup_started_at FROM administrative_state WHERE id=1').get() as unknown as {
    cleanup_reason: string;
    cleanup_started_at: number;
  } | undefined;
  if (!row) return undefined;
  if (typeof row.cleanup_reason !== 'string' || row.cleanup_reason.length === 0 || row.cleanup_reason.length > 1000) {
    throw new Error('blackbox registry admin cleanup marker is malformed');
  }
  safeInteger(row.cleanup_started_at, 'cleanup marker time');
  return { reason: row.cleanup_reason, startedAt: row.cleanup_started_at };
}

function finishAdmin(db: DatabaseSync, path: string, error?: unknown): void {
  try {
    if (db.isTransaction) db.exec(error === undefined ? 'COMMIT' : 'ROLLBACK');
  } finally {
    db.close();
    secureDatabaseFiles(path);
  }
}

/** Caller holds the per-run lease when one exists; cleanup never takes that lease. */
export function withBlackboxRunClaimExclusion<T>(registryPath: string, action: () => T): T {
  const path = blackboxRunRegistryAdminPath(registryPath);
  const db = openRegistryAdmin(registryPath);
  let failure: unknown;
  try {
    if (readAdminMarker(db)) throw new Error('blackbox administrative cleanup has started; new run claims are denied');
    return action();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    finishAdmin(db, path, failure);
  }
}

/**
 * Persist terminal cleanup intent before running administrative work. The marker
 * commit and exclusion lock are separate so a crash cannot roll back the marker.
 * The same exact reason is required on retry; stale locks are never broken.
 */
export function withBlackboxRunCleanupExclusion<T>(
  registryPath: string,
  reason: string,
  action: (retry: boolean) => T,
  beforeStart?: () => void,
): T {
  if (typeof reason !== 'string' || reason.length === 0 || reason.length > 1000) {
    throw new Error('cleanup reason must contain between 1 and 1000 characters');
  }
  const path = blackboxRunRegistryAdminPath(registryPath);
  const db = openRegistryAdmin(registryPath);
  let failure: unknown;
  try {
    const marker = readAdminMarker(db);
    if (marker && marker.reason !== reason) {
      throw new Error('blackbox administrative cleanup is already bound to a different reason');
    }
    if (!marker) {
      // First-attempt safety checks run under exclusion but before durable
      // intent. A canary/layout refusal therefore leaves policy and claims open.
      beforeStart?.();
      db.prepare('INSERT INTO administrative_state(id,cleanup_reason,cleanup_started_at) VALUES (1,?,?)').run(reason, Date.now());
      // Durable intent survives every later failure and process crash.
      db.exec('COMMIT');
      // Reacquire exclusion after the durable commit. New claims fail on the
      // marker even in the small interval before this lock is reacquired.
      db.exec('BEGIN IMMEDIATE');
    }
    return action(marker !== undefined);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    finishAdmin(db, path, failure);
  }
}


/** Domain-separated fingerprint of the exact host-authorized task/comparators. */
export function blackboxRunRequestFingerprint(request: unknown): string {
  return sha256(canonicalJson({ domain: REQUEST_DOMAIN, request }));
}

function resultDigest(capabilityHash: string, requestHash: string, result: BlackboxResult): string {
  return sha256(canonicalJson({ domain: RESULT_DOMAIN, capabilityHash, requestHash, result }));
}

function validateResult(capability: RunCapability, value: BlackboxResult): BlackboxResult {
  const result = blackboxResultSchema.parse(value);
  if (canonicalJson(result) !== canonicalJson(value)) {
    throw new Error('blackbox result must be canonical and include all schema-defaulted fields');
  }
  if (result.runId !== capability.runId || result.engagementId !== capability.engagementId ||
      result.policyGeneration !== capability.policyGeneration || result.policyDigest !== capability.policyDigest) {
    conflict('blackbox result capability binding mismatch');
  }
  return result;
}

function validateStoredResult(row: RunRow): BlackboxResult | undefined {
  if (row.result_json === null && row.result_hash === null) return undefined;
  if (row.result_json === null || row.result_hash === null || row.request_hash === null || !HEX_256.test(row.request_hash)) {
    throw new Error('blackbox registry has an incomplete completed-result binding');
  }
  const value = JSON.parse(row.result_json) as BlackboxResult;
  const result = blackboxResultSchema.parse(value);
  if (canonicalJson(result) !== canonicalJson(value) || canonicalJson(value) !== row.result_json) {
    throw new Error('blackbox registry result JSON is not canonical');
  }
  if (result.runId !== row.run_id || row.result_hash !== resultDigest(row.capability_hash, row.request_hash, result)) {
    throw new Error('blackbox registry result digest or run binding mismatch');
  }
  return result;
}

function decodeRecovery(value: string | null): BlackboxRunRecoveryAuthorization | undefined {
  if (value === null) return undefined;
  const parsed = JSON.parse(value) as unknown;
  const recovery = recoveryAuthorizationSchema.parse(parsed);
  if (canonicalJson(recovery) !== canonicalJson(parsed) || canonicalJson(parsed) !== value) {
    throw new Error('blackbox registry recovery JSON is not canonical');
  }
  return recovery;
}

function decodeRow(row: RunRow): BlackboxRunRecord {
  if (!row || typeof row !== 'object' || !RUN_ID.test(row.run_id) || !HEX_256.test(row.nonce) ||
      !HEX_256.test(row.capability_hash) || !['provisioning', 'ready', 'completed', 'failed', 'uncertain'].includes(row.state)) {
    throw new Error('blackbox registry contains an invalid run row');
  }
  safeInteger(row.created_at, 'registry created_at');
  safeInteger(row.updated_at, 'registry updated_at');
  if (row.request_hash !== null && !HEX_256.test(row.request_hash)) throw new Error('invalid registry request hash');
  if ((row.root_id === null) !== (row.root_secret === null)) throw new Error('invalid registry root bearer pair');
  if (row.root_id !== null && (!ROOT_ID.test(row.root_id) || !ROOT_SECRET.test(row.root_secret!))) {
    throw new Error('invalid registry root bearer format');
  }
  if (row.owner_id !== null && !OWNER_ID.test(row.owner_id)) throw new Error('invalid registry owner ID');
  const result = validateStoredResult(row);
  if (row.state !== 'completed' && result) throw new Error('noncompleted registry row contains a final result');
  const recovery = decodeRecovery(row.recovery_json);
  if (recovery && recovery.phase !== row.state && row.state !== 'completed') {
    // Recovery evidence describes the phase from which a resume was authorized;
    // failRequest records the newly entered phase. Both are valid durable facts.
    if (!['clean_failure', 'operator_confirmed'].includes(recovery.proof)) {
      throw new Error('registry recovery phase does not match its run row');
    }
  }
  return {
    runId: row.run_id,
    nonce: row.nonce,
    capabilityHash: row.capability_hash,
    ...(row.request_hash !== null ? { requestHash: row.request_hash } : {}),
    state: row.state,
    ...(row.root_id !== null ? { rootId: row.root_id, rootSecret: row.root_secret! } : {}),
    ...(row.owner_id !== null ? { ownerId: row.owner_id } : {}),
    ...(result ? { result } : {}),
    ...(recovery ? { recovery } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function capabilityHash(capability: RunCapability): string {
  return sha256(canonicalJson(runCapabilitySchema.parse(capability)));
}

function requestHash(capability: RunCapability, request: unknown): string {
  runCapabilitySchema.parse(capability);
  return blackboxRunRequestFingerprint(request);
}

/**
 * Durable run claim, replay, and explicit recovery lease.
 *
 * New request-aware callers must use claimRequest/resumeRequest and the
 * request-bound transition methods. Legacy methods remain for existing v1
 * callers, but legacy completed rows never acquire a synthetic replay result.
 * The per-run SQLite lock is held until close; different runIds use different
 * lock files and remain concurrent.
 */
export class BlackboxRunRegistry {
  readonly path: string;
  private readonly db: DatabaseSync;
  private lockDb: DatabaseSync | undefined;
  private lockPath: string | undefined;
  private recordValue: BlackboxRunRecord | undefined;
  private requestProvisioningAuthorized = false;
  private closed = false;

  constructor(path: string) {
    this.path = resolve(path);
    prepareFile(this.path, false);
    // Validate the leaf and every SQLite sidecar before SQLite follows them.
    secureDatabaseFiles(this.path);
    this.db = new DatabaseSync(this.path);
    try {
      // Serialize the complete schema read/migrate/write section before any
      // journal-mode change. Pre-transaction inspection and PRAGMA journal_mode
      // raced concurrent constructors and could observe half-initialized DBs.
      this.db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      // Constructors can all observe a new zero-length file. Serialize the
      // short schema section and re-read after waiting: late constructors must
      // validate the winner's committed schema, not CREATE TABLE a second time.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const currentVersion = (this.db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version;
        const currentApplicationId = (this.db.prepare('PRAGMA application_id').get() as unknown as { application_id: number }).application_id;
        if (currentVersion > REGISTRY_SCHEMA_VERSION) throw new Error(`unsupported newer blackbox run registry schema ${currentVersion}`);
        if (currentVersion === 0) {
          const objects = this.db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
          if (currentApplicationId !== 0 || objects.length !== 0) throw new Error('nonempty version-0 blackbox run registry is not recognized');
          this.initializeSchema();
        } else {
          if (currentApplicationId !== REGISTRY_APPLICATION_ID) throw new Error('blackbox run registry application identity mismatch');
          if (currentVersion === 1) {
            const objects = this.db.prepare(`SELECT type,name,sql FROM sqlite_master
              WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`).all() as unknown as Array<{ type: string; name: string; sql: string | null }>;
            assertExactSchema(objects, V1_RUNS_TABLE_SQL);
            this.migrateVersionOne();
          } else if (currentVersion !== REGISTRY_SCHEMA_VERSION) {
            throw new Error('unsupported blackbox run registry schema');
          }
        }
        this.db.exec('COMMIT');
      } catch (error) {
        try { if (this.db.isTransaction) this.db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
        throw error;
      }
      this.assertCurrentSchema();
      for (const row of this.db.prepare('SELECT * FROM runs').all() as unknown as RunRow[]) decodeRow(row);
      secureDatabaseFiles(this.path);
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the original error */ }
      throw error;
    }
  }

  /** Caller holds BEGIN IMMEDIATE and re-read user_version=0. */
  private initializeSchema(): void {
    this.db.exec(`PRAGMA application_id=${REGISTRY_APPLICATION_ID};${RUNS_TABLE_SQL};PRAGMA user_version=${REGISTRY_SCHEMA_VERSION};`);
  }

  /** Caller holds BEGIN IMMEDIATE and validated the exact v1 schema. */
  private migrateVersionOne(): void {
    this.db.exec('ALTER TABLE runs RENAME TO runs_legacy_v1');
    this.db.exec(RUNS_TABLE_SQL);
    this.db.exec(`INSERT INTO runs(
      run_id,nonce,capability_hash,request_hash,state,root_id,root_secret,owner_id,
      result_hash,result_json,recovery_json,created_at,updated_at
    ) SELECT run_id,nonce,capability_hash,NULL,state,root_id,root_secret,owner_id,
      NULL,NULL,NULL,created_at,updated_at FROM runs_legacy_v1`);
    this.db.exec(`DROP TABLE runs_legacy_v1;PRAGMA user_version=${REGISTRY_SCHEMA_VERSION};`);
  }

  private assertCurrentSchema(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version;
    const applicationId = (this.db.prepare('PRAGMA application_id').get() as unknown as { application_id: number }).application_id;
    if (version !== REGISTRY_SCHEMA_VERSION || applicationId !== REGISTRY_APPLICATION_ID) {
      throw new Error('unsupported blackbox run registry schema');
    }
    const objects = this.db.prepare(`SELECT type,name,sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`).all() as unknown as Array<{ type: string; name: string; sql: string | null }>;
    assertExactSchema(objects, RUNS_TABLE_SQL);
  }

  claim(capability: RunCapability, now = Date.now(), lockDirectory = dirname(this.path)): BlackboxRunClaim {
    return this.claimInternal(capability, undefined, now, lockDirectory);
  }

  claimRequest(
    capability: RunCapability,
    request: unknown,
    now = Date.now(),
    lockDirectory = dirname(this.path),
  ): BlackboxRunRequestClaim {
    const claim = this.claimInternal(capability, requestHash(capability, request), now, lockDirectory);
    return this.requestDecision(claim);
  }

  resumeRequest(
    capability: RunCapability,
    request: unknown,
    authorization: BlackboxRunRecoveryAuthorization,
    now = Date.now(),
    lockDirectory = dirname(this.path),
    beforeRecoveryWrite: () => void = () => {},
  ): BlackboxRunRequestClaim {
    const fingerprint = requestHash(capability, request);
    const claim = this.claimInternal(capability, fingerprint, now, lockDirectory);
    const decision = this.requestDecision(claim);
    if (decision.decision !== 'operator_recovery') {
      conflict(`blackbox run phase ${claim.record.state} does not accept recovery resume`);
    }
    beforeRecoveryWrite();
    // The inspection and mutation are separate admin sections. If cleanup wins
    // between them, this second check denies the write; if resume wins, cleanup's
    // quiescence recheck observes the resulting nonterminal phase and refuses.
    return withBlackboxRunClaimExclusion(this.path, () => {
      const recovery = recoveryAuthorizationSchema.parse(authorization);
      if (canonicalJson(recovery) !== canonicalJson(authorization)) throw new Error('noncanonical recovery authorization');
      const current = this.record;
      if (!current.requestHash || recovery.phase !== current.state) {
        conflict('blackbox recovery authorization phase or request binding mismatch');
      }
      const proofAllowed = (current.state === 'provisioning' && recovery.proof === 'idempotent_provisioning') ||
        (current.state === 'ready' && recovery.proof === 'dead_owner_clean_root' && recovery.expectedOwnerId === current.ownerId) ||
        (current.state === 'failed' && recovery.proof === 'clean_failure') ||
        (current.state === 'uncertain' && recovery.proof === 'operator_confirmed');
      if (!proofAllowed) conflict('blackbox recovery proof is not valid for the durable phase');
      const resumeState = current.state === 'failed' || current.state === 'uncertain' ? 'provisioning' : current.state;
      this.writeRecovery(capability, fingerprint, recovery, resumeState, now);
      this.requestProvisioningAuthorized = true;
      return { ...decision, decision: 'resume', record: this.record };
    });
  }

  private requestDecision(claim: BlackboxRunClaim): BlackboxRunRequestClaim {
    const record = claim.record;
    if (record.state === 'completed') {
      if (!record.requestHash || !record.result) {
        return { ...claim, decision: 'operator_recovery' };
      }
      return { ...claim, decision: 'replay', result: record.result };
    }
    return { ...claim, decision: claim.created ? 'provision' : 'operator_recovery' };
  }

  private claimInternal(
    capability: RunCapability,
    fingerprint: string | undefined,
    now: number,
    lockDirectory: string,
  ): BlackboxRunClaim {
    this.assertOpen();
    safeInteger(now, 'claim time');
    const capHash = capabilityHash(capability);
    if (this.lockDb && this.recordValue) {
      return withBlackboxRunClaimExclusion(this.path, () => {
        const current = this.recordValue!;
        if (current.runId !== capability.runId) conflict('registry lease is already bound to another runId');
        if (current.nonce !== capability.nonce || current.capabilityHash !== capHash || current.requestHash !== fingerprint) {
          conflict('blackbox runId/nonce/capability/request replay binding mismatch');
        }
        return { created: false, record: current };
      });
    }
    const existing = this.db.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId) as unknown as RunRow | undefined;
    if (existing) {
      const current = decodeRow(existing);
      if (current.nonce !== capability.nonce || current.capabilityHash !== capHash || current.requestHash !== fingerprint) {
        conflict('blackbox runId/nonce/capability/request replay binding mismatch');
      }
      // Completed records and results are immutable. Read-only replay needs no
      // provisioning lease, so concurrent policy-reauthorized replays cannot
      // spuriously fail against one another or perform any new side effect.
      if (current.state === 'completed') {
        return withBlackboxRunClaimExclusion(this.path, () => {
          this.recordValue = current;
          return { created: false, record: current };
        });
      }
    }
    this.requestProvisioningAuthorized = false;
    const lockPath = resolve(lockDirectory, `${capability.runId}.lock.sqlite`);
    prepareFile(lockPath);
    const lock = new DatabaseSync(lockPath);
    try {
      lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
      lock.exec('BEGIN IMMEDIATE');
      lock.exec(`CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1));
        PRAGMA user_version=${LOCK_SCHEMA_VERSION};`);
      lock.prepare('INSERT OR IGNORE INTO lease(id) VALUES (1)').run();
      secureDatabaseFiles(lockPath);

      // Lock order is per-run lease -> administrative exclusion -> registry DB.
      // Cleanup takes only the latter two and never waits for a per-run lease.
      return withBlackboxRunClaimExclusion(this.path, () => {
        this.db.exec('BEGIN IMMEDIATE');
        let created = false;
        try {
          const existing = this.db.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId) as unknown as RunRow | undefined;
          if (existing) {
            const current = decodeRow(existing);
            if (current.nonce !== capability.nonce || current.capabilityHash !== capHash ||
                current.requestHash !== fingerprint) {
              conflict('blackbox runId/nonce/capability/request replay binding mismatch');
            }
            if (fingerprint === undefined && current.state === 'failed') {
              // Legacy provisionRun retries failed rows without the request-aware
              // proof gate. Make that recovery visible to cleanup's quiescence
              // recheck in the same admin/registry transaction as the claim.
              const changed = this.db.prepare(`UPDATE runs SET state='provisioning',recovery_json=NULL,updated_at=?
                WHERE run_id=? AND nonce=? AND capability_hash=? AND request_hash IS NULL AND state='failed'`).run(
                now, capability.runId, capability.nonce, capHash,
              ).changes;
              if (changed !== 1) conflict('blackbox legacy recovery compare-and-swap failed');
            }
          } else {
            this.db.prepare(`INSERT INTO runs(
              run_id,nonce,capability_hash,request_hash,state,created_at,updated_at
            ) VALUES (?,?,?,?,'provisioning',?,?)`).run(
              capability.runId, capability.nonce, capHash, fingerprint ?? null, now, now,
            );
            created = true;
            this.requestProvisioningAuthorized = fingerprint !== undefined;
          }
          this.db.exec('COMMIT');
        } catch (error) {
          try { this.db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
          throw error;
        }
        const row = this.db.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId) as unknown as RunRow;
        this.recordValue = decodeRow(row);
        this.lockDb = lock;
        this.lockPath = lockPath;
        secureDatabaseFiles(this.path);
        return { created, record: this.recordValue };
      });
    } catch (error) {
      try { if (lock.isTransaction) lock.exec('ROLLBACK'); } catch { /* best-effort lock release */ }
      try { lock.close(); } catch { /* preserve the original error */ }
      throw error;
    }
  }

  get record(): BlackboxRunRecord {
    this.assertOpen();
    if (!this.recordValue) throw new Error('blackbox run has not been claimed');
    return this.recordValue;
  }

  stageRecoveryRoot(
    capability: RunCapability,
    request: unknown,
    root: RootHandle,
    ownerId: string,
    now = Date.now(),
  ): void {
    const fingerprint = requestHash(capability, request);
    this.assertRequestBinding(capability, fingerprint);
    if (!this.requestProvisioningAuthorized) conflict('existing provisioning phase requires proof-based resume before root staging');
    if (this.record.state !== 'provisioning') conflict('recovery root can only be staged while provisioning');
    if (root.runId !== capability.runId || !ROOT_ID.test(root.rootId) || !ROOT_SECRET.test(root.rootSecret) || !OWNER_ID.test(ownerId)) {
      throw new Error('invalid recovery root handle or owner ID');
    }
    const current = this.record;
    if (current.rootId || current.ownerId) {
      if (current.rootId !== root.rootId || current.rootSecret !== root.rootSecret || current.ownerId !== ownerId) {
        conflict('durable recovery root intent already names a different root or owner');
      }
      return;
    }
    this.update(capability, fingerprint, 'provisioning', now, root, ownerId);
  }

  completeProvisioning(capability: RunCapability, root: RootHandle, ownerId: string, now = Date.now()): void {
    this.update(capability, undefined, 'ready', now, root, ownerId);
  }

  completeProvisioningRequest(
    capability: RunCapability,
    request: unknown,
    root: RootHandle,
    ownerId: string,
    now = Date.now(),
  ): void {
    const fingerprint = requestHash(capability, request);
    this.assertRequestBinding(capability, fingerprint);
    const current = this.record;
    if (!this.requestProvisioningAuthorized) conflict('existing run requires proof-based resume before provisioning completion');
    if (!['provisioning', 'ready'].includes(current.state)) conflict('only provisioning or authorized ready recovery can complete provisioning');
    if (current.rootId && (current.rootId !== root.rootId || current.rootSecret !== root.rootSecret || current.ownerId !== ownerId)) {
      conflict('provisioned root does not match the durable recovery intent');
    }
    this.update(capability, fingerprint, 'ready', now, root, ownerId, null);
  }

  complete(capability: RunCapability, now = Date.now()): void {
    if (this.record.requestHash) conflict('request-bound runs require completeRequest with a durable result');
    this.update(capability, undefined, 'completed', now);
  }

  completeRequest(capability: RunCapability, request: unknown, value: BlackboxResult, now = Date.now()): BlackboxResult {
    const fingerprint = requestHash(capability, request);
    this.assertRequestBinding(capability, fingerprint);
    const result = validateResult(capability, value);
    const current = this.record;
    const canonicalResult = canonicalJson(result);
    const digest = resultDigest(current.capabilityHash, fingerprint, result);
    if (current.state === 'completed') {
      if (current.result && canonicalJson(current.result) === canonicalResult) return current.result;
      conflict('completed blackbox run is bound to a different result');
    }
    if (!this.requestProvisioningAuthorized) conflict('existing ready run requires proof-based resume before result completion');
    if (current.state !== 'ready') conflict('only a ready request-bound run can be completed');
    this.assertOpen();
    safeInteger(now, 'registry update time');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`UPDATE runs SET state='completed',result_hash=?,result_json=?,recovery_json=NULL,updated_at=?
        WHERE run_id=? AND nonce=? AND capability_hash=? AND request_hash=? AND state='ready'`).run(
        digest, canonicalResult, now, capability.runId, capability.nonce, current.capabilityHash, fingerprint,
      ).changes;
      if (changed !== 1) conflict('blackbox completion compare-and-swap failed');
      this.db.exec('COMMIT');
    } catch (error) {
      // A commit response can be lost after SQLite durable commit. Re-read the
      // authoritative row; never convert that ambiguous outcome into a rerun.
      const authoritative = this.db.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId) as unknown as RunRow | undefined;
      if (authoritative) {
        const decoded = decodeRow(authoritative);
        if (decoded.state === 'completed' && decoded.result && canonicalJson(decoded.result) === canonicalResult) {
          this.recordValue = decoded;
          try { if (this.db.isTransaction) this.db.exec('ROLLBACK'); } catch { /* committed */ }
          secureDatabaseFiles(this.path);
          return decoded.result;
        }
      }
      try { if (this.db.isTransaction) this.db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
      throw error;
    }
    this.recordValue = {
      ...current,
      state: 'completed',
      result,
      recovery: undefined,
      updatedAt: now,
    };
    secureDatabaseFiles(this.path);
    return result;
  }

  fail(capability: RunCapability, now = Date.now()): void {
    if (this.record.state === 'completed') return;
    if (this.record.requestHash) conflict('request-bound runs require failRequest with explicit failure evidence');
    this.update(capability, undefined, 'failed', now);
  }

  failRequest(
    capability: RunCapability,
    request: unknown,
    outcome: 'failed' | 'uncertain',
    evidenceHash: string,
    now = Date.now(),
  ): void {
    const fingerprint = requestHash(capability, request);
    this.assertRequestBinding(capability, fingerprint);
    if (!HEX_256.test(evidenceHash)) throw new Error('failure evidenceHash must be a lowercase SHA-256 digest');
    if (this.record.state === 'completed') return;
    const recovery: BlackboxRunRecoveryAuthorization = {
      phase: outcome,
      evidenceHash,
      proof: outcome === 'failed' ? 'clean_failure' : 'operator_confirmed',
    };
    this.update(capability, fingerprint, outcome, now, undefined, undefined, recovery);
    this.requestProvisioningAuthorized = false;
  }

  recoveryRoot(): RootHandle | undefined {
    const record = this.record;
    if (!record.rootId || !record.rootSecret) return undefined;
    return { rootId: record.rootId, rootSecret: record.rootSecret, runId: record.runId };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const lock = this.lockDb;
    this.lockDb = undefined;
    if (lock) {
      try { if (lock.isTransaction) lock.exec('ROLLBACK'); } finally {
        lock.close();
        if (this.lockPath) secureDatabaseFiles(this.lockPath);
      }
    }
    this.db.close();
    secureDatabaseFiles(this.path);
  }

  private writeRecovery(
    capability: RunCapability,
    fingerprint: string,
    recovery: BlackboxRunRecoveryAuthorization,
    state: BlackboxRunState,
    now: number,
  ): void {
    this.update(capability, fingerprint, state, now, undefined, undefined, recovery);
  }

  private assertRequestBinding(capability: RunCapability, fingerprint: string): void {
    const current = this.record;
    if (current.runId !== capability.runId || current.nonce !== capability.nonce ||
        current.capabilityHash !== capabilityHash(capability) || current.requestHash !== fingerprint) {
      conflict('blackbox registry update capability/request binding mismatch');
    }
  }

  private update(
    capability: RunCapability,
    fingerprint: string | undefined,
    state: BlackboxRunState,
    now: number,
    root?: RootHandle,
    ownerId?: string,
    recovery?: BlackboxRunRecoveryAuthorization | null,
  ): void {
    this.assertOpen();
    safeInteger(now, 'registry update time');
    const current = this.record;
    const capHash = capabilityHash(capability);
    if (current.runId !== capability.runId || current.nonce !== capability.nonce ||
        current.capabilityHash !== capHash || current.requestHash !== fingerprint) {
      conflict('blackbox registry update capability/request binding mismatch');
    }
    if (current.state === 'completed' && state !== 'completed') conflict('completed blackbox runs are immutable');
    if (fingerprint && current.state === 'provisioning' && state === 'ready' && !current.rootId && !root) {
      conflict('request-bound provisioning requires a durable root intent');
    }
    const nextRoot = root ?? this.recoveryRoot();
    const nextOwner = ownerId ?? current.ownerId;
    const recoveryJson = recovery === null ? null : recovery ? canonicalJson(recoveryAuthorizationSchema.parse(recovery)) : current.recovery ? canonicalJson(current.recovery) : null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`UPDATE runs SET state=?,root_id=?,root_secret=?,owner_id=?,recovery_json=?,updated_at=?
        WHERE run_id=? AND nonce=? AND capability_hash=? AND request_hash IS ? AND state=?`).run(
        state, nextRoot?.rootId ?? null, nextRoot?.rootSecret ?? null, nextOwner ?? null,
        recoveryJson, now, capability.runId, capability.nonce, current.capabilityHash, fingerprint ?? null, current.state,
      ).changes;
      if (changed !== 1) conflict('blackbox registry compare-and-swap failed');
      this.db.exec('COMMIT');
    } catch (error) {
      try { if (this.db.isTransaction) this.db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
      throw error;
    }
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId) as unknown as RunRow;
    this.recordValue = decodeRow(row);
    secureDatabaseFiles(this.path);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('blackbox run registry lease is closed');
  }
}

export function newBlackboxRunOwnerId(): string {
  return `owner_${randomUUID()}`;
}

/** Serialize dedicated key/head creation across OS processes for a short sync section. */
export function withBlackboxKeyCustodyLock<T>(operatorRoot: string, action: () => T): T {
  const path = resolve(operatorRoot, '.shadow', 'blackbox', 'key-custody.lock.sqlite');
  prepareFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
    const result = action();
    db.exec('COMMIT');
    secureDatabaseFiles(path);
    return result;
  } catch (error) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* preserve the action error */ }
    throw error;
  } finally {
    db.close();
    secureDatabaseFiles(path);
  }
}

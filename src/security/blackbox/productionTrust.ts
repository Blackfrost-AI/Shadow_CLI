import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  chmodSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { canonicalJson } from './contract.js';
import { BlackboxClaimStore, type BlackboxClaimStoreOptions } from './claims.js';
import { BlackboxEvidenceStore } from './evidence.js';
import { BlackboxPolicyStore } from './policyStore.js';
import {
  ExternalTrustAnchor,
  trustAnchorGenesisTip,
  type DurableExternalTipPin,
  type DurablePinReceipt,
  type ExternalTrustAnchorOptions,
  type TrustAnchorKind,
} from './trustAnchor.js';

const PRODUCTION_TRUST_VERSION = 'blackbox-production-trust-v1' as const;
const TIP_PIN_VERSION = 'blackbox-production-tip-pin-v1' as const;
const IDENTITY_NAME = 'production-trust.json';
const ANCHOR_PRIVATE_KEY_NAME = 'trust-anchor-private.pem';
const PIN_NAME = 'tip-pin.json';
const LOCK_NAME = 'tip-pin.lock';
const MAX_METADATA_BYTES = 64 * 1024;
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);

const productionTrustIdentitySchema = z
  .object({
    version: z.literal(PRODUCTION_TRUST_VERSION),
    workspaceRoot: z.string().min(1).max(4096),
    operatorRoot: z.string().min(1).max(4096),
    trustRoot: z.string().min(1).max(4096),
    keyRoot: z.string().min(1).max(4096),
    pinRoot: z.string().min(1).max(4096),
    epochId: hashSchema,
    pinnedPublicKeyPem: z.string().min(1).max(MAX_METADATA_BYTES),
    sourcePublicKeys: z
      .object({
        policy: z.string().min(1).max(MAX_METADATA_BYTES),
        evidence: z.string().min(1).max(MAX_METADATA_BYTES),
        claim: z.string().min(1).max(MAX_METADATA_BYTES),
      })
      .strict(),
  })
  .strict();

/** Public operator-pinned identity. Private keys remain in their separate custody roots. */
export type ProductionTrustIdentity = z.infer<typeof productionTrustIdentitySchema>;

export interface ProductionTrustProvisionOptions {
  workspaceRoot: string;
  operatorRoot: string;
  trustRoot: string;
  keyRoot: string;
  pinRoot: string;
  epochId: string;
  now?: () => number;
  lockTimeoutMs?: number;
}

export interface OpenProductionTrustOptions {
  keyRoot: string;
  now?: () => number;
  lockTimeoutMs?: number;
}

export interface FileBackedDurableTipPinOptions {
  pinRoot: string;
  epochId: string;
  /** Bounded wait for a live competitor. Existing locks are never broken automatically. */
  lockTimeoutMs?: number;
}

export type DurablePinFailurePhase = 'pin-rename' | 'pin-commit' | 'lock-release';

/** A known CAS rejection: the proposed new digest was not installed by this call. */
export class DurablePinCasConflictError extends Error {
  readonly externalPinOutcome = 'not-committed' as const;

  constructor(
    readonly expectedGlobalOldTip: string,
    readonly actualTipDigest: string,
    readonly newRecordDigest: string,
  ) {
    super(
      `durable tip-pin CAS conflict: expected ${expectedGlobalOldTip}, found ${actualTipDigest}; proposed ${newRecordDigest}`,
    );
    this.name = 'DurablePinCasConflictError';
  }
}

/**
 * The caller cannot safely retry. The new pin may be visible even when its
 * directory durability or the overall operation outcome is uncertain.
 */
export class DurablePinUnknownOutcomeError extends Error {
  readonly externalPinOutcome = 'unknown' as const;
  readonly commitOutcome = 'unknown' as const;
  readonly expectedGlobalOldTip: string;
  readonly observedTipDigest?: string;

  constructor(
    readonly oldTipDigest: string,
    readonly newRecordDigest: string,
    readonly phase: DurablePinFailurePhase,
    cause: unknown,
    observedTipDigest?: string,
  ) {
    super(
      `durable tip-pin outcome is unknown during ${phase}: old ${oldTipDigest}, new ${newRecordDigest}; explicit reconciliation is required`,
      { cause },
    );
    this.name = 'DurablePinUnknownOutcomeError';
    this.expectedGlobalOldTip = oldTipDigest;
    if (observedTipDigest !== undefined) this.observedTipDigest = observedTipDigest;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

function inside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Reject symlinks and non-directory ancestors, including dangling symlinks. */
function assertSafeComponents(path: string): void {
  const absolute = resolve(path);
  const root = resolve(absolute, '/');
  const rel = relative(root, absolute);
  let current = root;
  if (rel === '') return;
  for (const component of rel.split(sep)) {
    current = join(current, component);
    if (!pathExists(current)) continue;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink())
      throw new Error(`refusing symlink production-trust path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) {
      throw new Error(`non-directory production-trust path ancestor: ${current}`);
    }
  }
}

function physicalPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!pathExists(existing)) {
    const parent = resolve(existing, '..');
    if (parent === existing) break;
    existing = parent;
  }
  const missing = relative(existing, absolute);
  return resolve(realpathSync(existing), ...(missing === '' ? [] : missing.split(sep)));
}

function assertDisjointRoots(roots: Readonly<Record<string, string>>): void {
  const entries = Object.entries(roots);
  for (const [name, path] of entries) {
    if (!isAbsolute(path)) throw new Error(`${name} must be absolute`);
    assertSafeComponents(path);
  }
  for (let left = 0; left < entries.length; left++) {
    for (let right = left + 1; right < entries.length; right++) {
      const [leftName, leftPath] = entries[left]!;
      const [rightName, rightPath] = entries[right]!;
      if (
        inside(leftPath, rightPath) ||
        inside(rightPath, leftPath) ||
        inside(physicalPath(leftPath), physicalPath(rightPath)) ||
        inside(physicalPath(rightPath), physicalPath(leftPath))
      ) {
        throw new Error(`${leftName} and ${rightName} must be pairwise disjoint`);
      }
    }
  }
}

function assertPrivateDirectory(path: string): void {
  assertSafeComponents(path);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`production-trust root is not a real directory: ${path}`);
  }
  if ((stat.mode & 0o777) !== 0o700) {
    throw new Error(`production-trust directory must be 0700: ${path}`);
  }
}

function makePrivateDirectory(path: string): void {
  assertSafeComponents(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  assertPrivateDirectory(path);
}

function fsyncDirectory(path: string): void {
  assertSafeComponents(path);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isDirectory())
      throw new Error('production-trust fsync target is not a directory');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function safeReadFile(path: string, maxBytes = MAX_METADATA_BYTES): Buffer {
  assertSafeComponents(path);
  const beforePath = lstatSync(path);
  if (!beforePath.isFile() || beforePath.isSymbolicLink()) {
    throw new Error(`production-trust path is not a regular file: ${path}`);
  }
  if ((beforePath.mode & 0o777) !== 0o600 || beforePath.nlink !== 1 || beforePath.size > maxBytes) {
    throw new Error(`unsafe production-trust file mode, links, or size: ${path}`);
  }
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      (before.mode & 0o777) !== 0o600 ||
      before.nlink !== 1 ||
      before.size > maxBytes
    ) {
      throw new Error('unsafe production-trust file descriptor');
    }
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      data.length !== after.size ||
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      (current.mode & 0o777) !== 0o600 ||
      current.nlink !== 1
    ) {
      throw new Error('production-trust file changed while being read');
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

function writeNewDurableFile(path: string, data: string): void {
  assertSafeComponents(path);
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publicPem(value: string): string {
  const key = createPublicKey(value);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.type !== 'public' ||
    value.includes('PRIVATE KEY')
  ) {
    throw new Error('production trust requires Ed25519 SPKI public keys');
  }
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

function assertDistinctPublicKeys(identity: ProductionTrustIdentity): void {
  const entries = Object.entries({
    anchor: identity.pinnedPublicKeyPem,
    ...identity.sourcePublicKeys,
  }).map(([name, pem]) => ({
    name,
    der: createPublicKey(publicPem(pem)).export({ type: 'spki', format: 'der' }) as Buffer,
  }));
  for (let left = 0; left < entries.length; left++) {
    for (let right = left + 1; right < entries.length; right++) {
      if (entries[left]!.der.equals(entries[right]!.der)) {
        throw new Error(
          `${entries[left]!.name} and ${entries[right]!.name} must use separate production-trust keys`,
        );
      }
    }
  }
}

function pinBytes(identity: Pick<ProductionTrustIdentity, 'epochId'>, tipDigest: string): string {
  return `${canonicalJson({
    version: TIP_PIN_VERSION,
    epochId: identity.epochId,
    tipDigest: hashSchema.parse(tipDigest),
  })}\n`;
}

function parsePin(bytes: Buffer, epochId: string): string {
  const text = bytes.toString('utf8');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('malformed durable production tip pin');
  }
  const parsed = z
    .object({
      version: z.literal(TIP_PIN_VERSION),
      epochId: hashSchema,
      tipDigest: hashSchema,
    })
    .strict()
    .parse(value);
  if (text !== pinBytes(parsed, parsed.tipDigest) || parsed.epochId !== epochId) {
    throw new Error('non-canonical durable production tip pin or epoch mismatch');
  }
  return parsed.tipDigest;
}

const sleepArray = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(milliseconds: number): void {
  Atomics.wait(sleepArray, 0, 0, milliseconds);
}

interface PinLock {
  fd: number;
  dev: number;
  ino: number;
}

/**
 * Synchronous file-backed external tip storage. A stable, never-renamed lock
 * serializes CAS writers; atomic same-directory rename serializes readers.
 *
 * Crash limit: a process die while holding the lock leaves it behind. This
 * implementation deliberately never breaks that lock or removes a competitor's
 * temp file automatically; explicit operator recovery is required. Rename is
 * the visibility point and directory fsync is the durability point. The anchor
 * record commit and this file update remain separate, non-atomic transactions.
 */
export class FileBackedDurableExternalTipPin implements DurableExternalTipPin {
  readonly pinRoot: string;
  readonly epochId: string;
  readonly pinPath: string;
  readonly lockPath: string;
  readonly lockTimeoutMs: number;
  private unhealthy?: DurablePinUnknownOutcomeError;

  constructor(options: FileBackedDurableTipPinOptions) {
    if (!isAbsolute(options.pinRoot)) throw new Error('pinRoot must be absolute');
    this.pinRoot = resolve(options.pinRoot);
    this.epochId = hashSchema.parse(options.epochId);
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    if (!Number.isSafeInteger(this.lockTimeoutMs) || this.lockTimeoutMs <= 0) {
      throw new Error('lockTimeoutMs must be a positive safe integer');
    }
    this.pinPath = join(this.pinRoot, PIN_NAME);
    this.lockPath = join(this.pinRoot, LOCK_NAME);
    assertPrivateDirectory(this.pinRoot);
    this.current();
  }

  /** Lock-free atomic snapshot: readers see either complete old or new file. */
  current(): string {
    assertPrivateDirectory(this.pinRoot);
    return parsePin(safeReadFile(this.pinPath), this.epochId);
  }

  compareAndSet(expectedGlobalOldTip: string, newRecordDigest: string): DurablePinReceipt {
    const expected = hashSchema.parse(expectedGlobalOldTip);
    const proposed = hashSchema.parse(newRecordDigest);
    if (this.unhealthy) throw this.unhealthy;
    const lock = this.acquireLock();
    let primaryError: unknown;
    let releaseError: unknown;
    let renamed = false;
    let temporaryPath: string | undefined;
    try {
      const actual = this.current();
      if (actual !== expected) {
        throw new DurablePinCasConflictError(expected, actual, proposed);
      }
      temporaryPath = join(
        this.pinRoot,
        `.${PIN_NAME}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`,
      );
      writeNewDurableFile(temporaryPath, pinBytes(this, proposed));
      try {
        renameSync(temporaryPath, this.pinPath);
        renamed = true;
        temporaryPath = undefined;
      } catch (error) {
        throw new DurablePinUnknownOutcomeError(
          expected,
          proposed,
          'pin-rename',
          error,
          this.observedTip(),
        );
      }
      try {
        this.syncDirectory(this.pinRoot, 'pin-commit');
      } catch (error) {
        throw new DurablePinUnknownOutcomeError(
          expected,
          proposed,
          'pin-commit',
          error,
          this.observedTip(),
        );
      }
    } catch (error) {
      primaryError = error;
      if (temporaryPath !== undefined && !renamed) {
        try {
          unlinkSync(temporaryPath);
        } catch {
          /* preserve the primary failure and debris for inspection */
        }
      }
    }

    try {
      this.releaseLock(lock);
    } catch (error) {
      releaseError = error;
    }

    if (primaryError !== undefined || releaseError !== undefined) {
      let failure: unknown = primaryError ?? releaseError;
      if (
        !(failure instanceof DurablePinUnknownOutcomeError) &&
        (renamed || releaseError !== undefined)
      ) {
        failure = new DurablePinUnknownOutcomeError(
          expected,
          proposed,
          releaseError !== undefined ? 'lock-release' : 'pin-commit',
          primaryError === undefined
            ? releaseError
            : new AggregateError([primaryError, releaseError]),
          this.observedTip(),
        );
      }
      if (failure instanceof DurablePinUnknownOutcomeError) this.unhealthy = failure;
      throw failure;
    }
    return { expectedGlobalOldTip: expected, newRecordDigest: proposed };
  }

  /** Override only for fault injection or a platform with stronger sync primitives. */
  protected syncDirectory(
    path: string,
    phase: 'provision' | 'lock-acquire' | 'pin-commit' | 'lock-release',
  ): void {
    void phase;
    fsyncDirectory(path);
  }

  private observedTip(): string | undefined {
    try {
      return this.current();
    } catch {
      return undefined;
    }
  }

  private acquireLock(): PinLock {
    assertPrivateDirectory(this.pinRoot);
    const deadline = performance.now() + this.lockTimeoutMs;
    for (;;) {
      let fd: number;
      try {
        fd = openSync(
          this.lockPath,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            (fsConstants.O_NOFOLLOW ?? 0),
          0o600,
        );
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new Error(
            'durable tip-pin lock exists or is contended; explicit operator recovery is required for a stale lock',
          );
        }
        sleepSync(Math.min(10, remaining));
        continue;
      }
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(
          fd,
          `${canonicalJson({ pid: process.pid, nonce: randomBytes(16).toString('hex') })}\n`,
        );
        fsyncSync(fd);
        const stat = fstatSync(fd);
        this.syncDirectory(this.pinRoot, 'lock-acquire');
        return { fd, dev: stat.dev, ino: stat.ino };
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    }
  }

  private releaseLock(lock: PinLock): void {
    try {
      const opened = fstatSync(lock.fd);
      const current = lstatSync(this.lockPath);
      if (
        !opened.isFile() ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        opened.dev !== lock.dev ||
        opened.ino !== lock.ino ||
        current.dev !== lock.dev ||
        current.ino !== lock.ino ||
        (current.mode & 0o777) !== 0o600 ||
        current.nlink !== 1
      ) {
        throw new Error('durable tip-pin lock was replaced; refusing automatic cleanup');
      }
      unlinkSync(this.lockPath);
      this.syncDirectory(this.pinRoot, 'lock-release');
    } finally {
      closeSync(lock.fd);
    }
  }
}

export type ProductionEvidenceStoreOptions = Omit<
  ConstructorParameters<typeof BlackboxEvidenceStore>[0],
  'trustAnchor' | 'tipPin'
>;
export type ProductionClaimStoreOptions = Omit<BlackboxClaimStoreOptions, 'trustAnchor' | 'tipPin'>;

export interface ProductionTrustCompositionOptions {
  identity: ProductionTrustIdentity;
  trustAnchor: ExternalTrustAnchor;
  tipPin: DurableExternalTipPin;
  now?: () => number;
}

/** Exact constructor-injection boundary shared by policy, evidence, and claims. */
export class ProductionTrustComposition {
  readonly identity: ProductionTrustIdentity;
  readonly trustAnchor: ExternalTrustAnchor;
  readonly tipPin: DurableExternalTipPin;
  private readonly now?: () => number;

  constructor(options: ProductionTrustCompositionOptions) {
    if (!options || typeof options !== 'object')
      throw new Error('production trust composition options are required');
    const identity = productionTrustIdentitySchema.parse(options.identity);
    assertDisjointRoots({
      workspaceRoot: identity.workspaceRoot,
      operatorRoot: identity.operatorRoot,
      trustRoot: identity.trustRoot,
      keyRoot: identity.keyRoot,
      pinRoot: identity.pinRoot,
    });
    for (const root of [
      identity.workspaceRoot,
      identity.operatorRoot,
      identity.trustRoot,
      identity.keyRoot,
      identity.pinRoot,
    ]) {
      assertPrivateDirectory(root);
    }
    identity.pinnedPublicKeyPem = publicPem(identity.pinnedPublicKeyPem);
    for (const kind of ['policy', 'evidence', 'claim'] as const) {
      identity.sourcePublicKeys[kind] = publicPem(identity.sourcePublicKeys[kind]);
    }
    assertDistinctPublicKeys(identity);
    if (!(options.trustAnchor instanceof ExternalTrustAnchor)) {
      throw new Error('an exact ExternalTrustAnchor instance is required for production trust');
    }
    if (
      !options.tipPin ||
      typeof options.tipPin.current !== 'function' ||
      typeof options.tipPin.compareAndSet !== 'function'
    ) {
      throw new Error(
        'an exact synchronous DurableExternalTipPin instance is required for production trust',
      );
    }
    const anchor = options.trustAnchor;
    if (
      anchor.workspaceRoot !== resolve(identity.workspaceRoot) ||
      anchor.operatorRoot !== resolve(identity.operatorRoot) ||
      anchor.trustRoot !== resolve(identity.trustRoot) ||
      anchor.keyRoot !== resolve(identity.keyRoot) ||
      anchor.epochId !== identity.epochId ||
      publicPem(anchor.pinnedPublicKeyPem) !== identity.pinnedPublicKeyPem
    ) {
      throw new Error('production trust anchor is not bound to the provisioned identity');
    }
    if (
      options.tipPin instanceof FileBackedDurableExternalTipPin &&
      (options.tipPin.pinRoot !== resolve(identity.pinRoot) ||
        options.tipPin.epochId !== identity.epochId)
    ) {
      throw new Error('production trust tip pin is not bound to the provisioned identity');
    }
    this.identity = Object.freeze({
      ...identity,
      sourcePublicKeys: Object.freeze({ ...identity.sourcePublicKeys }),
    });
    this.trustAnchor = anchor;
    this.tipPin = options.tipPin;
    this.now = options.now;
    this.assertDurablyCurrent();
  }

  /** Exact options to add to existing production provisioning construction sites. */
  storeOptions(): { trustAnchor: ExternalTrustAnchor; tipPin: DurableExternalTipPin } {
    return { trustAnchor: this.trustAnchor, tipPin: this.tipPin };
  }

  createPolicyStore(): BlackboxPolicyStore {
    const store = new BlackboxPolicyStore(this.identity.operatorRoot, this.storeOptions());
    store.assertTrustConfiguration(this.trustAnchor, this.tipPin);
    return store;
  }

  assertPolicyStore(store: BlackboxPolicyStore): void {
    store.assertTrustConfiguration(this.trustAnchor, this.tipPin);
  }

  createEvidenceStore(options: ProductionEvidenceStoreOptions): BlackboxEvidenceStore {
    return new BlackboxEvidenceStore({ ...options, ...this.storeOptions() });
  }

  createClaimStore(options: ProductionClaimStoreOptions): BlackboxClaimStore {
    return new BlackboxClaimStore({ ...options, ...this.storeOptions() });
  }

  /** Options for an explicit restart; the caller must supply the current durable pin. */
  restartAnchorOptions(): ExternalTrustAnchorOptions {
    return {
      workspaceRoot: this.identity.workspaceRoot,
      operatorRoot: this.identity.operatorRoot,
      trustRoot: this.identity.trustRoot,
      keyRoot: this.identity.keyRoot,
      epochId: this.identity.epochId,
      pinnedPublicKeyPem: this.identity.pinnedPublicKeyPem,
      pinnedTipDigest: this.tipPin.current(),
      sourcePublicKeys: { ...this.identity.sourcePublicKeys },
      ...(this.now ? { now: this.now } : {}),
    };
  }

  /** Read chain and pin under the anchor lock; never repair a mismatch automatically. */
  assertDurablyCurrent(): string {
    return this.trustAnchor.exclusive(() => {
      const tipDigest = this.tipPin.current();
      const current = this.trustAnchor.current();
      const chainTip = current?.recordDigest ?? trustAnchorGenesisTip(this.identity.epochId);
      if (tipDigest !== chainTip) {
        throw new Error(
          `durable production tip ${tipDigest} does not match authenticated chain tip ${chainTip}`,
        );
      }
      return tipDigest;
    });
  }
}

export function composeProductionTrust(
  options: ProductionTrustCompositionOptions,
): ProductionTrustComposition {
  return new ProductionTrustComposition(options);
}

function readSourcePublicKeys(operatorRoot: string): Record<TrustAnchorKind, string> {
  const directory = join(operatorRoot, '.shadow', 'blackbox', 'keys');
  const read = (name: string): string => {
    const value = JSON.parse(safeReadFile(join(directory, name)).toString('utf8')) as {
      publicKey?: unknown;
    };
    if (typeof value.publicKey !== 'string')
      throw new Error(`missing source public key in ${name}`);
    return publicPem(value.publicKey);
  };
  return {
    policy: read('policy-signing-public.pem'),
    evidence: read('evidence-signing-public.json'),
    claim: read('claim-signing-public.json'),
  };
}

/**
 * Explicit host/operator provisioning only. This creates roots and key/pin
 * custody, not policy or run heads. Provisioning is not one transaction: a
 * failure leaves evidence for inspection and must not be blindly retried.
 */
export function provisionProductionTrust(
  options: ProductionTrustProvisionOptions,
): ProductionTrustComposition {
  const roots = {
    workspaceRoot: resolve(options.workspaceRoot),
    operatorRoot: resolve(options.operatorRoot),
    trustRoot: resolve(options.trustRoot),
    keyRoot: resolve(options.keyRoot),
    pinRoot: resolve(options.pinRoot),
  };
  const epochId = hashSchema.parse(options.epochId);
  assertDisjointRoots(roots);
  for (const root of Object.values(roots)) makePrivateDirectory(root);
  assertDisjointRoots(roots);
  for (const root of [roots.trustRoot, roots.keyRoot, roots.pinRoot]) {
    if (readdirSync(root).length !== 0) {
      throw new Error(
        `production trust custody root is not empty: ${root}; use openProductionTrust or explicit recovery`,
      );
    }
  }
  const sourceKeyDirectory = join(roots.operatorRoot, '.shadow', 'blackbox', 'keys');
  for (const name of [
    'policy-signing-private.pem',
    'policy-signing-public.pem',
    'evidence-signing-private.json',
    'evidence-signing-public.json',
    'claim-signing-private.json',
    'claim-signing-public.json',
  ]) {
    if (pathExists(join(sourceKeyDirectory, name))) {
      throw new Error(
        `production source key custody already exists: ${name}; use openProductionTrust`,
      );
    }
  }

  BlackboxPolicyStore.provisionKeyCustody(roots.operatorRoot);
  BlackboxEvidenceStore.provisionKeyCustody(roots.operatorRoot);
  BlackboxClaimStore.provisionKeyCustody(roots.operatorRoot);
  const sourcePublicKeys = readSourcePublicKeys(roots.operatorRoot);
  const anchorPair = generateKeyPairSync('ed25519');
  const pinnedPublicKeyPem = publicPem(
    anchorPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  );
  const identity: ProductionTrustIdentity = {
    version: PRODUCTION_TRUST_VERSION,
    ...roots,
    epochId,
    pinnedPublicKeyPem,
    sourcePublicKeys,
  };
  assertDistinctPublicKeys(identity);
  writeNewDurableFile(
    join(roots.keyRoot, ANCHOR_PRIVATE_KEY_NAME),
    anchorPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  );
  fsyncDirectory(roots.keyRoot);
  const genesis = trustAnchorGenesisTip(epochId);
  writeNewDurableFile(join(roots.pinRoot, PIN_NAME), pinBytes(identity, genesis));
  fsyncDirectory(roots.pinRoot);
  writeNewDurableFile(join(roots.keyRoot, IDENTITY_NAME), `${canonicalJson(identity)}\n`);
  fsyncDirectory(roots.keyRoot);

  const tipPin = new FileBackedDurableExternalTipPin({
    pinRoot: roots.pinRoot,
    epochId,
    ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
  });
  const trustAnchor = new ExternalTrustAnchor({
    workspaceRoot: roots.workspaceRoot,
    operatorRoot: roots.operatorRoot,
    trustRoot: roots.trustRoot,
    keyRoot: roots.keyRoot,
    epochId,
    pinnedPublicKeyPem,
    pinnedTipDigest: genesis,
    sourcePublicKeys,
    ...(options.now ? { now: options.now } : {}),
  });
  return composeProductionTrust({
    identity,
    trustAnchor,
    tipPin,
    ...(options.now ? { now: options.now } : {}),
  });
}

/** Reopen only complete operator-provisioned custody; never mint missing roots or keys. */
export function openProductionTrust(
  options: OpenProductionTrustOptions,
): ProductionTrustComposition {
  if (!isAbsolute(options.keyRoot)) throw new Error('keyRoot must be absolute');
  const keyRoot = resolve(options.keyRoot);
  assertPrivateDirectory(keyRoot);
  const identityText = safeReadFile(join(keyRoot, IDENTITY_NAME)).toString('utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(identityText);
  } catch {
    throw new Error('malformed production trust identity metadata');
  }
  const identity = productionTrustIdentitySchema.parse(raw);
  if (identityText !== `${canonicalJson(identity)}\n` || identity.keyRoot !== keyRoot) {
    throw new Error('non-canonical production trust identity metadata or keyRoot mismatch');
  }
  assertDisjointRoots({
    workspaceRoot: identity.workspaceRoot,
    operatorRoot: identity.operatorRoot,
    trustRoot: identity.trustRoot,
    keyRoot: identity.keyRoot,
    pinRoot: identity.pinRoot,
  });
  for (const root of [
    identity.workspaceRoot,
    identity.operatorRoot,
    identity.trustRoot,
    identity.keyRoot,
    identity.pinRoot,
  ]) {
    assertPrivateDirectory(root);
  }
  if (!pathExists(join(identity.trustRoot, 'records'))) {
    throw new Error(
      'production trust anchor records are missing; refusing to create them during open',
    );
  }
  const tipPin = new FileBackedDurableExternalTipPin({
    pinRoot: identity.pinRoot,
    epochId: identity.epochId,
    ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
  });
  const trustAnchor = new ExternalTrustAnchor(
    {
      workspaceRoot: identity.workspaceRoot,
      operatorRoot: identity.operatorRoot,
      trustRoot: identity.trustRoot,
      keyRoot: identity.keyRoot,
      epochId: identity.epochId,
      pinnedPublicKeyPem: identity.pinnedPublicKeyPem,
      pinnedTipDigest: tipPin.current(),
      sourcePublicKeys: identity.sourcePublicKeys,
      ...(options.now ? { now: options.now } : {}),
    },
    undefined,
    'open-existing',
  );
  return composeProductionTrust({
    identity,
    trustAnchor,
    tipPin,
    ...(options.now ? { now: options.now } : {}),
  });
}

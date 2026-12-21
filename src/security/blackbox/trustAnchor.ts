import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  engagementSpecSchema,
  sha256,
  signedHeadSchema,
} from './contract.js';

/**
 * Independent external monotonic anchor for authenticated black-box heads.
 *
 * The anchor private key is never generated here. An operator must provision it
 * at keyRoot/trust-anchor-private.pem (0600), outside workspaceRoot,
 * operatorRoot, and trustRoot, and pin its SPKI public key in host configuration.
 * pinnedTipDigest is an additional external freshness pin. It must be advanced
 * out-of-band after every publish; without it, restoration of a complete older
 * trust root is not detectable after restart.
 *
 * This module does not update source heads. Source-chain completeness and the
 * atomicity between a source-head write and this anchor commit remain store
 * integration responsibilities. O_EXCL locking coordinates cooperating local
 * publishers only; it is not a defense against non-cooperating filesystem
 * writers or an attacker who can replace both the trust root and external pins.
 */

export const TRUST_ANCHOR_VERSION = 'blackbox-trust-anchor-v1' as const;
export const TRUST_ANCHOR_RECORD_DOMAIN = 'blackbox-trust-anchor-record-v1';
export const TRUST_ANCHOR_DIGEST_DOMAIN = 'blackbox-trust-anchor-digest-v1';
export const TRUST_ANCHOR_HEAD_DOMAIN = 'blackbox-trust-anchor-exact-head-v1';
export const TRUST_ANCHOR_GENESIS_DOMAIN = 'blackbox-trust-anchor-genesis-v1';
export const TRUST_ANCHOR_RECOVERY_DOMAIN = 'blackbox-trust-anchor-recovery-v1';

const CLAIM_HEAD_DOMAIN = 'blackbox-claim-head-v1';
const POLICY_HEAD_DOMAIN = 'blackbox-policy-envelope-v1';
const PRIVATE_KEY_NAME = 'trust-anchor-private.pem';
const LOCK_NAME = 'anchor.lock';
const RECORDS_NAME = 'records';
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_RECORDS = 100_000;
const KINDS = ['policy', 'evidence', 'claim'] as const;

export type TrustAnchorKind = (typeof KINDS)[number];
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const runIdSchema = z.string().regex(/^run_[a-f0-9]{32}$/);
const safeNonNegativeSchema = z.number().int().nonnegative().refine(Number.isSafeInteger);
const safeHeadSequenceSchema = z.number().int().min(-1).refine(Number.isSafeInteger);

export const trustAnchorRecordSchema = z.object({
  version: z.literal(TRUST_ANCHOR_VERSION),
  epochId: hashSchema,
  kind: z.enum(KINDS),
  runId: runIdSchema,
  engagementId: z.string().min(1).max(200),
  policyGeneration: safeNonNegativeSchema,
  policyDigest: hashSchema,
  /** Native evidence/claim headHash; exact envelope digest for policy. */
  headHash: hashSchema,
  /** Native evidence/claim sequence; policyGeneration for the policy adapter. */
  headSequence: safeHeadSequenceSchema,
  /** Domain-separated digest of the complete signed source head/envelope. */
  exactHeadDigest: hashSchema,
  /** Exact-head digest of the preceding record in the same kind/run/engagement stream. */
  previousSourceHeadDigest: hashSchema.nullable(),
  /** Global anchor sequence, contiguous from zero within an epoch. */
  sequence: safeNonNegativeSchema,
  previousAnchorDigest: hashSchema,
  publicKeyId: hashSchema,
  createdAt: safeNonNegativeSchema,
  signature: z.string().regex(/^[a-f0-9]{128}$/),
}).strict().refine((record) => record.kind !== 'policy' ||
  record.headSequence === record.policyGeneration, {
  message: 'policy headSequence must equal policyGeneration',
});

export type TrustAnchorRecord = z.infer<typeof trustAnchorRecordSchema>;
type UnsignedTrustAnchorRecord = Omit<TrustAnchorRecord, 'signature'>;

const signedClaimHeadSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  runId: runIdSchema,
  engagementId: z.string().min(1).max(200),
  policyGeneration: safeNonNegativeSchema,
  policyDigest: hashSchema,
  sequence: safeHeadSequenceSchema,
  headHash: hashSchema,
  claimCount: safeNonNegativeSchema,
  createdAt: safeNonNegativeSchema,
  publicKeyId: hashSchema,
  signature: z.string().regex(/^[a-f0-9]{128}$/),
}).strict();

const policyEnvelopeSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  spec: engagementSpecSchema,
  publicKeyId: hashSchema,
  signature: z.string().regex(/^[a-f0-9]{128}$/),
  revokedAt: safeNonNegativeSchema.optional(),
  revocationReason: z.string().min(1).max(1000).optional(),
}).strict().refine((value) => value.revocationReason === undefined || value.revokedAt !== undefined, {
  message: 'revocationReason requires revokedAt',
});

export interface AnchorHeadInput {
  kind: TrustAnchorKind;
  runId: string;
  engagementId: string;
  policyGeneration: number;
  policyDigest: string;
  headHash: string;
  headSequence: number;
  /** Expected exact-head digest at this stream's tip, or null for its genesis. */
  previousSourceHeadDigest: string | null;
  /** Complete signed source head/envelope, not only its reusable headHash. */
  head: unknown;
}

export interface AuthenticatedAnchorHead {
  kind: TrustAnchorKind;
  runId: string;
  engagementId: string;
  policyGeneration: number;
  policyDigest: string;
  headHash: string;
  headSequence: number;
  previousSourceHeadDigest: string | null;
  exactHeadDigest: string;
  head: unknown;
}

export interface ExternalTrustAnchorOptions {
  workspaceRoot: string;
  operatorRoot: string;
  /** Dedicated append-only anchor root; pairwise disjoint from every other root. */
  trustRoot: string;
  /** Dedicated private-key root; pairwise disjoint from every other root. */
  keyRoot: string;
  epochId: string;
  /** Host-pinned SPKI public key. Record-supplied key IDs are never authoritative. */
  pinnedPublicKeyPem: string;
  /** Externally maintained tip pin; use trustAnchorGenesisTip(epochId) initially. */
  pinnedTipDigest: string;
  /** Independently pinned source verification keys, one for each head kind. */
  sourcePublicKeys: Readonly<Record<TrustAnchorKind, string>>;
  now?: () => number;
}

export type AnchorStreamHeadInput = Omit<AnchorHeadInput, 'previousSourceHeadDigest'>;

export interface AnchoredHead {
  record: TrustAnchorRecord;
  recordDigest: string;
  head: unknown;
}

export interface AnchorChainVerification {
  records: TrustAnchorRecord[];
  tip: TrustAnchorRecord | null;
  tipDigest: string;
}

export const recoverySourceHeadSchema = z.object({
  kind: z.enum(KINDS),
  runId: runIdSchema,
  engagementId: z.string().min(1).max(200),
  exactHeadDigest: hashSchema,
}).strict();

export const recoveryTicketSchema = z.object({
  version: z.literal(TRUST_ANCHOR_VERSION),
  action: z.literal('new-epoch'),
  workspaceRoot: z.string().min(1).max(4096),
  operatorRoot: z.string().min(1).max(4096),
  previousTrustRoot: z.string().min(1).max(4096),
  previousEpochId: hashSchema,
  previousTipDigest: hashSchema,
  previousAnchorPublicKeyId: hashSchema,
  newTrustRoot: z.string().min(1).max(4096),
  newKeyRoot: z.string().min(1).max(4096),
  newEpochId: hashSchema,
  newAnchorPublicKeyId: hashSchema,
  recoveryPublicKeyId: hashSchema,
  sourcePublicKeyIds: z.object({
    policy: hashSchema,
    evidence: hashSchema,
    claim: hashSchema,
  }).strict(),
  /** Exact source snapshots the recovery signer authorizes for explicit republication. */
  recoveredHeads: z.array(recoverySourceHeadSchema).max(10_000).optional(),
  nonce: hashSchema,
  issuedAt: safeNonNegativeSchema,
  expiresAt: safeNonNegativeSchema,
  signature: z.string().regex(/^[a-f0-9]{128}$/),
}).strict();

export type RecoveryTicket = z.infer<typeof recoveryTicketSchema>;
export type UnsignedRecoveryTicket = Omit<RecoveryTicket, 'signature'>;

export interface RecoverTrustAnchorOptions extends Omit<ExternalTrustAnchorOptions,
  'epochId' | 'pinnedTipDigest'> {
  previousTrustRoot: string;
  previousEpochId: string;
  previousTipDigest: string;
  previousAnchorPublicKeyPem: string;
  recoveryPublicKeyPem: string;
  ticket: unknown;
}

/**
 * Re-attach a signed recovery ticket to an existing target after restart.
 * targetPinnedTipDigest must be the host's current durable pin for the target
 * chain; use trustAnchorGenesisTip(ticket.newEpochId) only for an empty target.
 * It is never inferred from previousTipDigest, which authenticates the old epoch.
 */
export interface AttachRecoveryTicketOptions extends RecoverTrustAnchorOptions {
  targetPinnedTipDigest: string;
}

export interface DurablePinReceipt {
  readonly expectedGlobalOldTip: string;
  readonly newRecordDigest: string;
}

/**
 * Host-owned durable external tip storage. current() must be a synchronous
 * atomic read. compareAndSet() must be a synchronous atomic compare-and-set
 * that durably persists success before returning and fails if the expected old
 * tip is not current. The anchor cannot make its record commit and this
 * independent storage update atomic.
 */
export interface DurableExternalTipPin {
  current(): string;
  compareAndSet(expectedGlobalOldTip: string, newRecordDigest: string): DurablePinReceipt;
}

type AnchorPathOptions = Pick<ExternalTrustAnchorOptions,
  'workspaceRoot' | 'operatorRoot' | 'trustRoot' | 'keyRoot'>;

/** Normalize once at the trust boundary; all later validation and I/O uses these paths. */
function normalizeAnchorPaths<T extends AnchorPathOptions>(options: T): T {
  return {
    ...options,
    workspaceRoot: resolve(options.workspaceRoot),
    operatorRoot: resolve(options.operatorRoot),
    trustRoot: resolve(options.trustRoot),
    keyRoot: resolve(options.keyRoot),
  } as unknown as T;
}

function normalizeRecoveryPaths<T extends RecoverTrustAnchorOptions>(options: T): T {
  return {
    ...normalizeAnchorPaths(options),
    previousTrustRoot: resolve(options.previousTrustRoot),
  } as unknown as T;
}

/** The anchor record committed, but the independent external-pin outcome is unknown. */
export class DurableTipPinHandoffError extends Error {
  readonly anchorCommitted = true;
  readonly externalPinOutcome = 'unknown' as const;
  readonly oldTipDigest: string;
  readonly newRecordDigest: string;
  lockReleaseError?: unknown;

  constructor(oldTipDigest: string, newRecordDigest: string, cause: unknown) {
    super(`anchor record ${newRecordDigest} committed after tip ${oldTipDigest}; durable external tip-pin outcome is unknown`, { cause });
    this.name = 'DurableTipPinHandoffError';
    this.oldTipDigest = oldTipDigest;
    this.newRecordDigest = newRecordDigest;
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
  const root = parse(absolute).root;
  const rel = relative(root, absolute);
  let current = root;
  if (rel === '') return;
  for (const component of rel.split(sep)) {
    current = join(current, component);
    if (!pathExists(current)) continue;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink trust-anchor path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) {
      throw new Error(`non-directory trust-anchor path ancestor: ${current}`);
    }
  }
}

function physicalPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  const suffix: string[] = [];
  while (!pathExists(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    suffix.unshift(basename(existing));
    existing = parent;
  }
  return resolve(realpathSync(existing), ...suffix);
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
      if (inside(leftPath, rightPath) || inside(rightPath, leftPath) ||
          inside(physicalPath(leftPath), physicalPath(rightPath)) ||
          inside(physicalPath(rightPath), physicalPath(leftPath))) {
        throw new Error(`${leftName} and ${rightName} must be pairwise disjoint`);
      }
    }
  }
}

function assertPrivateDirectory(path: string): void {
  assertSafeComponents(path);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`trust-anchor root is not a real directory: ${path}`);
  }
  if ((stat.mode & 0o777) !== 0o700) throw new Error(`trust-anchor directory must be 0700: ${path}`);
}

function safeReadFile(path: string, maxBytes: number): Buffer {
  assertSafeComponents(path);
  const beforePath = lstatSync(path);
  if (!beforePath.isFile() || beforePath.isSymbolicLink()) {
    throw new Error(`trust-anchor path is not a regular file: ${path}`);
  }
  if ((beforePath.mode & 0o777) !== 0o600 || beforePath.nlink !== 1 || beforePath.size > maxBytes) {
    throw new Error(`unsafe trust-anchor file mode, links, or size: ${path}`);
  }
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || (before.mode & 0o777) !== 0o600 || before.nlink !== 1 || before.size > maxBytes) {
      throw new Error('unsafe trust-anchor file descriptor');
    }
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || data.length !== after.size ||
        !current.isFile() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino ||
        (current.mode & 0o777) !== 0o600 || current.nlink !== 1) {
      throw new Error('trust-anchor file changed while being read');
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

function fsyncDirectory(path: string): void {
  assertSafeComponents(path);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error('trust-anchor fsync target is not a directory');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publicKey(pem: string): KeyObject {
  if (!pem.includes('-----BEGIN PUBLIC KEY-----') || pem.includes('PRIVATE KEY')) {
    throw new Error('pinned key must be an SPKI public key, not private material');
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'public') {
    throw new Error('trust-anchor keys must be Ed25519 public keys');
  }
  return key;
}

function publicDer(key: KeyObject): Buffer {
  return key.export({ type: 'spki', format: 'der' }) as Buffer;
}

function assertPairwiseDistinctKeys(keys: Readonly<Record<string, string>>): void {
  const entries = Object.entries(keys).map(([name, pem]) => ({ name, der: publicDer(publicKey(pem)) }));
  for (let left = 0; left < entries.length; left++) {
    for (let right = left + 1; right < entries.length; right++) {
      if (entries[left]!.der.equals(entries[right]!.der)) {
        throw new Error(`${entries[left]!.name} and ${entries[right]!.name} must use separate keys; pairwise key reuse is forbidden`);
      }
    }
  }
}

export function trustAnchorKeyId(publicKeyPem: string): string {
  return sha256(publicDer(publicKey(publicKeyPem)));
}

function signatureValid(key: KeyObject, payload: string, signature: string): boolean {
  try {
    return cryptoVerify(null, Buffer.from(payload), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

function assertCanonicalRepresentation(parsed: unknown, original: unknown): void {
  if (canonicalJson(parsed) !== canonicalJson(original)) {
    throw new Error('non-canonical or default-repaired signed representation');
  }
}

export function trustAnchorGenesisTip(epochId: string): string {
  const parsed = hashSchema.parse(epochId);
  return sha256(canonicalJson({ domain: TRUST_ANCHOR_GENESIS_DOMAIN, epochId: parsed }));
}

export function digestExactHead(kind: TrustAnchorKind, head: unknown): string {
  const parsedKind = z.enum(KINDS).parse(kind);
  return sha256(canonicalJson({
    domain: TRUST_ANCHOR_HEAD_DOMAIN,
    payload: { kind: parsedKind, head },
  }));
}

function unsignedRecord(record: TrustAnchorRecord): UnsignedTrustAnchorRecord {
  const { signature: _signature, ...unsigned } = record;
  return unsigned;
}

function recordSigningPayload(record: UnsignedTrustAnchorRecord): string {
  return canonicalJson({ domain: TRUST_ANCHOR_RECORD_DOMAIN, payload: record });
}

function recordDigestParsed(record: TrustAnchorRecord): string {
  return sha256(canonicalJson({ domain: TRUST_ANCHOR_DIGEST_DOMAIN, payload: record }));
}

export function digestAnchorRecord(record: unknown): string {
  return recordDigestParsed(trustAnchorRecordSchema.parse(record));
}

function verifyRecordWithKey(
  value: unknown,
  key: KeyObject,
  keyId: string,
  epochId: string,
): { record: TrustAnchorRecord; recordDigest: string } {
  const record = trustAnchorRecordSchema.parse(value);
  assertCanonicalRepresentation(record, value);
  if (record.epochId !== epochId) throw new Error('trust-anchor epoch mismatch');
  if (record.publicKeyId !== keyId) throw new Error('trust-anchor public key identity mismatch');
  if (!signatureValid(key, recordSigningPayload(unsignedRecord(record)), record.signature)) {
    throw new Error('trust-anchor record signature verification failed');
  }
  return { record, recordDigest: recordDigestParsed(record) };
}

/** Pure record authentication; this does not establish freshness by itself. */
export function verifyAnchorRecord(
  record: unknown,
  options: { pinnedPublicKeyPem: string; epochId: string },
): string {
  const key = publicKey(options.pinnedPublicKeyPem);
  return verifyRecordWithKey(record, key, trustAnchorKeyId(options.pinnedPublicKeyPem), options.epochId).recordDigest;
}

function streamKey(record: Pick<TrustAnchorRecord, 'kind' | 'runId' | 'engagementId'>): string {
  return canonicalJson([record.kind, record.runId, record.engagementId]);
}

/**
 * Pure hash-chain, signature, sequence, replay, and per-stream fork checks.
 * Freshness exists only when pinnedTipDigest is supplied by the operator.
 */
export function verifyAnchorChain(
  values: unknown[],
  options: { pinnedPublicKeyPem: string; epochId: string; pinnedTipDigest?: string },
): AnchorChainVerification {
  if (values.length > MAX_RECORDS) throw new Error('trust-anchor record count exceeds limit');
  const key = publicKey(options.pinnedPublicKeyPem);
  const keyId = trustAnchorKeyId(options.pinnedPublicKeyPem);
  const genesis = trustAnchorGenesisTip(options.epochId);
  const records: TrustAnchorRecord[] = [];
  const streams = new Map<string, TrustAnchorRecord>();
  let previousDigest = genesis;
  let previousCreatedAt = 0;

  for (let index = 0; index < values.length; index++) {
    const verified = verifyRecordWithKey(values[index], key, keyId, options.epochId);
    const { record } = verified;
    if (record.sequence !== index) throw new Error('trust-anchor sequence is not contiguous');
    if (record.previousAnchorDigest !== previousDigest) throw new Error('trust-anchor fork: previous digest mismatch');
    if (record.createdAt < previousCreatedAt) throw new Error('trust-anchor timestamp moved backwards');

    const stream = streamKey(record);
    const previousSource = streams.get(stream);
    const expectedSourceDigest = previousSource?.exactHeadDigest ?? null;
    if (record.previousSourceHeadDigest !== expectedSourceDigest) {
      throw new Error('trust-anchor source fork: previous source digest mismatch');
    }
    if (previousSource) {
      if (previousSource.exactHeadDigest === record.exactHeadDigest) {
        throw new Error('trust-anchor replay: duplicate exact head');
      }
      if (record.policyGeneration < previousSource.policyGeneration) {
        throw new Error('stale trust-anchor policy generation');
      }
      if (record.policyGeneration === previousSource.policyGeneration &&
          record.policyDigest !== previousSource.policyDigest) {
        throw new Error('trust-anchor policy replaced at the same generation');
      }
      if (record.headSequence < previousSource.headSequence) {
        throw new Error('stale trust-anchor head sequence');
      }
      if (record.headSequence === previousSource.headSequence) {
        throw new Error('trust-anchor head replaced at the same sequence');
      }
    }

    records.push(record);
    streams.set(stream, record);
    previousDigest = verified.recordDigest;
    previousCreatedAt = record.createdAt;
  }

  if (options.pinnedTipDigest !== undefined && options.pinnedTipDigest !== previousDigest) {
    throw new Error('trust-anchor tip mismatch: rollback, full rewrite, or wrong external pin');
  }
  return {
    records,
    tip: records.at(-1) ?? null,
    tipDigest: previousDigest,
  };
}

/** Authenticate a source head and normalize its explicit host-supplied binding. */
export function authenticateAnchorHead(
  input: AnchorHeadInput,
  sourcePublicKeyPem: string,
): AuthenticatedAnchorHead {
  const kind = z.enum(KINDS).parse(input.kind);
  const runId = runIdSchema.parse(input.runId);
  const engagementId = z.string().min(1).max(200).parse(input.engagementId);
  const policyGeneration = safeNonNegativeSchema.parse(input.policyGeneration);
  const policyDigest = hashSchema.parse(input.policyDigest);
  const headHash = hashSchema.parse(input.headHash);
  const headSequence = safeHeadSequenceSchema.parse(input.headSequence);
  const previousSourceHeadDigest = input.previousSourceHeadDigest === null
    ? null
    : hashSchema.parse(input.previousSourceHeadDigest);
  const key = publicKey(sourcePublicKeyPem);
  const sourceKeyId = trustAnchorKeyId(sourcePublicKeyPem);
  let head: unknown;
  let payload: string;
  let signature: string;
  let exactHeadDigest: string;

  if (kind === 'evidence') {
    const parsed = signedHeadSchema.parse(input.head);
    assertCanonicalRepresentation(parsed, input.head);
    if (parsed.publicKeyId !== sourceKeyId || parsed.runId !== runId ||
        parsed.policyGeneration !== policyGeneration || parsed.policyDigest !== policyDigest ||
        parsed.headHash !== headHash || parsed.sequence !== headSequence) {
      throw new Error('evidence head binding or source key mismatch');
    }
    const { signature: sourceSignature, ...unsigned } = parsed;
    payload = canonicalJson(unsigned);
    signature = sourceSignature;
    head = parsed;
    exactHeadDigest = digestExactHead(kind, parsed);
  } else if (kind === 'claim') {
    const parsed = signedClaimHeadSchema.parse(input.head);
    assertCanonicalRepresentation(parsed, input.head);
    if (parsed.publicKeyId !== sourceKeyId || parsed.runId !== runId ||
        parsed.engagementId !== engagementId || parsed.policyGeneration !== policyGeneration ||
        parsed.policyDigest !== policyDigest || parsed.headHash !== headHash || parsed.sequence !== headSequence) {
      throw new Error('claim head binding or source key mismatch');
    }
    const { signature: sourceSignature, ...unsigned } = parsed;
    payload = canonicalJson({ domain: CLAIM_HEAD_DOMAIN, payload: unsigned });
    signature = sourceSignature;
    head = parsed;
    exactHeadDigest = digestExactHead(kind, parsed);
  } else {
    const parsed = policyEnvelopeSchema.parse(input.head);
    assertCanonicalRepresentation(parsed, input.head);
    const digestInput = { ...parsed.spec, policyDigest: '' };
    if (sha256(canonicalJson(digestInput)) !== parsed.spec.policyDigest ||
        parsed.publicKeyId !== sourceKeyId || parsed.spec.engagementId !== engagementId ||
        parsed.spec.policyGeneration !== policyGeneration || parsed.spec.policyDigest !== policyDigest ||
        headSequence !== policyGeneration) {
      throw new Error('policy head binding, digest, or source key mismatch');
    }
    exactHeadDigest = digestExactHead(kind, parsed);
    if (headHash !== exactHeadDigest) throw new Error('policy headHash must be the exact envelope digest');
    const { signature: sourceSignature, ...unsigned } = parsed;
    payload = canonicalJson({ domain: POLICY_HEAD_DOMAIN, payload: unsigned });
    signature = sourceSignature;
    head = parsed;
  }

  if (!signatureValid(key, payload, signature)) throw new Error('source head signature verification failed');
  return {
    kind,
    runId,
    engagementId,
    policyGeneration,
    policyDigest,
    headHash,
    headSequence,
    previousSourceHeadDigest,
    exactHeadDigest,
    head,
  };
}

export function recoveryTicketSigningPayload(ticket: UnsignedRecoveryTicket): string {
  return canonicalJson({ domain: TRUST_ANCHOR_RECOVERY_DOMAIN, payload: ticket });
}

/** Pure recovery-ticket authentication. Root, expiry, and replay checks are separate. */
export function verifyRecoveryTicket(ticket: unknown, recoveryPublicKeyPem: string): RecoveryTicket {
  const parsed = recoveryTicketSchema.parse(ticket);
  assertCanonicalRepresentation(parsed, ticket);
  const key = publicKey(recoveryPublicKeyPem);
  const { signature, ...unsigned } = parsed;
  const payload = recoveryTicketSigningPayload(unsigned);
  if (!signatureValid(key, payload, signature)) throw new Error('recovery ticket signature verification failed');
  return parsed;
}

interface AnchorKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyId: string;
}

interface LockHandle {
  fd: number;
  path: string;
}

const SIGNED_RECOVERY_TICKETS = new WeakMap<ExternalTrustAnchor, RecoveryTicket>();
const VERIFIED_RECOVERY_ATTACHMENT = Symbol('verified-recovery-attachment');
interface VerifiedRecoveryAttachment {
  readonly brand: typeof VERIFIED_RECOVERY_ATTACHMENT;
  readonly ticket: RecoveryTicket;
}

function verifiedRecoveryAttachment(ticket: RecoveryTicket): VerifiedRecoveryAttachment {
  return { brand: VERIFIED_RECOVERY_ATTACHMENT, ticket: structuredClone(ticket) };
}

export const GLOBAL_POLICY_ANCHOR_RUN_ID = `run_${'0'.repeat(32)}` as const;

/** Host-only stateful publisher/verifier. All operations re-read and re-pin the tip. */
export class ExternalTrustAnchor {
  /** Re-attach verified recovery authority to an existing target after restart. */
  static attachRecoveryTicket(options: AttachRecoveryTicketOptions): ExternalTrustAnchor {
    options = normalizeRecoveryPaths(options);
    const ticket = validateRecoveryConfiguration(options);
    if (!pathExists(options.trustRoot)) {
      throw new Error('recovery target is absent; use recoverTrustAnchor for initial epoch creation');
    }
    const anchor = new ExternalTrustAnchor({
      workspaceRoot: options.workspaceRoot,
      operatorRoot: options.operatorRoot,
      trustRoot: options.trustRoot,
      keyRoot: options.keyRoot,
      epochId: ticket.newEpochId,
      pinnedPublicKeyPem: options.pinnedPublicKeyPem,
      pinnedTipDigest: options.targetPinnedTipDigest,
      sourcePublicKeys: options.sourcePublicKeys,
      now: options.now,
    }, verifiedRecoveryAttachment(ticket), 'open-existing');
    return anchor;
  }

  readonly workspaceRoot: string;
  readonly operatorRoot: string;
  readonly trustRoot: string;
  readonly keyRoot: string;
  readonly epochId: string;
  readonly pinnedPublicKeyPem: string;
  readonly recordsPath: string;
  readonly privateKeyPath: string;
  private readonly lockPath: string;
  private readonly sourcePublicKeys: Readonly<Record<TrustAnchorKind, string>>;
  private readonly now: () => number;
  private trustedTipDigest: string;
  private activeLock?: LockHandle;
  private durableHandoffFailure?: DurableTipPinHandoffError;
  private durableCommit?: { oldTipDigest: string; newRecordDigest?: string };
  private readonly initializationMode: 'create' | 'open-existing';

  constructor(
    options: ExternalTrustAnchorOptions,
    attachment?: VerifiedRecoveryAttachment,
    initializationMode: 'create' | 'open-existing' = 'create',
  ) {
    options = normalizeAnchorPaths(options);
    this.initializationMode = initializationMode;
    if (attachment !== undefined && attachment.brand !== VERIFIED_RECOVERY_ATTACHMENT) {
      throw new Error('recovery attachment requires verified ticket configuration');
    }
    this.workspaceRoot = resolve(options.workspaceRoot);
    this.operatorRoot = resolve(options.operatorRoot);
    this.trustRoot = resolve(options.trustRoot);
    this.keyRoot = resolve(options.keyRoot);
    this.epochId = hashSchema.parse(options.epochId);
    this.pinnedPublicKeyPem = options.pinnedPublicKeyPem;
    this.sourcePublicKeys = { ...options.sourcePublicKeys };
    this.now = options.now ?? Date.now;
    this.trustedTipDigest = hashSchema.parse(options.pinnedTipDigest);
    this.recordsPath = join(this.trustRoot, RECORDS_NAME);
    this.privateKeyPath = join(this.keyRoot, PRIVATE_KEY_NAME);
    this.lockPath = join(this.trustRoot, LOCK_NAME);
    for (const kind of KINDS) {
      if (typeof this.sourcePublicKeys[kind] !== 'string') {
        throw new Error(`missing pinned ${kind} source public key`);
      }
    }
    assertPairwiseDistinctKeys({
      policy: this.sourcePublicKeys.policy,
      evidence: this.sourcePublicKeys.evidence,
      claim: this.sourcePublicKeys.claim,
      anchor: this.pinnedPublicKeyPem,
    });
    this.withLock(() => {
      const chain = this.readChain(this.trustedTipDigest);
      if (attachment !== undefined) {
        assertAuthorizedRecoveryChain(attachment.ticket, chain);
        SIGNED_RECOVERY_TICKETS.set(this, structuredClone(attachment.ticket));
      }
    });
  }

  /** Ticket proof exists only on an instance recovered or explicitly re-attached. */
  get signedRecoveryTicket(): RecoveryTicket | undefined {
    const ticket = SIGNED_RECOVERY_TICKETS.get(this);
    return ticket === undefined ? undefined : structuredClone(ticket);
  }

  /**
   * Serialize a complete store source-snapshot/read-write transaction with the
   * anchor commit. Calls are reentrant on this instance so policy/evidence/claim
   * composition can nest authenticated reads while retaining the same lock.
   * Separate instances do not share reentrancy; cooperating writers must use a
   * current external tip and must never nest different instances on one root.
   */
  exclusive<T>(operation: () => T): T {
    return this.withLock(operation);
  }

  /** Return the current authenticated tip, or null only at explicit epoch genesis. */
  current(): { record: TrustAnchorRecord; recordDigest: string } | null {
    return this.withLock(() => {
      const chain = this.readChain(this.trustedTipDigest);
      return chain.tip === null ? null : {
        record: chain.tip,
        recordDigest: chain.tipDigest,
      };
    });
  }

  /** Return the latest record in one exact (kind, run, engagement) stream. */
  streamTip(kind: TrustAnchorKind, runId: string, engagementId: string): {
    record: TrustAnchorRecord;
    recordDigest: string;
  } | null {
    return this.withLock(() => {
      const chain = this.readChain(this.trustedTipDigest);
      const stream = streamKey({ kind, runId, engagementId });
      const tip = chain.records.findLast((record) => streamKey(record) === stream);
      return tip === undefined ? null : { record: tip, recordDigest: recordDigestParsed(tip) };
    });
  }

  /**
   * Compare-and-append one authenticated head. The returned recordDigest is the
   * new external pin the operator must durably store outside attacker scope.
   * A crash after the no-replace link has an unknown-to-caller commit outcome;
   * this method never rolls it back or breaks a leftover lock.
   */
  publish(expectedTipDigest: string, input: AnchorHeadInput): AnchoredHead {
    return this.withLock(() => {
      const expected = hashSchema.parse(expectedTipDigest);
      const chain = this.readChain(this.trustedTipDigest);
      if (expected !== this.trustedTipDigest || expected !== chain.tipDigest) {
        throw new Error('compare-and-append expected tip mismatch');
      }
      return this.publishAuthenticated(chain, input);
    });
  }

  /** Atomically derive the stream parent and current global tip, then append. */
  publishStreamHead(input: AnchorStreamHeadInput): AnchoredHead {
    return this.withLock(() => {
      const chain = this.readChain(this.trustedTipDigest);
      const stream = streamKey(input);
      const previous = chain.records.findLast((record) => streamKey(record) === stream);
      return this.publishAuthenticated(chain, {
        ...input,
        previousSourceHeadDigest: previous?.exactHeadDigest ?? null,
      });
    });
  }

  /**
   * Publish and synchronously hand the new global tip to host-owned durable storage.
   * The host pin is checked against both this instance and the re-read chain before
   * publication, then compare-and-set from that exact old pin to the new recordDigest.
   *
   * Anchor-record commit and external-pin advancement are NOT atomic. A process crash
   * between them leaves an unknown external-pin outcome. Before anchor commit the
   * host pin remains old and no record exists. After anchor commit but before/during
   * CAS, the record exists and the host pin may be old or new. After CAS but before
   * return or lock release, both may be new while the caller still sees failure.
   * DurableTipPinHandoffError carries both digests after any post-link failure;
   * never roll back automatically. Restart with the stale pin fails closed and
   * requires explicit operator reconciliation or signed recovery.
   */
  publishStreamHeadDurably(input: AnchorStreamHeadInput, tipPin: DurableExternalTipPin): AnchoredHead {
    const commit: { oldTipDigest: string; newRecordDigest?: string } = {
      oldTipDigest: this.trustedTipDigest,
    };
    this.durableCommit = commit;
    try {
      return this.withLock(() => {
        const chain = this.readChain(this.trustedTipDigest);
        const expectedTipDigest = hashSchema.parse(tipPin.current());
        commit.oldTipDigest = expectedTipDigest;
        if (expectedTipDigest !== this.trustedTipDigest || expectedTipDigest !== chain.tipDigest) {
          throw new Error('durable external tip-pin is stale or does not match the authenticated chain');
        }
        const stream = streamKey(input);
        const previous = chain.records.findLast((record) => streamKey(record) === stream);
        let committedDigest: string | undefined;
        try {
          const published = this.publishAuthenticated(chain, {
            ...input,
            previousSourceHeadDigest: previous?.exactHeadDigest ?? null,
          }, (recordDigest) => {
            committedDigest = recordDigest;
            commit.newRecordDigest = recordDigest;
          });
          const receipt = tipPin.compareAndSet(expectedTipDigest, published.recordDigest);
          if (receipt === null || typeof receipt !== 'object' ||
              hashSchema.parse(receipt.expectedGlobalOldTip) !== expectedTipDigest ||
              hashSchema.parse(receipt.newRecordDigest) !== published.recordDigest ||
              hashSchema.parse(tipPin.current()) !== published.recordDigest) {
            throw new Error('durable external tip-pin did not advance to the committed recordDigest');
          }
          return published;
        } catch (error) {
          if (committedDigest === undefined) throw error;
          const failure = new DurableTipPinHandoffError(expectedTipDigest, committedDigest, error);
          this.durableHandoffFailure = failure;
          throw failure;
        }
      });
    } finally {
      if (this.durableCommit === commit) this.durableCommit = undefined;
    }
  }

  /** Authorize and publish one exact recovery head while holding the same anchor lock. */
  publishRecoveredStreamHead(input: AnchorStreamHeadInput): AnchoredHead {
    return this.withLock(() => {
      assertSignedRecoveryHead(this, input);
      return this.publishStreamHead(input);
    });
  }

  /** Verify against the latest record in the candidate's stream under the pinned global tip. */
  verify(input: AnchorHeadInput): AnchoredHead {
    return this.withLock(() => this.verifyAuthenticated(this.readChain(this.trustedTipDigest), input, false));
  }

  /**
   * Stream-specific historical verification. The candidate must be the latest
   * head in its own stream, not the global tip; its previous-source link is
   * derived from and checked against the authenticated chain.
   */
  verifyStreamHead(input: AnchorStreamHeadInput): AnchoredHead {
    return this.withLock(() => {
      const chain = this.readChain(this.trustedTipDigest);
      const stream = streamKey(input);
      const tip = chain.records.findLast((record) => streamKey(record) === stream);
      if (tip === undefined) throw new Error('candidate stream has no authenticated head');
      return this.verifyAuthenticated(chain, {
        ...input,
        previousSourceHeadDigest: tip.previousSourceHeadDigest,
      }, true);
    });
  }

  private verifyAuthenticated(
    chain: AnchorChainVerification,
    input: AnchorHeadInput,
    checkPreviousLink: boolean,
  ): AnchoredHead {
    const authenticated = authenticateAnchorHead(input, this.sourcePublicKeys[input.kind]);
    const stream = streamKey(authenticated);
    const tip = chain.records.findLast((record) => streamKey(record) === stream);
    if (tip === undefined || tip.policyGeneration !== authenticated.policyGeneration ||
        tip.policyDigest !== authenticated.policyDigest || tip.headHash !== authenticated.headHash ||
        tip.headSequence !== authenticated.headSequence ||
        tip.exactHeadDigest !== authenticated.exactHeadDigest ||
        (checkPreviousLink && tip.previousSourceHeadDigest !== authenticated.previousSourceHeadDigest)) {
      throw new Error('candidate is not the current stream tip: stale, replay, fork, or binding mismatch');
    }
    return { record: tip, recordDigest: recordDigestParsed(tip), head: authenticated.head };
  }

  private publishAuthenticated(
    chain: AnchorChainVerification,
    input: AnchorHeadInput,
    onRecordCommitted?: (recordDigest: string) => void,
  ): AnchoredHead {
    const recoveryTicket = SIGNED_RECOVERY_TICKETS.get(this);
    if (recoveryTicket !== undefined) {
      const exactHeadDigest = digestExactHead(input.kind, input.head);
      const authorized = recoveryTicket.recoveredHeads?.some((head) =>
        head.kind === input.kind && head.runId === input.runId &&
        head.engagementId === input.engagementId && head.exactHeadDigest === exactHeadDigest);
      if (!authorized) throw new Error('signed recovery ticket does not authorize this exact source head');
      const stream = streamKey(input);
      if (chain.records.some((record) => streamKey(record) === stream)) {
        throw new Error('signed recovery target stream is not empty');
      }
    }
    const authenticated = authenticateAnchorHead(input, this.sourcePublicKeys[input.kind]);
    const stream = streamKey(authenticated);
    const previousSource = chain.records.findLast((record) => streamKey(record) === stream);
    const expectedSourceDigest = previousSource?.exactHeadDigest ?? null;
    if (authenticated.previousSourceHeadDigest !== expectedSourceDigest) {
      throw new Error('source compare-and-append mismatch: stale tip or fork');
    }
    if (previousSource) {
      if (previousSource.exactHeadDigest === authenticated.exactHeadDigest) {
        throw new Error('trust-anchor replay: duplicate exact head');
      }
      if (authenticated.policyGeneration < previousSource.policyGeneration ||
          authenticated.headSequence < previousSource.headSequence) {
        throw new Error('stale trust-anchor head or policy generation');
      }
      if (authenticated.headSequence === previousSource.headSequence ||
          (authenticated.policyGeneration === previousSource.policyGeneration &&
            authenticated.policyDigest !== previousSource.policyDigest)) {
        throw new Error('trust-anchor same-sequence/generation replacement');
      }
    }

    const sequence = chain.tip?.sequence === undefined ? 0 : chain.tip.sequence + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error('trust-anchor sequence exhausted');
    const createdAt = this.now();
    if (!Number.isSafeInteger(createdAt) || createdAt < 0 ||
        (chain.tip !== null && createdAt < chain.tip.createdAt)) {
      throw new Error('invalid or backwards trust-anchor timestamp');
    }
    const keys = this.loadAnchorKey();
    const unsigned: UnsignedTrustAnchorRecord = {
      version: TRUST_ANCHOR_VERSION,
      epochId: this.epochId,
      kind: authenticated.kind,
      runId: authenticated.runId,
      engagementId: authenticated.engagementId,
      policyGeneration: authenticated.policyGeneration,
      policyDigest: authenticated.policyDigest,
      headHash: authenticated.headHash,
      headSequence: authenticated.headSequence,
      exactHeadDigest: authenticated.exactHeadDigest,
      previousSourceHeadDigest: expectedSourceDigest,
      sequence,
      previousAnchorDigest: chain.tipDigest,
      publicKeyId: keys.keyId,
      createdAt,
    };
    const record = trustAnchorRecordSchema.parse({
      ...unsigned,
      signature: cryptoSign(null, Buffer.from(recordSigningPayload(unsigned)), keys.privateKey).toString('hex'),
    });
    const recordDigest = recordDigestParsed(record);
    this.installRecord(record, recordDigest, onRecordCommitted);
    const persisted = this.readChain(recordDigest);
    this.trustedTipDigest = recordDigest;
    return { record: persisted.tip!, head: authenticated.head, recordDigest };
  }

  private assertConfiguration(): void {
    assertDisjointRoots({
      workspaceRoot: this.workspaceRoot,
      operatorRoot: this.operatorRoot,
      trustRoot: this.trustRoot,
      keyRoot: this.keyRoot,
    });
  }

  private loadAnchorKey(): AnchorKeyPair {
    assertPrivateDirectory(this.keyRoot);
    const pem = safeReadFile(this.privateKeyPath, MAX_KEY_BYTES).toString('utf8');
    const privateKey = createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('anchor private key must be Ed25519');
    const derivedPublic = createPublicKey(privateKey);
    const pinned = publicKey(this.pinnedPublicKeyPem);
    if (!publicDer(derivedPublic).equals(publicDer(pinned))) {
      throw new Error('anchor private key does not match the pinned public identity');
    }
    return { privateKey, publicKey: derivedPublic, keyId: trustAnchorKeyId(this.pinnedPublicKeyPem) };
  }

  private ensureTrustDirectories(): void {
    this.assertConfiguration();
    if (this.initializationMode === 'open-existing') {
      // Attach may open an existing recovery target, but must never create a root
      // or records directory, including during a removal race.
      if (!pathExists(this.trustRoot)) {
        throw new Error('recovery target is absent; use recoverTrustAnchor for initial epoch creation');
      }
      assertPrivateDirectory(this.trustRoot);
      if (!pathExists(this.recordsPath)) {
        throw new Error('recovery target records directory is absent; refusing to create it during attach');
      }
      assertPrivateDirectory(this.recordsPath);
    } else {
      if (!pathExists(this.trustRoot)) {
        mkdirSync(this.trustRoot, { recursive: true, mode: 0o700 });
        chmodSync(this.trustRoot, 0o700);
        this.assertConfiguration();
      }
      assertPrivateDirectory(this.trustRoot);
      if (!pathExists(this.recordsPath)) {
        mkdirSync(this.recordsPath, { mode: 0o700 });
        chmodSync(this.recordsPath, 0o700);
      }
      assertPrivateDirectory(this.recordsPath);
    }
    for (const entry of readdirSync(this.trustRoot)) {
      if (entry !== RECORDS_NAME && entry !== LOCK_NAME) {
        throw new Error(`unexpected trust-anchor root entry: ${entry}`);
      }
    }
  }

  private acquireLock(): LockHandle {
    this.ensureTrustDirectories();
    if (pathExists(this.lockPath)) {
      throw new Error('trust-anchor lock exists; explicit operator recovery is required');
    }
    const fd = openSync(
      this.lockPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, canonicalJson({
        pid: process.pid,
        nonce: randomBytes(16).toString('hex'),
        createdAt: this.now(),
      }));
      fsyncSync(fd);
      fsyncDirectory(this.trustRoot);
      return { fd, path: this.lockPath };
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  private releaseLock(lock: LockHandle): void {
    try {
      const opened = fstatSync(lock.fd);
      const current = lstatSync(lock.path);
      if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() ||
          opened.dev !== current.dev || opened.ino !== current.ino || (current.mode & 0o777) !== 0o600) {
        throw new Error('trust-anchor lock was replaced; refusing automatic cleanup');
      }
      unlinkSync(lock.path);
      fsyncDirectory(this.trustRoot);
    } finally {
      closeSync(lock.fd);
    }
  }

  private withLock<T>(operation: () => T): T {
    if (this.durableHandoffFailure) throw this.durableHandoffFailure;
    if (this.activeLock) return operation();
    this.assertConfiguration();
    this.loadAnchorKey();
    const lock = this.acquireLock();
    this.activeLock = lock;
    try {
      let result!: T;
      let operationFailed = false;
      let operationError: unknown;
      try {
        result = operation();
      } catch (error) {
        operationFailed = true;
        operationError = error;
      }
      let releaseFailed = false;
      let releaseError: unknown;
      try {
        this.releaseLock(lock);
      } catch (error) {
        releaseFailed = true;
        releaseError = error;
      }
      if (!operationFailed && releaseFailed && this.durableCommit?.newRecordDigest) {
        // The record and host CAS may both have committed before lock release
        // failed. Preserve both digests and halt this instance rather than
        // returning a raw release error that looks safe to retry.
        const failure = new DurableTipPinHandoffError(
          this.durableCommit.oldTipDigest,
          this.durableCommit.newRecordDigest,
          releaseError,
        );
        failure.lockReleaseError = releaseError;
        this.durableHandoffFailure = failure;
        throw failure;
      }
      if (operationFailed && releaseFailed) {
        if (operationError instanceof DurableTipPinHandoffError) {
          operationError.lockReleaseError = releaseError;
          throw operationError;
        }
        throw new AggregateError([operationError, releaseError], 'trust-anchor operation and lock release failed');
      }
      if (operationFailed) throw operationError;
      if (releaseFailed) throw releaseError;
      return result;
    } finally {
      this.activeLock = undefined;
    }
  }

  private readChain(expectedTipDigest: string): AnchorChainVerification {
    this.assertConfiguration();
    assertPrivateDirectory(this.trustRoot);
    assertPrivateDirectory(this.recordsPath);
    for (const entry of readdirSync(this.trustRoot)) {
      if (entry !== RECORDS_NAME && entry !== LOCK_NAME) {
        throw new Error(`unexpected trust-anchor root entry: ${entry}`);
      }
    }
    const names = readdirSync(this.recordsPath);
    if (names.length > MAX_RECORDS) throw new Error('trust-anchor record count exceeds limit');
    const values: unknown[] = [];
    for (const name of names.sort()) {
      if (!/^\d{20}-[a-f0-9]{64}\.json$/.test(name)) {
        throw new Error(`unexpected or non-regular trust-anchor record entry: ${name}`);
      }
      const path = join(this.recordsPath, name);
      const text = safeReadFile(path, MAX_RECORD_BYTES).toString('utf8');
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error(`malformed trust-anchor record: ${name}`);
      }
      const parsed = trustAnchorRecordSchema.parse(value);
      if (text !== `${canonicalJson(parsed)}\n`) throw new Error(`non-canonical trust-anchor record: ${name}`);
      const digest = recordDigestParsed(parsed);
      const expectedName = `${String(parsed.sequence).padStart(20, '0')}-${digest}.json`;
      if (name !== expectedName) throw new Error(`trust-anchor record filename mismatch: ${name}`);
      values.push(parsed);
    }
    return verifyAnchorChain(values, {
      pinnedPublicKeyPem: this.pinnedPublicKeyPem,
      epochId: this.epochId,
      pinnedTipDigest: expectedTipDigest,
    });
  }

  private installRecord(
    record: TrustAnchorRecord,
    recordDigest: string,
    onRecordCommitted?: (recordDigest: string) => void,
  ): void {
    const finalPath = join(
      this.recordsPath,
      `${String(record.sequence).padStart(20, '0')}-${recordDigest}.json`,
    );
    const temporaryPath = join(this.recordsPath, `.${randomBytes(12).toString('hex')}.tmp`);
    let fd: number | undefined;
    let temporaryIdentity: { dev: number; ino: number } | undefined;
    let committed = false;
    try {
      fd = openSync(
        temporaryPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      );
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${canonicalJson(record)}\n`, 'utf8');
      fsyncSync(fd);
      const stat = fstatSync(fd);
      temporaryIdentity = { dev: stat.dev, ino: stat.ino };
      closeSync(fd);
      fd = undefined;
      // Hard-link installation is atomic and, unlike rename, never replaces a winner.
      linkSync(temporaryPath, finalPath);
      committed = true;
      onRecordCommitted?.(recordDigest);
      fsyncDirectory(this.recordsPath);
      unlinkSync(temporaryPath);
      temporaryIdentity = undefined;
      fsyncDirectory(this.recordsPath);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      // Clean only our own known pre-commit temporary. Crash leftovers are never swept.
      if (!committed && temporaryIdentity !== undefined && pathExists(temporaryPath)) {
        const current = lstatSync(temporaryPath);
        if (current.isFile() && !current.isSymbolicLink() && current.dev === temporaryIdentity.dev &&
            current.ino === temporaryIdentity.ino) {
          unlinkSync(temporaryPath);
          fsyncDirectory(this.recordsPath);
        }
      }
      throw error;
    }
  }
}

function validateRecoveryConfiguration(options: RecoverTrustAnchorOptions): RecoveryTicket {
  options = normalizeRecoveryPaths(options);
  const ticket = verifyRecoveryTicket(options.ticket, options.recoveryPublicKeyPem);
  const authorizedStreams = new Set<string>();
  for (const head of ticket.recoveredHeads ?? []) {
    const stream = streamKey(head);
    if (authorizedStreams.has(stream)) {
      throw new Error('recovery ticket contains duplicate stream authorization');
    }
    authorizedStreams.add(stream);
  }
  const now = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(now) || ticket.issuedAt > now + 60_000 || ticket.expiresAt <= now) {
    throw new Error('recovery ticket is expired, not yet valid, or has an invalid host time');
  }
  const sourcePublicKeyIds = Object.fromEntries(KINDS.map((kind) => [
    kind,
    trustAnchorKeyId(options.sourcePublicKeys[kind]),
  ]));
  if (resolve(ticket.workspaceRoot) !== resolve(options.workspaceRoot) ||
      resolve(ticket.operatorRoot) !== resolve(options.operatorRoot) ||
      resolve(ticket.previousTrustRoot) !== resolve(options.previousTrustRoot) ||
      resolve(ticket.newTrustRoot) !== resolve(options.trustRoot) ||
      resolve(ticket.newKeyRoot) !== resolve(options.keyRoot) ||
      ticket.previousEpochId !== options.previousEpochId ||
      ticket.previousTipDigest !== options.previousTipDigest ||
      ticket.previousAnchorPublicKeyId !== trustAnchorKeyId(options.previousAnchorPublicKeyPem) ||
      ticket.newEpochId === ticket.previousEpochId ||
      ticket.newAnchorPublicKeyId !== trustAnchorKeyId(options.pinnedPublicKeyPem) ||
      ticket.recoveryPublicKeyId !== trustAnchorKeyId(options.recoveryPublicKeyPem) ||
      canonicalJson(ticket.sourcePublicKeyIds) !== canonicalJson(sourcePublicKeyIds)) {
    throw new Error('recovery ticket root, epoch, tip, or key binding mismatch');
  }
  assertPairwiseDistinctKeys({
    policy: options.sourcePublicKeys.policy,
    evidence: options.sourcePublicKeys.evidence,
    claim: options.sourcePublicKeys.claim,
    newAnchor: options.pinnedPublicKeyPem,
    previousAnchor: options.previousAnchorPublicKeyPem,
    recovery: options.recoveryPublicKeyPem,
  });
  assertDisjointRoots({
    workspaceRoot: options.workspaceRoot,
    operatorRoot: options.operatorRoot,
    previousTrustRoot: options.previousTrustRoot,
    trustRoot: options.trustRoot,
    keyRoot: options.keyRoot,
  });
  return ticket;
}

function assertAuthorizedRecoveryChain(
  ticket: RecoveryTicket,
  chain: AnchorChainVerification,
): void {
  const streams = new Set<string>();
  for (const record of chain.records) {
    const stream = streamKey(record);
    const authorized = ticket.recoveredHeads?.some((head) =>
      head.kind === record.kind && head.runId === record.runId &&
      head.engagementId === record.engagementId && head.exactHeadDigest === record.exactHeadDigest);
    if (!authorized || record.previousSourceHeadDigest !== null || streams.has(stream)) {
      throw new Error('recovery target contains an unauthorized or non-genesis stream head');
    }
    streams.add(stream);
  }
}

/**
 * Authorize a fresh epoch with a separately pinned recovery key. The old root is
 * never truncated, unlocked, deleted, or rolled back. The new root must be absent,
 * which also makes immediate ticket replay fail closed.
 */
export function recoverTrustAnchor(options: RecoverTrustAnchorOptions): ExternalTrustAnchor {
  options = normalizeRecoveryPaths(options);
  const ticket = validateRecoveryConfiguration(options);
  // Atomic no-replace directory creation is the one-time recovery claim. Never
  // remove a partially initialized target after a failure or crash.
  try {
    mkdirSync(options.trustRoot, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      throw new Error('recovery target exists; ticket replay or unsafe reuse refused');
    }
    throw error;
  }
  chmodSync(options.trustRoot, 0o700);
  fsyncDirectory(dirname(options.trustRoot));
  const recovered = new ExternalTrustAnchor({
    workspaceRoot: options.workspaceRoot,
    operatorRoot: options.operatorRoot,
    trustRoot: options.trustRoot,
    keyRoot: options.keyRoot,
    epochId: ticket.newEpochId,
    pinnedPublicKeyPem: options.pinnedPublicKeyPem,
    pinnedTipDigest: trustAnchorGenesisTip(ticket.newEpochId),
    sourcePublicKeys: options.sourcePublicKeys,
    now: options.now,
  }, verifiedRecoveryAttachment(ticket));
  return recovered;
}

/**
 * Resume an existing recovery target without creating an epoch, clearing locks,
 * truncating state, or publishing heads. Every existing record must be a unique
 * ticket-authorized stream genesis; partial recovery can therefore resume, while
 * unauthorized, advanced, or ambiguously replayed target chains fail closed.
 */
export function attachRecoveryTicket(options: AttachRecoveryTicketOptions): ExternalTrustAnchor {
  return ExternalTrustAnchor.attachRecoveryTicket(options);
}

/** Require signed, exact-head authorization and an empty target recovery stream. */
export function assertSignedRecoveryHead(
  anchor: ExternalTrustAnchor,
  input: AnchorStreamHeadInput,
): void {
  const ticket = anchor.signedRecoveryTicket;
  if (!ticket) throw new Error('source-head recovery requires an anchor recovered or attached by signed recovery');
  const exactHeadDigest = digestExactHead(input.kind, input.head);
  const authorized = ticket.recoveredHeads?.some((head) =>
    head.kind === input.kind && head.runId === input.runId &&
    head.engagementId === input.engagementId && head.exactHeadDigest === exactHeadDigest);
  if (!authorized) throw new Error('signed recovery ticket does not authorize this exact source head');
  if (anchor.streamTip(input.kind, input.runId, input.engagementId) !== null) {
    throw new Error('signed recovery target stream is not empty');
  }
}

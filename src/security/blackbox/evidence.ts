import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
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
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  receiptSchema,
  sha256,
  signedHeadSchema,
  type EvidenceReceipt,
  type SignedEvidenceHead,
} from './contract.js';
import {
  digestExactHead,
  type AnchorStreamHeadInput,
  type DurableExternalTipPin,
  type ExternalTrustAnchor,
} from './trustAnchor.js';

export type ObservationInput = Omit<EvidenceReceipt,
  'version' | 'receiptId' | 'runId' | 'engagementId' | 'policyGeneration' | 'policyDigest' |
  'requestedAt' | 'completedAt' | 'previousHead' | 'sequence' | 'headHash' | 'signature'
> & { requestedAt?: number; completedAt?: number };

export interface EvidenceVerification {
  valid: boolean;
  reason?: string;
  receiptCount: number;
  head?: SignedEvidenceHead;
}

const EVIDENCE_NAMESPACE = 'evidence-signing';
const MAX_KEY_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_RECEIPTS_BYTES = 256 * 1024 * 1024;
const EMPTY_HEAD_HASH = sha256(canonicalJson({ empty: true }));

const storedKeySchema = z.object({
  namespace: z.literal(EVIDENCE_NAMESPACE),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  privateKey: z.string().min(1).optional(),
  publicKey: z.string().min(1),
}).strict();

interface KeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyId: string;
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
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink evidence path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) throw new Error(`non-directory evidence path ancestor: ${current}`);
  }
}

function safeRead(path: string, maxBytes: number): string {
  assertSafeComponents(path);
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`evidence path is not a regular file: ${path}`);
  if (stat.size > maxBytes) throw new Error(`evidence file exceeds size limit: ${path}`);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes) throw new Error('unsafe evidence file descriptor');
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || data.length !== after.size) {
      throw new Error('evidence file changed while being read');
    }
    const current = lstatSync(path);
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error('evidence file was replaced while being read');
    }
    return data.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path: string, data: string): void {
  const parent = dirname(path);
  assertSafeComponents(parent);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertSafeComponents(parent);
  if (pathExists(path)) {
    const existing = lstatSync(path);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`refusing unsafe evidence replacement: ${path}`);
  }
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    writeFileSync(fd, data, 'utf8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (pathExists(path)) {
      const existing = lstatSync(path);
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`refusing unsafe evidence replacement: ${path}`);
    }
    renameSync(tmp, path);
    const finalFd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      if (!fstatSync(finalFd).isFile()) throw new Error('atomic evidence replacement is not a regular file');
      fchmodSync(finalFd, 0o600);
    } finally {
      closeSync(finalFd);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (pathExists(tmp)) unlinkSync(tmp);
  }
}

function atomicJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

function outside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function keyId(key: KeyObject): string {
  return sha256(key.export({ type: 'spki', format: 'der' }));
}

function publicDer(key: KeyObject): Buffer {
  return key.export({ type: 'spki', format: 'der' }) as Buffer;
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Reject keys that the current contract canonicalizer could silently drop. */
function assertCanonicalKeys(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) assertCanonicalKeys(item);
    return;
  }
  for (const key of Object.keys(value)) {
    if (key === '__proto__') throw new Error('__proto__ keys are not safe for signed canonical JSON');
    assertCanonicalKeys((value as Record<string, unknown>)[key]);
  }
}

function headPayload(head: Omit<SignedEvidenceHead, 'signature'>): string {
  return canonicalJson(head);
}

function receiptPayload(receipt: Omit<EvidenceReceipt, 'signature'>): string {
  return canonicalJson(receipt);
}

/**
 * Host-only signed evidence ledger. Observation input cannot supply receipt IDs,
 * run/policy bindings, sequence numbers, parent heads, hashes, or signatures.
 * The signed head must be outside operatorRoot and is never automatically
 * re-anchored to make a damaged ledger appear valid.
 */
function publishRecoveredHead(anchor: ExternalTrustAnchor, input: AnchorStreamHeadInput): void {
  const tip = anchor.streamTip(input.kind, input.runId, input.engagementId);
  if (tip === null) {
    anchor.publishRecoveredStreamHead(input);
    return;
  }
  const ticket = anchor.signedRecoveryTicket;
  const exactHeadDigest = digestExactHead(input.kind, input.head);
  const authorized = ticket?.recoveredHeads?.some((head) =>
    head.kind === input.kind && head.runId === input.runId &&
    head.engagementId === input.engagementId && head.exactHeadDigest === exactHeadDigest);
  if (!authorized) throw new Error('signed recovery ticket does not authorize this exact source head');
  // Resume after an uncertain post-publish failure only for the exact head
  // already authorized and committed; never publish a different source head.
  anchor.verifyStreamHead(input);
}

export class BlackboxEvidenceStore {
  readonly operatorRoot: string;
  readonly runId: string;
  readonly engagementId: string;
  readonly policyGeneration: number;
  readonly policyDigest: string;
  readonly directory: string;
  readonly receiptsPath: string;
  readonly headPath: string;
  readonly privateKeyPath: string;
  readonly publicKeyPath: string;
  private readonly now: () => number;
  private trustAnchor?: ExternalTrustAnchor;
  private readonly tipPin?: DurableExternalTipPin;
  /** Same-process monotonic trust state; neither is a cross-restart anchor. */
  private trustedHead?: SignedEvidenceHead;
  private pinnedKeyId?: string;

  constructor(options: {
    operatorRoot: string;
    runId: string;
    engagementId: string;
    policyGeneration: number;
    policyDigest: string;
    trustedHeadPath: string;
    /** Host clock used for genesis, append, and verification. */
    now?: () => number;
    /** Optional external monotonic anchor; anchored mode serializes source and anchor writes. */
    trustAnchor?: ExternalTrustAnchor;
    /** Optional host-owned synchronous durable tip pin; requires trustAnchor. */
    tipPin?: DurableExternalTipPin;
  }) {
    if (options.tipPin && !options.trustAnchor) throw new Error('evidence durable tip pin requires a trust anchor');
    if (!isAbsolute(options.operatorRoot) || !isAbsolute(options.trustedHeadPath)) {
      throw new Error('evidence roots must be absolute');
    }
    if (!/^run_[a-f0-9]{32}$/.test(options.runId) || options.engagementId.length === 0 ||
        !Number.isSafeInteger(options.policyGeneration) || options.policyGeneration < 0 ||
        !/^[a-f0-9]{64}$/.test(options.policyDigest)) {
      throw new Error('invalid evidence run/policy binding');
    }
    this.operatorRoot = resolve(options.operatorRoot);
    this.runId = options.runId;
    this.engagementId = options.engagementId;
    this.policyGeneration = options.policyGeneration;
    this.policyDigest = options.policyDigest;
    this.directory = resolve(this.operatorRoot, '.shadow', 'blackbox', 'evidence', this.runId);
    this.receiptsPath = resolve(this.directory, 'receipts.jsonl');
    this.headPath = resolve(options.trustedHeadPath);
    if (!outside(this.operatorRoot, this.headPath)) {
      throw new Error('trusted evidence head must be outside operatorRoot');
    }
    this.privateKeyPath = resolve(this.operatorRoot, '.shadow', 'blackbox', 'keys', 'evidence-signing-private.json');
    this.publicKeyPath = resolve(this.operatorRoot, '.shadow', 'blackbox', 'keys', 'evidence-signing-public.json');
    this.now = options.now ?? Date.now;
    this.trustAnchor = options.trustAnchor;
    this.tipPin = options.tipPin;
  }

  /** Provision dedicated custody without creating a head, so its public key can be pinned first. */
  static provisionKeyCustody(operatorRoot: string): string {
    if (!isAbsolute(operatorRoot)) throw new Error('evidence operatorRoot must be absolute');
    const root = resolve(operatorRoot);
    const privatePath = resolve(root, '.shadow', 'blackbox', 'keys', 'evidence-signing-private.json');
    const publicPath = resolve(root, '.shadow', 'blackbox', 'keys', 'evidence-signing-public.json');
    const privateExists = pathExists(privatePath);
    const publicExists = pathExists(publicPath);
    if (privateExists !== publicExists) throw new Error('evidence signing key custody is incomplete');
    if (privateExists) {
      return storedKeySchema.parse(JSON.parse(safeRead(publicPath, MAX_KEY_BYTES))).publicKeyId;
    }
    const pair = generateKeyPairSync('ed25519');
    const id = keyId(pair.publicKey);
    const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    atomicJson(privatePath, {
      namespace: EVIDENCE_NAMESPACE, publicKeyId: id, privateKey: privatePem, publicKey: publicPem,
    });
    atomicJson(publicPath, { namespace: EVIDENCE_NAMESPACE, publicKeyId: id, publicKey: publicPem });
    return id;
  }

  /** Provision or validate dedicated custody, then initialize this run's signed genesis. */
  provisionKeys(): string {
    const id = BlackboxEvidenceStore.provisionKeyCustody(this.operatorRoot);
    const validated = this.loadKeyPair().keyId;
    if (id !== validated) throw new Error('evidence public key identity mismatch');
    this.initialize();
    return validated;
  }

  /** Initialize an empty run exactly once, or validate and return its existing head. */
  initialize(): SignedEvidenceHead {
    return this.exclusive(() => {
    const keys = this.loadKeyPair();
    const receipts = this.readReceipts();
    if (pathExists(this.headPath)) {
      const verified = this.verifySnapshot(this.clock());
      if (verified.head.publicKeyId !== keys.keyId) throw new Error('evidence head key does not match dedicated custody');
      return verified.head;
    }
    if (this.trustedHead) throw new Error('refusing to reinitialize evidence after a trusted head exists');
    if (receipts.length !== 0) throw new Error('refusing to create genesis over existing receipts');
    const head = this.mintHead([], keys, this.clock());
    atomicJson(this.headPath, head);
    this.publishHead(head);
    const persisted = this.verifySnapshot(this.clock());
    if (canonicalJson(persisted.head) !== canonicalJson(head)) {
      throw new Error('persisted evidence genesis failed post-write verification');
    }
    return persisted.head;
    });
  }

  /** Verify the current snapshot, then atomically append one host-minted receipt and head. */
  appendObservation(input: ObservationInput, now = this.clock()): EvidenceReceipt {
    return this.exclusive(() => {
    assertCanonicalKeys(input);
    if (!validTimestamp(now)) throw new Error('evidence append timestamp is invalid');
    const keys = this.loadKeyPair();
    const current = this.verifySnapshot(now);
    if (current.head.publicKeyId !== keys.keyId) throw new Error('evidence head key does not match dedicated custody');
    const previous = current.receipts.at(-1);
    const sequence = current.head.sequence + 1;
    const previousHead = current.head.sequence === -1 ? null : current.head.headHash;
    const requestedAt = input.requestedAt ?? now;
    const completedAt = input.completedAt ?? now;
    if (!validTimestamp(requestedAt) || !validTimestamp(completedAt) || completedAt < requestedAt) {
      throw new Error('evidence receipt timestamps are invalid');
    }
    const parentReceiptIds = input.parentReceiptIds ?? [];
    const knownIds = new Set(current.receipts.map((receipt) => receipt.receiptId));
    if (new Set(parentReceiptIds).size !== parentReceiptIds.length ||
        parentReceiptIds.some((id) => !knownIds.has(id))) {
      throw new Error('evidence parent receipt IDs must be distinct earlier receipts');
    }

    // Construct every authoritative field here. Extra model-supplied properties
    // are deliberately ignored rather than trusted or spread into the receipt.
    const unsigned = {
      version: BLACKBOX_VERSION,
      receiptId: `receipt_${randomBytes(16).toString('hex')}`,
      runId: this.runId,
      engagementId: this.engagementId,
      policyGeneration: this.policyGeneration,
      policyDigest: this.policyDigest,
      kind: input.kind,
      findingId: input.findingId,
      identityHandle: input.identityHandle,
      templateId: input.templateId,
      requestedAt,
      completedAt,
      method: input.method,
      url: input.url,
      status: input.status,
      headers: input.headers,
      bodySha256: input.bodySha256,
      bodyPreview: input.bodyPreview,
      bodyBytes: input.bodyBytes,
      truncated: input.truncated,
      elapsedMs: input.elapsedMs,
      parentReceiptIds,
      denialCode: input.denialCode,
      previousHead,
      sequence,
    };
    const headHash = sha256(canonicalJson(unsigned));
    const receipt = receiptSchema.parse({
      ...unsigned,
      headHash,
      signature: cryptoSign(null, Buffer.from(receiptPayload({ ...unsigned, headHash })), keys.privateKey).toString('hex'),
    });
    if (previous && sequence !== previous.sequence + 1) throw new Error('evidence sequence discontinuity');
    const next = [...current.receipts, receipt];
    const head = this.mintHead(next, keys, now);

    // Individual files are atomic. A crash between these writes leaves a stale
    // head, which verify/append reject; recovery must be explicit, never automatic.
    this.writeReceipts(next);
    atomicJson(this.headPath, head);
    this.publishHead(head);
    const persisted = this.verifySnapshot(now);
    if (canonicalJson(persisted.head) !== canonicalJson(head) ||
        canonicalJson(persisted.receipts.at(-1)) !== canonicalJson(receipt)) {
      throw new Error('persisted evidence snapshot failed post-write verification');
    }
    return persisted.receipts.at(-1)!;
    });
  }

  /**
   * Explicitly republish an exact source head after signed epoch recovery.
   * Normal initialization/verification never calls this recovery path.
   */
  recoverWithTrustAnchor(anchor: ExternalTrustAnchor, now = this.clock()): { receipts: EvidenceReceipt[]; head: SignedEvidenceHead } {
    return anchor.exclusive(() => {
      // Recovery pre-reads authenticate the exact source bytes without changing
      // any process-local high-water mark or installing the recovery anchor.
      const snapshot = this.verifySnapshotInternal(now, false, false);
      const input = this.anchorInput(snapshot.head);
      // Recovery requires all old-epoch writers to be stopped; the new epoch
      // cannot exclude writers still holding the old anchor's lock.
      const current = this.verifySnapshotInternal(now, false, false);
      if (canonicalJson(current) !== canonicalJson(snapshot)) {
        throw new Error('evidence source changed during signed recovery');
      }
      publishRecoveredHead(anchor, input);
      return this.verifySnapshotInternal(now, true, true, { anchor, expected: snapshot });
    });
  }

  /**
   * Host-only atomic verify/use boundary. The returned array is the exact array
   * authenticated by this verification, not a later independent readReceipts()
   * call. Keep this public for projection, claims, and comparator consumers;
   * verify() remains a compatibility status-only wrapper.
   */
  verifySnapshot(now = this.clock()): { receipts: EvidenceReceipt[]; head: SignedEvidenceHead } {
    return this.exclusive(() => this.verifySnapshotInternal(now, true));
  }

  /** Verify the complete ordered chain against the separately trusted signed head. */
  verify(now = this.clock()): EvidenceVerification {
    let receiptCount = 0;
    try {
      // Preserve the parsed count on authentication failures. A parse failure
      // has unknown count semantics; callers must require valid, not count > 0.
      receiptCount = this.readReceipts().length;
      const snapshot = this.verifySnapshot(now);
      receiptCount = snapshot.receipts.length;
      return { valid: true, receiptCount, head: snapshot.head };
    } catch (error) {
      return { valid: false, reason: (error as Error).message, receiptCount };
    }
  }

  readReceipts(): EvidenceReceipt[] {
    if (!pathExists(this.receiptsPath)) return [];
    const text = safeRead(this.receiptsPath, MAX_RECEIPTS_BYTES);
    if (!text.trim()) return [];
    return text.trimEnd().split('\n').map((line, index) => {
      try {
        const raw = JSON.parse(line) as unknown;
        assertCanonicalKeys(raw);
        const parsed = receiptSchema.parse(raw);
        // Authentication covers exact persisted data, not a defaults-repaired
        // object that was never actually signed in this representation.
        if (canonicalJson(raw) !== canonicalJson(parsed)) throw new Error('non-canonical receipt representation');
        return parsed;
      } catch (error) {
        throw new Error(`invalid receipt at line ${index + 1}: ${(error as Error).message}`);
      }
    });
  }

  readHead(): SignedEvidenceHead {
    if (!pathExists(this.headPath)) throw new Error('trusted signed evidence head is missing');
    return signedHeadSchema.parse(JSON.parse(safeRead(this.headPath, MAX_HEAD_BYTES)));
  }

  private clock(): number {
    const value = this.now();
    if (!validTimestamp(value)) throw new Error('evidence clock is invalid');
    return value;
  }

  private verifySnapshotInternal(
    now: number,
    authenticateAnchor: boolean,
    commitTrust = true,
    recovery?: {
      anchor: ExternalTrustAnchor;
      expected: { receipts: EvidenceReceipt[]; head: SignedEvidenceHead };
    },
  ): { receipts: EvidenceReceipt[]; head: SignedEvidenceHead } {
    if (!validTimestamp(now)) throw new Error('evidence verification time is invalid');
    const receipts = this.readReceipts();
    const head = this.readHead();
    const keys = this.loadKeyPair(head.publicKeyId);
    if (head.runId !== this.runId || head.policyGeneration !== this.policyGeneration || head.policyDigest !== this.policyDigest) {
      throw new Error('head run/policy binding mismatch');
    }
    if (!Number.isSafeInteger(head.sequence) || !Number.isSafeInteger(head.receiptCount) || !validTimestamp(head.createdAt)) {
      throw new Error('head sequence/count/timestamp is invalid');
    }
    if (head.sequence !== receipts.length - 1 || head.receiptCount !== receipts.length) {
      throw new Error('head completeness mismatch (truncation, fork, or stale head)');
    }
    if (head.createdAt > now + 60_000) throw new Error('head timestamp is in the future');
    const { signature: headSignature, ...unsignedHead } = head;
    if (!this.verifySignature(keys.publicKey, headPayload(unsignedHead), headSignature)) {
      throw new Error('head signature mismatch');
    }
    this.assertHeadProgress(head);

    let previousHead: string | null = null;
    const ids = new Set<string>();
    for (let index = 0; index < receipts.length; index++) {
      const receipt = receipts[index]!;
      if (receipt.sequence !== index || receipt.previousHead !== previousHead || ids.has(receipt.receiptId)) {
        throw new Error('receipt sequence/parent/duplicate-ID mismatch');
      }
      if (receipt.runId !== this.runId || receipt.engagementId !== this.engagementId ||
          receipt.policyGeneration !== this.policyGeneration || receipt.policyDigest !== this.policyDigest) {
        throw new Error('receipt run/policy binding mismatch');
      }
      if (new Set(receipt.parentReceiptIds).size !== receipt.parentReceiptIds.length ||
          receipt.parentReceiptIds.some((id) => !ids.has(id))) {
        throw new Error('receipt parent IDs must reference distinct earlier receipts');
      }
      ids.add(receipt.receiptId);
      const { signature, headHash, ...unsigned } = receipt;
      if (sha256(canonicalJson(unsigned)) !== headHash ||
          !this.verifySignature(keys.publicKey, receiptPayload({ ...unsigned, headHash }), signature)) {
        throw new Error('receipt hash/signature mismatch');
      }
      previousHead = headHash;
    }
    const expectedHeadHash = receipts.length === 0 ? EMPTY_HEAD_HASH : previousHead;
    if (head.headHash !== expectedHeadHash) throw new Error('head does not match final receipt or empty genesis');
    if (head.sequence === -1 && (head.receiptCount !== 0 || receipts.length !== 0)) {
      throw new Error('invalid empty genesis head');
    }
    if (this.trustedHead && this.trustedHead.sequence >= 0) {
      const previouslyTrusted = receipts[this.trustedHead.sequence];
      if (!previouslyTrusted || previouslyTrusted.headHash !== this.trustedHead.headHash) {
        throw new Error('trusted evidence head fork: previously trusted prefix changed');
      }
    }
    const anchor = recovery?.anchor ?? this.trustAnchor;
    if (authenticateAnchor && anchor) {
      const anchored = anchor.verifyStreamHead(this.anchorInput(head));
      if (canonicalJson(anchored.head) !== canonicalJson(head)) {
        throw new Error('authenticated evidence head differs from the candidate');
      }
    }
    const candidate = { receipts, head };
    if (recovery && canonicalJson(candidate) !== canonicalJson(recovery.expected)) {
      throw new Error('evidence source differs from the signed recovery snapshot');
    }
    if (commitTrust) {
      // Commit only after complete source and anchor authentication. Clones keep
      // caller-owned return values from aliasing the trusted high-water mark.
      this.pinnedKeyId ??= head.publicKeyId;
      this.trustedHead = structuredClone(head);
      if (recovery) this.trustAnchor = recovery.anchor;
    }
    return { receipts, head: structuredClone(head) };
  }

  private exclusive<T>(operation: () => T): T {
    return this.trustAnchor ? this.trustAnchor.exclusive(operation) : operation();
  }

  private anchorInput(head: SignedEvidenceHead): AnchorStreamHeadInput {
    return {
      kind: 'evidence',
      runId: this.runId,
      engagementId: this.engagementId,
      policyGeneration: this.policyGeneration,
      policyDigest: this.policyDigest,
      headHash: head.headHash,
      headSequence: head.sequence,
      head,
    };
  }

  private publishHead(head: SignedEvidenceHead): void {
    const anchor = this.trustAnchor;
    if (!anchor) return;
    const input = this.anchorInput(head);
    if (this.tipPin) anchor.publishStreamHeadDurably(input, this.tipPin);
    else anchor.publishStreamHead(input);
  }

  /** Detect complete-chain rollback and same-length forks during this host process. */
  private assertHeadProgress(head: SignedEvidenceHead): void {
    const previous = this.trustedHead;
    if (!previous) return;
    if (canonicalJson(previous) === canonicalJson(head)) return;
    if (head.sequence < previous.sequence) throw new Error('stale trusted evidence head');
    if (head.sequence === previous.sequence) throw new Error('trusted evidence head was replaced at the same sequence');
    if (head.createdAt < previous.createdAt) throw new Error('trusted evidence head timestamp moved backwards');
    if (previous.sequence >= 0 && head.receiptCount <= previous.sequence) {
      throw new Error('trusted evidence head fork');
    }
  }

  private writeReceipts(receipts: EvidenceReceipt[]): void {
    atomicWrite(this.receiptsPath, receipts.map((receipt) => JSON.stringify(receipt)).join('\n') + (receipts.length ? '\n' : ''));
  }

  private mintHead(receipts: EvidenceReceipt[], keys: KeyPair, createdAt: number): SignedEvidenceHead {
    if (!validTimestamp(createdAt)) throw new Error('evidence head timestamp is invalid');
    const previous = this.trustedHead;
    if (previous && createdAt < previous.createdAt) throw new Error('evidence head timestamp moved backwards');
    const last = receipts.at(-1);
    const unsigned = {
      version: BLACKBOX_VERSION,
      runId: this.runId,
      policyGeneration: this.policyGeneration,
      policyDigest: this.policyDigest,
      sequence: last?.sequence ?? -1,
      headHash: last?.headHash ?? EMPTY_HEAD_HASH,
      receiptCount: receipts.length,
      createdAt,
      publicKeyId: keys.keyId,
    };
    return signedHeadSchema.parse({
      ...unsigned,
      signature: cryptoSign(null, Buffer.from(headPayload(unsigned)), keys.privateKey).toString('hex'),
    });
  }

  /** Re-read both files and prove private/public/ID equality on every operation. */
  private loadKeyPair(expectedId?: string): KeyPair {
    if (!pathExists(this.privateKeyPath) || !pathExists(this.publicKeyPath)) {
      throw new Error('evidence signing key is missing; provision dedicated operator custody first');
    }
    const privateStored = storedKeySchema.parse(JSON.parse(safeRead(this.privateKeyPath, MAX_KEY_BYTES)));
    const publicStored = storedKeySchema.parse(JSON.parse(safeRead(this.publicKeyPath, MAX_KEY_BYTES)));
    if (!privateStored.privateKey) throw new Error('evidence private key namespace is missing private material');
    if (privateStored.publicKeyId !== publicStored.publicKeyId) throw new Error('evidence key identity mismatch');
    if (expectedId !== undefined && publicStored.publicKeyId !== expectedId) throw new Error('evidence public key identity mismatch');
    const privateKey = createPrivateKey(privateStored.privateKey);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('evidence private key must be Ed25519');
    const derivedPublic = createPublicKey(privateKey);
    const storedPrivatePublic = createPublicKey(privateStored.publicKey);
    const storedPublic = createPublicKey(publicStored.publicKey);
    if (storedPrivatePublic.asymmetricKeyType !== 'ed25519' || storedPublic.asymmetricKeyType !== 'ed25519' ||
        !publicDer(derivedPublic).equals(publicDer(storedPrivatePublic)) ||
        !publicDer(derivedPublic).equals(publicDer(storedPublic))) {
      throw new Error('evidence private/public key pair mismatch');
    }
    const id = keyId(derivedPublic);
    if (id !== privateStored.publicKeyId || id !== publicStored.publicKeyId || (expectedId !== undefined && id !== expectedId)) {
      throw new Error('evidence public key digest mismatch');
    }
    if (this.pinnedKeyId !== undefined && this.pinnedKeyId !== id) {
      throw new Error('evidence signing key identity changed without an authenticated rotation');
    }
    return { privateKey, publicKey: derivedPublic, keyId: id };
  }

  private verifySignature(key: KeyObject, payload: string, signature: string): boolean {
    try {
      return cryptoVerify(null, Buffer.from(payload), key, Buffer.from(signature, 'hex'));
    } catch {
      return false;
    }
  }
}

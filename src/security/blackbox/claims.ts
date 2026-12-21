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
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  claimKindSchema,
  receiptSchema,
  roleSchema,
  runCapabilitySchema,
  sha256,
  signedHeadSchema,
  type EvidenceReceipt,
  type RunCapability,
} from './contract.js';
import { BlackboxEvidenceStore } from './evidence.js';
import type { BlackboxPolicyStore } from './policyStore.js';
import { receiptReferenceContext, type BlackboxEvidenceReferences } from './references.js';
import {
  digestExactHead,
  type AnchorStreamHeadInput,
  type DurableExternalTipPin,
  type ExternalTrustAnchor,
} from './trustAnchor.js';

const CLAIM_NAMESPACE = 'claim-signing';
const CLAIM_RECORD_DOMAIN = 'blackbox-claim-record-v1';
const CLAIM_SIGNATURE_DOMAIN = 'blackbox-claim-signature-v1';
const CLAIM_HEAD_DOMAIN = 'blackbox-claim-head-v1';
const MAX_KEY_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_CLAIMS_BYTES = 256 * 1024 * 1024;
const EMPTY_CLAIM_HEAD_HASH = sha256(canonicalJson({ domain: CLAIM_HEAD_DOMAIN, empty: true }));
const EMPTY_EVIDENCE_HEAD_HASH = sha256(canonicalJson({ empty: true }));

export const claimSubmissionSchema = z.object({
  capability: runCapabilitySchema,
  role: roleSchema,
  kind: claimKindSchema,
  title: z.string().min(1).max(500),
  description: z.string().max(16000),
  // Omission and [] are both rejected. Models supply opaque references, never receipt IDs.
  evidenceRefs: z.array(z.string().regex(/^[A-Za-z0-9_-]{43}$/)).min(1).max(100),
  parentClaimId: z.string().regex(/^claim_[a-f0-9]{32}$/).optional(),
}).strict();
export type ClaimSubmission = z.infer<typeof claimSubmissionSchema>;

export const claimRecordSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  claimId: z.string().regex(/^claim_[a-f0-9]{32}$/),
  findingId: z.string().regex(/^finding_[a-f0-9]{32}$/),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  engagementId: z.string().min(1),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  role: roleSchema,
  kind: claimKindSchema,
  title: z.string().min(1).max(500),
  description: z.string().max(16000),
  receiptIds: z.array(z.string().regex(/^receipt_[a-f0-9]{32}$/)).min(1).max(100),
  parentClaimId: z.string().regex(/^claim_[a-f0-9]{32}$/).optional(),
  sequence: z.number().int().nonnegative(),
  previousHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  recordHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.number().int().nonnegative(),
  authenticity: z.literal('model_assertion_not_observation'),
  // The exact authenticated evidence snapshot used for this assertion.
  evidenceHeadDigest: z.string().regex(/^[a-f0-9]{64}$/),
  evidenceReceiptCount: z.number().int().nonnegative(),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[a-f0-9]{128}$/),
}).strict();
export type BlackboxClaim = z.infer<typeof claimRecordSchema>;

export const signedClaimHeadSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  engagementId: z.string().min(1),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  // -1 is the signed genesis head for an empty claim log.
  sequence: z.number().int().min(-1),
  headHash: z.string().regex(/^[a-f0-9]{64}$/),
  claimCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[a-f0-9]{128}$/),
}).strict();
export type SignedClaimHead = z.infer<typeof signedClaimHeadSchema>;

export interface BlackboxClaimStoreOptions {
  operatorRoot: string;
  capability: RunCapability;
  policyStore: BlackboxPolicyStore;
  evidence: BlackboxEvidenceStore;
  references: BlackboxEvidenceReferences;
  /** Required for genuine evidence; must name a file outside operatorRoot. */
  trustedClaimHeadPath?: string;
  now?: () => number;
  /** Optional external monotonic anchor for this run's claim stream. */
  trustAnchor?: ExternalTrustAnchor;
  /** Optional host-owned synchronous durable tip pin; requires trustAnchor. */
  tipPin?: DurableExternalTipPin;
}

type ClaimUnsigned = Omit<BlackboxClaim, 'recordHash' | 'publicKeyId' | 'signature'>;
type ClaimSigned = Omit<BlackboxClaim, 'signature'>;
type ClaimHeadUnsigned = Omit<SignedClaimHead, 'signature'>;

interface KeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyId: string;
}

interface VerifiedClaimSnapshot {
  claims: BlackboxClaim[];
  head: SignedClaimHead;
}

interface VerifiedEvidenceSnapshot {
  receipts: EvidenceReceipt[];
  headDigest: string;
  receiptCount: number;
}

const privateKeySchema = z.object({
  namespace: z.literal(CLAIM_NAMESPACE),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  privateKey: z.string().min(1),
  publicKey: z.string().min(1),
}).strict();
const publicKeySchema = z.object({
  namespace: z.literal(CLAIM_NAMESPACE),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  publicKey: z.string().min(1),
}).strict();
const evidencePublicKeySchema = z.object({
  namespace: z.literal('evidence-signing'),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  publicKey: z.string().min(1),
}).strict();

// A process-wide anchor covers multiple store instances, not only one object.
// The external signed head remains the cross-restart trust anchor; an older,
// valid log/head pair restored after a restart needs an external monotonic anchor.
const PROCESS_TRUSTED_HEADS = new Map<string, SignedClaimHead>();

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
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink claim path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) throw new Error(`non-directory claim path ancestor: ${current}`);
  }
}

function safeRead(path: string, maxBytes: number): string {
  assertSafeComponents(path);
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`claim path is not a regular file: ${path}`);
  if ((stat.mode & 0o777) !== 0o600) throw new Error(`claim file mode must be 0600: ${path}`);
  if (stat.size > maxBytes) throw new Error(`claim file exceeds size limit: ${path}`);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || (before.mode & 0o777) !== 0o600 || before.size > maxBytes) {
      throw new Error('unsafe claim file descriptor');
    }
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || data.length !== after.size) {
      throw new Error('claim file changed while being read');
    }
    const current = lstatSync(path);
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error('claim file was replaced while being read');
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
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`refusing unsafe claim replacement: ${path}`);
  }
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    writeFileSync(fd, data, 'utf8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (pathExists(path)) {
      const existing = lstatSync(path);
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`refusing unsafe claim replacement: ${path}`);
    }
    renameSync(temporary, path);
    const finalFd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      if (!fstatSync(finalFd).isFile()) throw new Error('atomic claim replacement is not a regular file');
      fchmodSync(finalFd, 0o600);
      fsyncSync(finalFd);
    } finally {
      closeSync(finalFd);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (pathExists(temporary)) unlinkSync(temporary);
  }
}

function atomicJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

function outside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function keyId(key: KeyObject): string {
  return sha256(key.export({ type: 'spki', format: 'der' }));
}

function publicDer(key: KeyObject): Buffer {
  return key.export({ type: 'spki', format: 'der' }) as Buffer;
}

function claimRecordPayload(claim: ClaimUnsigned): string {
  return canonicalJson({ domain: CLAIM_RECORD_DOMAIN, payload: claim });
}

function claimSignaturePayload(claim: ClaimSigned): string {
  return canonicalJson({ domain: CLAIM_SIGNATURE_DOMAIN, payload: claim });
}

function claimHeadPayload(head: ClaimHeadUnsigned): string {
  return canonicalJson({ domain: CLAIM_HEAD_DOMAIN, payload: head });
}

function verifySignature(key: KeyObject, payload: string, signature: string): boolean {
  try {
    return cryptoVerify(null, Buffer.from(payload), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Host-owned authenticated claim log. Claims remain model assertions, not
 * observations; signatures authenticate host custody and chain completeness,
 * not the truth of the model's statement. Real evidence requires explicit
 * provisioning and an external signed head. A narrow node:test-only compatibility
 * mode supports the legacy fake-evidence fixture with an in-memory signed head.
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
  anchor.verifyStreamHead(input);
}

export class BlackboxClaimStore {
  readonly path: string;
  readonly headPath?: string;
  readonly privateKeyPath: string;
  readonly publicKeyPath: string;
  private readonly lockPath: string;
  private readonly operatorRoot: string;
  private readonly capabilityCanonical: string;
  private readonly testDoubleMode: boolean;
  private trustAnchor?: ExternalTrustAnchor;
  private readonly tipPin?: DurableExternalTipPin;
  private memoryHead?: SignedClaimHead;
  private lastVerifiedMemoryHead?: SignedClaimHead;

  constructor(private readonly options: BlackboxClaimStoreOptions) {
    if (!isAbsolute(options.operatorRoot)) throw new Error('claim operatorRoot must be absolute');
    this.operatorRoot = resolve(options.operatorRoot);
    this.capabilityCanonical = canonicalJson(options.capability);
    if (options.tipPin && !options.trustAnchor) throw new Error('claim durable tip pin requires a trust anchor');
    this.trustAnchor = options.trustAnchor;
    this.tipPin = options.tipPin;
    this.path = resolve(this.operatorRoot, '.shadow', 'blackbox', 'claims', options.capability.runId, 'claims.jsonl');
    this.lockPath = `${this.path}.lock`;
    this.privateKeyPath = resolve(this.operatorRoot, '.shadow', 'blackbox', 'keys', 'claim-signing-private.json');
    this.publicKeyPath = resolve(this.operatorRoot, '.shadow', 'blackbox', 'keys', 'claim-signing-public.json');

    const genuineEvidence = options.evidence instanceof BlackboxEvidenceStore;
    this.testDoubleMode = !genuineEvidence && options.trustedClaimHeadPath === undefined &&
      Boolean(process.env.NODE_TEST_CONTEXT) && basename(this.operatorRoot).startsWith('blackbox-claims-test-');
    if (!genuineEvidence && !this.testDoubleMode) {
      throw new Error('claim store requires genuine evidence or the narrow legacy node:test fixture mode');
    }
    if (genuineEvidence && options.trustedClaimHeadPath === undefined) {
      throw new Error('trustedClaimHeadPath is required for genuine evidence');
    }
    if (options.trustedClaimHeadPath !== undefined) {
      if (!isAbsolute(options.trustedClaimHeadPath)) throw new Error('trusted claim head path must be absolute');
      this.headPath = resolve(options.trustedClaimHeadPath);
      if (!outside(this.operatorRoot, this.headPath)) {
        throw new Error('trusted claim head must be outside operatorRoot');
      }
    }
    if (this.testDoubleMode) this.provisionKeys();
  }

  /** Provision dedicated custody without a capability or head, for advance public-key pinning. */
  static provisionKeyCustody(operatorRoot: string): string {
    if (!isAbsolute(operatorRoot)) throw new Error('claim operatorRoot must be absolute');
    const root = resolve(operatorRoot);
    const privatePath = resolve(root, '.shadow', 'blackbox', 'keys', 'claim-signing-private.json');
    const publicPath = resolve(root, '.shadow', 'blackbox', 'keys', 'claim-signing-public.json');
    const privateExists = pathExists(privatePath);
    const publicExists = pathExists(publicPath);
    if (privateExists !== publicExists) throw new Error('claim signing key custody is incomplete');
    if (privateExists) {
      return publicKeySchema.parse(JSON.parse(safeRead(publicPath, MAX_KEY_BYTES))).publicKeyId;
    }
    const pair = generateKeyPairSync('ed25519');
    const id = keyId(pair.publicKey);
    const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    atomicJson(privatePath, {
      namespace: CLAIM_NAMESPACE, publicKeyId: id, privateKey: privatePem, publicKey: publicPem,
    });
    atomicJson(publicPath, { namespace: CLAIM_NAMESPACE, publicKeyId: id, publicKey: publicPem });
    return id;
  }

  /** Provision or validate dedicated claim custody, then initialize this run. */
  provisionKeys(): string {
    const id = BlackboxClaimStore.provisionKeyCustody(this.operatorRoot);
    const validated = this.loadKeyPair().keyId;
    if (id !== validated) throw new Error('claim public key identity mismatch');
    this.initialize();
    return validated;
  }

  /** Initialize an empty run once, or authenticate and return its existing head. */
  initialize(): SignedClaimHead {
    return this.exclusive(() => {
    const keys = this.loadKeyPair();
    if (this.testDoubleMode) {
      if (this.memoryHead) return this.verifySnapshot(this.clock()).head;
      if (pathExists(this.path)) throw new Error('refusing to create an in-memory genesis over an existing claim log');
      this.assertCurrentPolicy(this.clock());
      const head = this.mintHead([], keys, this.clock());
      this.memoryHead = head;
      return this.verifySnapshot(this.clock()).head;
    }
    const headPath = this.externalHeadPath();
    if (pathExists(headPath)) return this.verifySnapshot(this.clock()).head;
    if (pathExists(this.path)) throw new Error('refusing to create claim genesis over an existing claim log');
    this.assertCurrentPolicy(this.clock());
    const head = this.mintHead([], keys, this.clock());
    atomicJson(headPath, head);
    this.publishHead(head);
    return this.verifySnapshot(this.clock()).head;
    });
  }

  /** Model-facing worker submission. Only workers may create finding claims. */
  submit(raw: unknown): BlackboxClaim {
    const input = claimSubmissionSchema.parse(raw);
    if (input.role !== 'worker' || input.kind !== 'finding_claim') {
      throw new Error('only a worker may submit a finding claim');
    }
    if (input.parentClaimId !== undefined) throw new Error('a new finding claim cannot have a parent claim');
    return this.append(input, 'finding');
  }

  /** Host-only recording of a verifier opinion; never exposed as a model tool. */
  recordOpinion(raw: unknown): BlackboxClaim {
    const input = claimSubmissionSchema.parse(raw);
    if (input.role !== 'verifier' || input.kind !== 'verifier_opinion') {
      throw new Error('only the host may record a verifier opinion');
    }
    return this.append(input, 'opinion');
  }

  get(claimId: string): BlackboxClaim | undefined {
    return this.readClaims().find((claim) => claim.claimId === claimId);
  }

  readClaims(): BlackboxClaim[] {
    return this.verifySnapshot(this.clock()).claims;
  }

  private append(input: ClaimSubmission, mode: 'finding' | 'opinion'): BlackboxClaim {
    const lock = this.acquireLock();
    try {
      return this.exclusive(() => this.appendExclusive(input, mode));
    } finally {
      this.releaseLock(lock);
    }
  }

  private appendExclusive(input: ClaimSubmission, mode: 'finding' | 'opinion'): BlackboxClaim {
      const capability = runCapabilitySchema.parse(input.capability);
      if (canonicalJson(capability) !== this.capabilityCanonical) throw new Error('claim capability binding mismatch');
      const initial = this.verifySnapshot(this.clock());
      const evidence = this.readVerifiedEvidence(this.clock(), capability);
      const byId = new Map(evidence.receipts.map((receipt) => [receipt.receiptId, receipt]));
      const receiptIds = input.evidenceRefs.map((reference) => {
        const roles = input.role === 'verifier' ? ['verifier', 'worker'] as const : [input.role] as const;
        let resolved: ReturnType<BlackboxEvidenceReferences['resolveHost']> | undefined;
        for (const role of roles) {
          try {
            resolved = this.options.references.resolveHost(reference, capability, role);
            break;
          } catch (error) {
            if ((error as Error).message !== 'evidence reference role binding mismatch') throw error;
          }
        }
        if (!resolved) throw new Error('evidence reference role binding mismatch');
        const receipt = byId.get(resolved.receiptId);
        if (!receipt) throw new Error('evidence reference does not resolve to a receipt in the authenticated snapshot');
        if (resolved.contextCanonical !== canonicalJson(receiptReferenceContext(resolved.context.role, receipt))) {
          throw new Error('evidence reference identity/origin does not match the signed receipt');
        }
        if (receipt.runId !== capability.runId || receipt.engagementId !== capability.engagementId ||
            receipt.policyGeneration !== capability.policyGeneration || receipt.policyDigest !== capability.policyDigest) {
          throw new Error('claim receipt policy binding mismatch');
        }
        return resolved.receiptId;
      });
      if (receiptIds.length === 0 || new Set(receiptIds).size !== receiptIds.length) {
        throw new Error('claim evidence references must be nonempty and distinct');
      }

      // Re-authorize policy and re-authenticate the complete claim snapshot after
      // evidence resolution. This narrows, but cannot eliminate, cross-file races.
      const commitNow = this.clock();
      const current = this.verifySnapshot(commitNow);
      if (canonicalJson(initial.claims) !== canonicalJson(current.claims) ||
          canonicalJson(initial.head) !== canonicalJson(current.head)) {
        throw new Error('claim log changed while evidence was being verified');
      }
      const existing = current.claims;
      const previous = existing.at(-1);
      if (previous && commitNow < previous.createdAt) throw new Error('claim timestamp moved backwards');

      let findingId: string;
      if (mode === 'opinion') {
        if (!input.parentClaimId) throw new Error('verifier opinion requires an existing worker finding claim parent');
        const parent = existing.find((claim) => claim.claimId === input.parentClaimId);
        if (!parent || parent.role !== 'worker' || parent.kind !== 'finding_claim') {
          throw new Error('verifier opinion parent must be an existing worker finding claim');
        }
        if (parent.runId !== capability.runId || parent.engagementId !== capability.engagementId ||
            parent.policyGeneration !== capability.policyGeneration || parent.policyDigest !== capability.policyDigest) {
          throw new Error('verifier opinion parent run/policy binding mismatch');
        }
        findingId = parent.findingId;
      } else {
        if (input.parentClaimId !== undefined) throw new Error('a new finding claim cannot have a parent claim');
        const findingIds = new Set(existing.filter((claim) => claim.kind === 'finding_claim').map((claim) => claim.findingId));
        findingId = this.mintUniqueId('finding', findingIds);
      }
      const claimId = this.mintUniqueId('claim', new Set(existing.map((claim) => claim.claimId)));
      const keys = this.loadKeyPair(current.head.publicKeyId);
      const unsigned: ClaimUnsigned = {
        version: BLACKBOX_VERSION,
        claimId,
        findingId,
        runId: capability.runId,
        engagementId: capability.engagementId,
        policyGeneration: capability.policyGeneration,
        policyDigest: capability.policyDigest,
        role: input.role,
        kind: input.kind,
        title: input.title,
        description: input.description,
        receiptIds,
        parentClaimId: input.parentClaimId,
        sequence: previous ? previous.sequence + 1 : 0,
        previousHash: previous?.recordHash ?? null,
        createdAt: commitNow,
        authenticity: 'model_assertion_not_observation',
        evidenceHeadDigest: evidence.headDigest,
        evidenceReceiptCount: evidence.receiptCount,
      };
      const recordHash = sha256(claimRecordPayload(unsigned));
      const signed: ClaimSigned = { ...unsigned, recordHash, publicKeyId: keys.keyId };
      const claim = claimRecordSchema.parse({
        ...signed,
        signature: cryptoSign(null, Buffer.from(claimSignaturePayload(signed)), keys.privateKey).toString('hex'),
      });
      const next = [...existing, claim];
      const head = this.mintHead(next, keys, commitNow, current.head);

      // Individual files are atomic, but the pair is not. A crash between these
      // writes leaves a stale head and every subsequent read/append fails closed.
      atomicWrite(this.path, `${next.map((item) => JSON.stringify(item)).join('\n')}\n`);
      if (this.testDoubleMode) this.memoryHead = head;
      else {
        atomicJson(this.externalHeadPath(), head);
        this.publishHead(head);
      }

      const persisted = this.verifySnapshot(commitNow);
      if (canonicalJson(persisted.head) !== canonicalJson(head) ||
          canonicalJson(persisted.claims.at(-1)) !== canonicalJson(claim)) {
        throw new Error('persisted claim snapshot failed post-write verification');
      }
      return persisted.claims.at(-1)!;
  }

  /** Explicit exact-head republication after signed epoch recovery. */
  recoverWithTrustAnchor(anchor: ExternalTrustAnchor, now = this.clock()): VerifiedClaimSnapshot {
    return anchor.exclusive(() => {
      const snapshot = this.verifySnapshotInternal(now, false, false);
      const input = this.anchorInput(snapshot.head);
      const current = this.verifySnapshotInternal(now, false, false);
      if (canonicalJson(current) !== canonicalJson(snapshot)) {
        throw new Error('claim source changed during signed recovery');
      }
      publishRecoveredHead(anchor, input);
      return this.verifySnapshotInternal(now, true, true, { anchor, expected: snapshot });
    });
  }

  private readVerifiedEvidence(now: number, capability: RunCapability): VerifiedEvidenceSnapshot {
    if (this.testDoubleMode) {
      const verification = this.options.evidence.verify(now);
      if (!verification.valid) throw new Error(`claim evidence chain is not verified: ${verification.reason ?? 'unknown'}`);
      const receipts = this.options.evidence.readReceipts().map((receipt) => receiptSchema.parse(receipt));
      const ids = new Set<string>();
      for (const receipt of receipts) {
        if (ids.has(receipt.receiptId)) throw new Error('duplicate evidence receipt ID');
        ids.add(receipt.receiptId);
        this.assertReceiptBinding(receipt, capability);
      }
      return {
        receipts,
        headDigest: sha256(canonicalJson({ testDouble: 'legacy-node-test', receipts })),
        receiptCount: receipts.length,
      };
    }

    // Use the exact array and head returned by one authentication boundary.
    // A separate readReceipts() call could otherwise observe a later writer.
    const snapshot = this.options.evidence.verifySnapshot(now);
    const receipts = snapshot.receipts.map((receipt) => receiptSchema.parse(receipt));
    const head = signedHeadSchema.parse(snapshot.head);
    const evidenceKey = this.loadEvidencePublicKey(head.publicKeyId);
    if (!validTimestamp(head.createdAt) || !Number.isSafeInteger(head.sequence) ||
        !Number.isSafeInteger(head.receiptCount) || head.createdAt > now + 60_000) {
      throw new Error('evidence head sequence/count/timestamp is invalid');
    }
    if (head.runId !== capability.runId || head.policyGeneration !== capability.policyGeneration ||
        head.policyDigest !== capability.policyDigest) {
      throw new Error('evidence head run/policy binding mismatch');
    }
    const { signature: headSignature, ...unsignedHead } = head;
    if (!verifySignature(evidenceKey, canonicalJson(unsignedHead), headSignature)) {
      throw new Error('evidence head signature mismatch');
    }
    if (head.receiptCount !== receipts.length || head.sequence !== receipts.length - 1) {
      throw new Error('evidence snapshot completeness mismatch');
    }

    let previousHead: string | null = null;
    const ids = new Set<string>();
    for (let index = 0; index < receipts.length; index++) {
      const receipt = receipts[index]!;
      if (receipt.sequence !== index || receipt.previousHead !== previousHead || ids.has(receipt.receiptId)) {
        throw new Error('evidence receipt sequence/parent/duplicate-ID mismatch');
      }
      this.assertReceiptBinding(receipt, capability);
      if (new Set(receipt.parentReceiptIds).size !== receipt.parentReceiptIds.length ||
          receipt.parentReceiptIds.some((id) => !ids.has(id))) {
        throw new Error('evidence parent receipt IDs must reference distinct earlier receipts');
      }
      ids.add(receipt.receiptId);
      const { signature, headHash, ...unsigned } = receipt;
      if (sha256(canonicalJson(unsigned)) !== headHash ||
          !verifySignature(evidenceKey, canonicalJson({ ...unsigned, headHash }), signature)) {
        throw new Error('evidence receipt hash/signature mismatch');
      }
      previousHead = headHash;
    }
    const expectedHeadHash = receipts.length === 0 ? EMPTY_EVIDENCE_HEAD_HASH : previousHead;
    if (head.headHash !== expectedHeadHash) throw new Error('evidence head does not match the exact candidate receipts');

    // The head and candidate array are now authenticated as one in-memory snapshot.
    // Later ledger writes cannot change the receipts or head digest signed into the claim.
    return {
      receipts,
      headDigest: digestExactHead('evidence', head),
      receiptCount: receipts.length,
    };
  }

  private assertReceiptBinding(receipt: EvidenceReceipt, capability: RunCapability): void {
    if (receipt.runId !== capability.runId || receipt.engagementId !== capability.engagementId ||
        receipt.policyGeneration !== capability.policyGeneration || receipt.policyDigest !== capability.policyDigest) {
      throw new Error('evidence receipt run/policy binding mismatch');
    }
  }

  private loadEvidencePublicKey(expectedId: string): KeyObject {
    const evidence = this.options.evidence;
    if (!(evidence instanceof BlackboxEvidenceStore)) throw new Error('genuine evidence custody is required');
    const stored = evidencePublicKeySchema.parse(JSON.parse(safeRead(evidence.publicKeyPath, MAX_KEY_BYTES)));
    const key = createPublicKey(stored.publicKey);
    if (key.asymmetricKeyType !== 'ed25519' || stored.publicKeyId !== expectedId || keyId(key) !== expectedId) {
      throw new Error('evidence public key identity mismatch');
    }
    return key;
  }

  private verifySnapshot(now: number): VerifiedClaimSnapshot {
    return this.exclusive(() => this.verifySnapshotInternal(now, true));
  }

  private verifySnapshotInternal(
    now: number,
    authenticateAnchor: boolean,
    commitTrust = true,
    recovery?: { anchor: ExternalTrustAnchor; expected: VerifiedClaimSnapshot },
  ): VerifiedClaimSnapshot {
    if (!validTimestamp(now)) throw new Error('claim verification time is invalid');
    const keys = this.loadKeyPair();
    this.assertCurrentPolicy(now, commitTrust);
    const capability = this.options.capability;
    const claims = this.readClaimsUnsafe();
    const head = this.testDoubleMode
      ? this.memoryHead
      : signedClaimHeadSchema.parse(JSON.parse(safeRead(this.externalHeadPath(), MAX_HEAD_BYTES)));
    if (!head) throw new Error('trusted signed claim head is missing; provision dedicated operator custody first');
    if (head.runId !== capability.runId || head.engagementId !== capability.engagementId ||
        head.policyGeneration !== capability.policyGeneration || head.policyDigest !== capability.policyDigest ||
        head.publicKeyId !== keys.keyId) {
      throw new Error('claim head run/engagement/policy/key binding mismatch');
    }
    if (!Number.isSafeInteger(head.sequence) || !Number.isSafeInteger(head.claimCount) ||
        !validTimestamp(head.createdAt) || head.createdAt > now + 60_000) {
      throw new Error('claim head sequence/count/timestamp is invalid');
    }
    if (head.sequence !== claims.length - 1 || head.claimCount !== claims.length) {
      throw new Error('claim head completeness mismatch (truncation, fork, or stale head)');
    }
    const { signature: headSignature, ...unsignedHead } = head;
    if (!verifySignature(keys.publicKey, claimHeadPayload(unsignedHead), headSignature)) {
      throw new Error('claim head signature mismatch');
    }

    let previousHash: string | null = null;
    let previousCreatedAt: number | undefined;
    const ids = new Set<string>();
    const findingIds = new Set<string>();
    const byId = new Map<string, BlackboxClaim>();
    for (let index = 0; index < claims.length; index++) {
      const claim = claims[index]!;
      if (!Number.isSafeInteger(claim.sequence) || !Number.isSafeInteger(claim.createdAt) ||
          !Number.isSafeInteger(claim.evidenceReceiptCount) || !validTimestamp(claim.createdAt) ||
          claim.createdAt > now + 60_000 || (previousCreatedAt !== undefined && claim.createdAt < previousCreatedAt)) {
        throw new Error('claim sequence/timestamp/evidence count is invalid');
      }
      if (claim.sequence !== index || claim.previousHash !== previousHash) {
        throw new Error('claim sequence/previousHash mismatch');
      }
      if (ids.has(claim.claimId)) throw new Error('duplicate claim ID');
      if (claim.runId !== capability.runId || claim.engagementId !== capability.engagementId ||
          claim.policyGeneration !== capability.policyGeneration || claim.policyDigest !== capability.policyDigest ||
          claim.publicKeyId !== keys.keyId) {
        throw new Error('claim run/engagement/policy/key binding mismatch');
      }
      if (claim.receiptIds.length === 0 || new Set(claim.receiptIds).size !== claim.receiptIds.length ||
          claim.evidenceReceiptCount < claim.receiptIds.length) {
        throw new Error('claim receipt IDs must be nonempty, distinct, and present in the evidence snapshot count');
      }
      const { signature, recordHash, publicKeyId: _publicKeyId, ...unsigned } = claim;
      if (sha256(claimRecordPayload(unsigned)) !== recordHash) throw new Error('claim recordHash mismatch');
      const signed: ClaimSigned = { ...unsigned, recordHash, publicKeyId: claim.publicKeyId };
      if (!verifySignature(keys.publicKey, claimSignaturePayload(signed), signature)) {
        throw new Error('claim signature mismatch');
      }

      if (claim.role === 'worker' && claim.kind === 'finding_claim') {
        if (claim.parentClaimId !== undefined) throw new Error('finding claim cannot have a parent');
        if (findingIds.has(claim.findingId)) throw new Error('duplicate finding claim findingId');
        findingIds.add(claim.findingId);
      } else if (claim.role === 'verifier' && claim.kind === 'verifier_opinion') {
        const parent = claim.parentClaimId ? byId.get(claim.parentClaimId) : undefined;
        if (!parent || parent.role !== 'worker' || parent.kind !== 'finding_claim' || parent.sequence >= claim.sequence) {
          throw new Error('verifier opinion parent must be an earlier worker finding claim');
        }
        if (parent.findingId !== claim.findingId || parent.runId !== claim.runId ||
            parent.engagementId !== claim.engagementId || parent.policyGeneration !== claim.policyGeneration ||
            parent.policyDigest !== claim.policyDigest) {
          throw new Error('verifier opinion parent finding/run/policy binding mismatch');
        }
      } else {
        throw new Error('claim role/kind combination is not authorized');
      }
      ids.add(claim.claimId);
      byId.set(claim.claimId, claim);
      previousHash = recordHash;
      previousCreatedAt = claim.createdAt;
    }
    const expectedHeadHash = claims.length === 0 ? EMPTY_CLAIM_HEAD_HASH : previousHash;
    if (head.headHash !== expectedHeadHash) throw new Error('claim head does not match final record or empty genesis');
    if (head.sequence === -1 && (head.claimCount !== 0 || claims.length !== 0)) {
      throw new Error('invalid empty claim genesis head');
    }
    this.assertHeadProgress(head, claims);
    const anchor = recovery?.anchor ?? this.trustAnchor;
    if (authenticateAnchor && anchor) {
      const anchored = anchor.verifyStreamHead(this.anchorInput(head));
      if (canonicalJson(anchored.head) !== canonicalJson(head)) {
        throw new Error('authenticated claim head differs from the candidate');
      }
    }
    const candidate = { claims, head };
    if (recovery && canonicalJson(candidate) !== canonicalJson(recovery.expected)) {
      throw new Error('claim source differs from the signed recovery snapshot');
    }
    if (commitTrust && !recovery) this.assertCurrentPolicy(now, true, true);
    if (commitTrust) {
      this.commitHeadProgress(head);
      if (recovery) this.trustAnchor = recovery.anchor;
    }
    return { claims, head: structuredClone(head) };
  }

  private readClaimsUnsafe(): BlackboxClaim[] {
    if (!pathExists(this.path)) return [];
    const text = safeRead(this.path, MAX_CLAIMS_BYTES);
    if (text === '') return [];
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines.map((line, index) => {
      try {
        return claimRecordSchema.parse(JSON.parse(line));
      } catch (error) {
        throw new Error(`invalid claim at line ${index + 1}: ${(error as Error).message}`);
      }
    });
  }

  private assertCurrentPolicy(now: number, latchRevoked = true, commit = false): void {
    const capability = runCapabilitySchema.parse(this.options.capability);
    const spec = commit
      ? this.options.policyStore.authorize(capability, now)
      : this.options.policyStore.authorizeSnapshot(capability, now, latchRevoked);
    if (spec.engagementId !== capability.engagementId || spec.policyGeneration !== capability.policyGeneration ||
        spec.policyDigest !== capability.policyDigest) {
      throw new Error('claim policy binding mismatch');
    }
    if (!this.testDoubleMode && resolve(spec.operatorRoot) !== this.operatorRoot) {
      throw new Error('claim policy operatorRoot binding mismatch');
    }
  }

  private assertHeadProgress(head: SignedClaimHead, claims: BlackboxClaim[]): void {
    const previous = this.testDoubleMode
      ? this.lastVerifiedMemoryHead
      : PROCESS_TRUSTED_HEADS.get(this.externalHeadPath());
    if (previous) {
      if (previous.publicKeyId !== head.publicKeyId) throw new Error('trusted claim signing key changed');
      if (canonicalJson(previous) !== canonicalJson(head)) {
        if (head.sequence < previous.sequence) throw new Error('stale trusted claim head');
        if (head.sequence === previous.sequence) throw new Error('trusted claim head replaced at the same sequence');
        if (head.createdAt < previous.createdAt) throw new Error('trusted claim head timestamp moved backwards');
        if (previous.sequence >= 0 && claims[previous.sequence]?.recordHash !== previous.headHash) {
          throw new Error('trusted claim head fork: previously trusted prefix changed');
        }
      }
    }
  }

  private commitHeadProgress(head: SignedClaimHead): void {
    const trusted = structuredClone(head);
    if (this.testDoubleMode) this.lastVerifiedMemoryHead = trusted;
    else PROCESS_TRUSTED_HEADS.set(this.externalHeadPath(), trusted);
  }

  private mintHead(claims: BlackboxClaim[], keys: KeyPair, createdAt: number, previous?: SignedClaimHead): SignedClaimHead {
    if (!validTimestamp(createdAt)) throw new Error('claim head timestamp is invalid');
    if (previous && createdAt < previous.createdAt) throw new Error('claim head timestamp moved backwards');
    const last = claims.at(-1);
    const unsigned: ClaimHeadUnsigned = {
      version: BLACKBOX_VERSION,
      runId: this.options.capability.runId,
      engagementId: this.options.capability.engagementId,
      policyGeneration: this.options.capability.policyGeneration,
      policyDigest: this.options.capability.policyDigest,
      sequence: last?.sequence ?? -1,
      headHash: last?.recordHash ?? EMPTY_CLAIM_HEAD_HASH,
      claimCount: claims.length,
      createdAt,
      publicKeyId: keys.keyId,
    };
    return signedClaimHeadSchema.parse({
      ...unsigned,
      signature: cryptoSign(null, Buffer.from(claimHeadPayload(unsigned)), keys.privateKey).toString('hex'),
    });
  }

  private mintUniqueId(prefix: 'claim' | 'finding', existing: Set<string>): string {
    for (let attempt = 0; attempt < 8; attempt++) {
      const id = `${prefix}_${randomBytes(16).toString('hex')}`;
      if (!existing.has(id)) return id;
    }
    throw new Error(`unable to mint a unique ${prefix} ID`);
  }

  private loadKeyPair(expectedId?: string): KeyPair {
    if (!pathExists(this.privateKeyPath) || !pathExists(this.publicKeyPath)) {
      throw new Error('claim signing key is missing; provision dedicated operator custody first');
    }
    const privateStored = privateKeySchema.parse(JSON.parse(safeRead(this.privateKeyPath, MAX_KEY_BYTES)));
    const publicStored = publicKeySchema.parse(JSON.parse(safeRead(this.publicKeyPath, MAX_KEY_BYTES)));
    if (privateStored.publicKeyId !== publicStored.publicKeyId) throw new Error('claim key identity mismatch');
    if (expectedId !== undefined && publicStored.publicKeyId !== expectedId) throw new Error('claim public key identity mismatch');
    const privateKey = createPrivateKey(privateStored.privateKey);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('claim private key must be Ed25519');
    const derivedPublic = createPublicKey(privateKey);
    const storedPrivatePublic = createPublicKey(privateStored.publicKey);
    const storedPublic = createPublicKey(publicStored.publicKey);
    if (storedPrivatePublic.asymmetricKeyType !== 'ed25519' || storedPublic.asymmetricKeyType !== 'ed25519' ||
        !publicDer(derivedPublic).equals(publicDer(storedPrivatePublic)) ||
        !publicDer(derivedPublic).equals(publicDer(storedPublic))) {
      throw new Error('claim private/public key pair mismatch');
    }
    const id = keyId(derivedPublic);
    if (id !== privateStored.publicKeyId || id !== publicStored.publicKeyId ||
        (expectedId !== undefined && id !== expectedId)) {
      throw new Error('claim public key digest mismatch');
    }
    return { privateKey, publicKey: derivedPublic, keyId: id };
  }

  private acquireLock(): { fd: number; dev: number; ino: number } {
    const parent = dirname(this.lockPath);
    assertSafeComponents(parent);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    assertSafeComponents(this.lockPath);
    let fd: number;
    try {
      fd = openSync(this.lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    } catch {
      throw new Error('claim append lock exists; concurrent append or stale crash lock requires explicit operator recovery');
    }
    try {
      writeFileSync(fd, `${process.pid}\n`, 'utf8');
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
      const stat = fstatSync(fd);
      return { fd, dev: stat.dev, ino: stat.ino };
    } catch (error) {
      closeSync(fd);
      if (pathExists(this.lockPath)) unlinkSync(this.lockPath);
      throw error;
    }
  }

  private releaseLock(lock: { fd: number; dev: number; ino: number }): void {
    closeSync(lock.fd);
    if (!pathExists(this.lockPath)) return;
    const stat = lstatSync(this.lockPath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('claim lock path was replaced');
    if (stat.dev === lock.dev && stat.ino === lock.ino) unlinkSync(this.lockPath);
    else throw new Error('claim lock file was replaced');
  }

  private exclusive<T>(operation: () => T): T {
    return this.trustAnchor ? this.trustAnchor.exclusive(operation) : operation();
  }

  private anchorInput(head: SignedClaimHead): AnchorStreamHeadInput {
    return {
      kind: 'claim',
      runId: head.runId,
      engagementId: head.engagementId,
      policyGeneration: head.policyGeneration,
      policyDigest: head.policyDigest,
      headHash: head.headHash,
      headSequence: head.sequence,
      head,
    };
  }

  private publishHead(head: SignedClaimHead): void {
    const anchor = this.trustAnchor;
    if (!anchor) return;
    const input = this.anchorInput(head);
    if (this.tipPin) anchor.publishStreamHeadDurably(input, this.tipPin);
    else anchor.publishStreamHead(input);
  }

  private externalHeadPath(): string {
    if (!this.headPath) throw new Error('trusted claim head path is not configured');
    return this.headPath;
  }

  private clock(): number {
    const value = this.options.now?.() ?? Date.now();
    if (!validTimestamp(value)) throw new Error('claim clock is invalid');
    return value;
  }
}

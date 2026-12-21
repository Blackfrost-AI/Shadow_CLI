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
  engagementSpecSchema,
  runCapabilitySchema,
  sha256,
  type EngagementSpec,
  type RunCapability,
} from './contract.js';
import {
  GLOBAL_POLICY_ANCHOR_RUN_ID,
  digestExactHead,
  type AnchorStreamHeadInput,
  type DurableExternalTipPin,
  type ExternalTrustAnchor,
} from './trustAnchor.js';

/** Operator-rooted policy and host-issued run capabilities. */
const POLICY_DOMAIN = 'blackbox-policy-envelope-v1';
const CAPABILITY_DOMAIN = 'blackbox-run-capability-v1';
const POLICY_NAMESPACE = 'policy-signing';
const MAX_POLICY_BYTES = 8 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;

const policyEnvelopeSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  spec: engagementSpecSchema,
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[a-f0-9]{128}$/),
  revokedAt: z.number().int().nonnegative().optional(),
  revocationReason: z.string().min(1).max(1000).optional(),
}).strict().refine((value) => value.revocationReason === undefined || value.revokedAt !== undefined, {
  message: 'revocationReason requires revokedAt',
});

type PolicyEnvelope = z.infer<typeof policyEnvelopeSchema>;

const privateKeySchema = z.object({
  namespace: z.literal(POLICY_NAMESPACE),
  privateKey: z.string().min(1),
}).strict();
const publicKeySchema = z.object({
  namespace: z.literal(POLICY_NAMESPACE),
  publicKeyId: z.string().regex(/^[a-f0-9]{64}$/),
  publicKey: z.string().min(1),
}).strict();

export type PolicyInput = Omit<EngagementSpec, 'operatorRoot' | 'policyGeneration' | 'policyDigest'> & {
  operatorRoot?: string;
  policyGeneration?: number;
  policyDigest?: string;
};

interface KeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyId: string;
}

interface AuthenticatedPolicySnapshot {
  spec: EngagementSpec;
  envelope: PolicyEnvelope;
  keys: KeyPair;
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
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink blackbox path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) throw new Error(`non-directory blackbox path ancestor: ${current}`);
  }
}

function safeRead(path: string, maxBytes: number): string {
  assertSafeComponents(path);
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`blackbox path is not a regular file: ${path}`);
  if (stat.size > maxBytes) throw new Error(`blackbox file exceeds size limit: ${path}`);
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes) throw new Error('unsafe blackbox file descriptor');
    const data = readFileSync(fd);
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || data.length !== after.size) {
      throw new Error('blackbox file changed while being read');
    }
    const current = lstatSync(path);
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error('blackbox file was replaced while being read');
    }
    return data.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Same-directory atomic replacement; every persisted file is mode 0600. */
function atomicWrite(path: string, data: string): void {
  const parent = dirname(path);
  assertSafeComponents(parent);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertSafeComponents(parent);
  if (pathExists(path)) {
    const existing = lstatSync(path);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`refusing unsafe blackbox replacement: ${path}`);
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
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`refusing unsafe blackbox replacement: ${path}`);
    }
    renameSync(tmp, path);
    const finalFd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      if (!fstatSync(finalFd).isFile()) throw new Error('atomic blackbox replacement is not a regular file');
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

function inside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function assertTrustedHeadPaths(root: string, evidencePath: string, claimPath: string | undefined): void {
  if (!isAbsolute(evidencePath) || inside(root, evidencePath)) {
    throw new Error('trusted evidence head must be absolute and outside operatorRoot');
  }
  if (claimPath !== undefined && (!isAbsolute(claimPath) || inside(root, claimPath))) {
    throw new Error('trusted claim head must be absolute and outside operatorRoot');
  }
  if (claimPath !== undefined && resolve(evidencePath) === resolve(claimPath)) {
    throw new Error('trusted evidence and claim heads must use distinct paths');
  }
}

function publicKeyId(key: KeyObject): string {
  return sha256(key.export({ type: 'spki', format: 'der' }));
}

function publicDer(key: KeyObject): Buffer {
  return key.export({ type: 'spki', format: 'der' }) as Buffer;
}

function policyPayload(envelope: Omit<PolicyEnvelope, 'signature'>): string {
  return canonicalJson({ domain: POLICY_DOMAIN, payload: envelope });
}

function capabilityPayload(capability: Omit<RunCapability, 'publicKeyId' | 'signature'>): string {
  return canonicalJson({ domain: CAPABILITY_DOMAIN, payload: capability });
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

export class BlackboxPolicyStore {
  readonly operatorRoot: string;
  readonly directory: string;
  readonly policyPath: string;
  readonly privateKeyPath: string;
  readonly publicKeyPath: string;
  private trustAnchor?: ExternalTrustAnchor;
  private readonly tipPin?: DurableExternalTipPin;
  private observedGeneration?: number;
  private observedDigest?: string;
  private pinnedKeyId?: string;
  private revoked = false;

  constructor(operatorRoot: string, options: {
    trustAnchor?: ExternalTrustAnchor;
    tipPin?: DurableExternalTipPin;
  } = {}) {
    if (options.tipPin && !options.trustAnchor) throw new Error('policy durable tip pin requires a trust anchor');
    if (!isAbsolute(operatorRoot)) throw new Error('blackbox operatorRoot must be absolute');
    this.operatorRoot = resolve(operatorRoot);
    this.trustAnchor = options.trustAnchor;
    this.tipPin = options.tipPin;
    this.directory = resolve(this.operatorRoot, '.shadow', 'blackbox');
    this.policyPath = resolve(this.directory, 'policy.json');
    this.privateKeyPath = resolve(this.directory, 'keys', 'policy-signing-private.pem');
    this.publicKeyPath = resolve(this.directory, 'keys', 'policy-signing-public.pem');
  }

  /** Require the exact production anchor and synchronous durable tip-pin objects. */
  assertTrustConfiguration(anchor: ExternalTrustAnchor, tipPin: DurableExternalTipPin): void {
    if (this.trustAnchor !== anchor || this.tipPin !== tipPin) {
      throw new Error('policy store is not bound to the required anchor and durable tip pin');
    }
  }

  /** Provision dedicated policy custody without creating an envelope, for advance pinning. */
  static provisionKeyCustody(operatorRoot: string): string {
    if (!isAbsolute(operatorRoot)) throw new Error('blackbox operatorRoot must be absolute');
    const directory = resolve(operatorRoot, '.shadow', 'blackbox');
    const privatePath = resolve(directory, 'keys', 'policy-signing-private.pem');
    const publicPath = resolve(directory, 'keys', 'policy-signing-public.pem');
    const privateExists = pathExists(privatePath);
    const publicExists = pathExists(publicPath);
    if (privateExists !== publicExists) throw new Error('blackbox policy signing key custody is incomplete');
    if (privateExists) {
      return publicKeySchema.parse(JSON.parse(safeRead(publicPath, MAX_KEY_BYTES))).publicKeyId;
    }
    const pair = generateKeyPairSync('ed25519');
    const id = publicKeyId(pair.publicKey);
    atomicJson(privatePath, {
      namespace: POLICY_NAMESPACE,
      privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    atomicJson(publicPath, {
      namespace: POLICY_NAMESPACE,
      publicKeyId: id,
      publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }),
    });
    return id;
  }

  /** Create a new operator policy and its dedicated policy-signing key. */
  create(input: PolicyInput): EngagementSpec {
    return this.exclusive(() => this.createExclusive(input));
  }

  private createExclusive(input: PolicyInput): EngagementSpec {
    assertCanonicalKeys(input);
    if (this.revoked) throw new Error('blackbox policy kill switch is terminal');
    const privateExists = pathExists(this.privateKeyPath);
    const publicExists = pathExists(this.publicKeyPath);
    if (pathExists(this.policyPath) || privateExists !== publicExists ||
        (!this.trustAnchor && (privateExists || publicExists)) ||
        (this.trustAnchor && !privateExists)) {
      throw new Error('blackbox policy or signing key already exists, is partial, or lacks advance anchored custody');
    }
    if (input.policyGeneration !== undefined &&
        (!Number.isSafeInteger(input.policyGeneration) || input.policyGeneration < 0)) {
      throw new Error('policy generation must be a non-negative safe integer');
    }
    const root = resolve(input.operatorRoot ?? this.operatorRoot);
    if (root !== this.operatorRoot) throw new Error('policy operatorRoot must match the host-pinned root');
    assertTrustedHeadPaths(root, input.trustedEvidenceHeadPath, input.trustedClaimHeadPath);

    // Apply schema defaults before digesting the exact persisted representation.
    const parsed = engagementSpecSchema.parse({
      ...input,
      version: input.version ?? BLACKBOX_VERSION,
      operatorRoot: root,
      policyGeneration: input.policyGeneration ?? 0,
      policyDigest: '0'.repeat(64),
    });
    const normalized = { ...parsed, policyDigest: '' };
    const digest = sha256(canonicalJson(normalized));
    const spec = engagementSpecSchema.parse({ ...normalized, policyDigest: digest });
    if (!privateExists) BlackboxPolicyStore.provisionKeyCustody(this.operatorRoot);
    const keys = this.loadKeyPair();
    const keyId = keys.keyId;
    const unsigned: Omit<PolicyEnvelope, 'signature'> = {
      version: BLACKBOX_VERSION,
      spec,
      publicKeyId: keyId,
    };
    const signature = cryptoSign(null, Buffer.from(policyPayload(unsigned)), keys.privateKey).toString('hex');

    const envelope = { ...unsigned, signature } satisfies PolicyEnvelope;
    atomicJson(this.policyPath, envelope);
    this.publishHead(envelope);
    return this.authenticateCurrentInternal(true, false).spec;
  }

  /** Read and authenticate the current policy, failing closed on any anomaly. */
  current(): EngagementSpec {
    return this.authenticateCurrent().spec;
  }

  /** Issue a signed, expiring capability bound to the current policy generation. */
  issueCapability(options: { engagementId: string; maxDepth: number; ttlMs?: number; now?: number }): RunCapability {
    return this.exclusive(() => {
    const authentication = this.authenticateCurrentInternal(true, false, false, undefined, true);
    const { spec, keys } = authentication;
    if (options.engagementId !== spec.engagementId) throw new Error('capability engagement does not match operator policy');
    const now = options.now ?? Date.now();
    if (!validTimestamp(now)) throw new Error('capability issuedAt must be a non-negative safe integer');
    if (!Number.isSafeInteger(options.maxDepth) || options.maxDepth < 0) throw new Error('capability maxDepth is invalid');
    const maximumTtl = spec.maxWallClockSec * 1000;
    const ttl = options.ttlMs ?? Math.min(maximumTtl, 3_600_000);
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > maximumTtl) {
      throw new Error('capability TTL must be positive and no greater than the policy wall-clock limit');
    }
    const expiresAt = now + ttl;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('capability expiry is invalid');
    const unsigned = {
      version: BLACKBOX_VERSION,
      runId: `run_${randomBytes(16).toString('hex')}`,
      engagementId: spec.engagementId,
      policyGeneration: spec.policyGeneration,
      policyDigest: spec.policyDigest,
      nonce: randomBytes(32).toString('hex'),
      issuedAt: now,
      expiresAt,
      maxDepth: Math.min(options.maxDepth, spec.maxDepth),
    } as const;
    const capability = runCapabilitySchema.parse({
      ...unsigned,
      publicKeyId: keys.keyId,
      signature: cryptoSign(null, Buffer.from(capabilityPayload(unsigned)), keys.privateKey).toString('hex'),
    });
    // The policy candidate and every capability field are authenticated before
    // any observed generation, digest, or key pin becomes trusted state.
    this.commitCurrent(authentication);
    return capability;
    });
  }

  /** Re-resolve policy and keys and authenticate a capability on every call. */
  authorize(capability: RunCapability, now = Date.now()): EngagementSpec {
    return this.exclusive(() => this.authorizeInternal(capability, now, true, true));
  }

  /**
   * Authenticate an exact policy/capability candidate without committing local
   * high-water state. Composition and recovery pre-reads use this pure path.
   */
  authorizeSnapshot(capability: RunCapability, now = Date.now(), latchRevoked = false): EngagementSpec {
    return this.exclusive(() => this.authorizeInternal(capability, now, false, latchRevoked));
  }

  private authorizeInternal(
    capability: RunCapability,
    now: number,
    commitTrust: boolean,
    latchRevoked: boolean,
  ): EngagementSpec {
    const parsed = runCapabilitySchema.parse(capability);
    if (!validTimestamp(now)) throw new Error('authorization time is invalid');
    const authentication = this.authenticateCurrentInternal(true, false, false, undefined, latchRevoked);
    const { spec, envelope, keys } = authentication;
    if (parsed.engagementId !== spec.engagementId || parsed.policyGeneration !== spec.policyGeneration ||
        parsed.policyDigest !== spec.policyDigest || parsed.publicKeyId !== envelope.publicKeyId) {
      throw new Error('blackbox capability is stale or bound to another policy generation');
    }
    if (now < parsed.issuedAt || now >= parsed.expiresAt) throw new Error('blackbox capability expired or is not yet valid');
    const { publicKeyId: _publicKeyId, signature, ...unsigned } = parsed;
    if (!cryptoVerify(null, Buffer.from(capabilityPayload(unsigned)), keys.publicKey, Buffer.from(signature, 'hex'))) {
      throw new Error('blackbox capability signature verification failed');
    }
    if (commitTrust) this.commitCurrent(authentication);
    return spec;
  }

  /**
   * Authenticated active-policy rotation. The caller must pin the generation and
   * digest it intends to replace; rotation never clears a terminal kill switch.
   */
  rotate(input: PolicyInput, expectedGeneration: number, expectedDigest: string): EngagementSpec {
    return this.exclusive(() => this.rotateExclusive(input, expectedGeneration, expectedDigest));
  }

  private rotateExclusive(input: PolicyInput, expectedGeneration: number, expectedDigest: string): EngagementSpec {
    assertCanonicalKeys(input);
    const { spec: current, keys } = this.authenticateCurrent();
    if (current.policyGeneration >= Number.MAX_SAFE_INTEGER) throw new Error('policy generation cannot be advanced safely');
    if (expectedGeneration !== current.policyGeneration || expectedDigest !== current.policyDigest) {
      throw new Error('policy rotation precondition is stale');
    }
    const root = resolve(input.operatorRoot ?? this.operatorRoot);
    if (root !== this.operatorRoot) throw new Error('policy rotation operator root is unsafe');
    assertTrustedHeadPaths(root, input.trustedEvidenceHeadPath, input.trustedClaimHeadPath);
    const parsed = engagementSpecSchema.parse({
      ...input,
      version: input.version ?? BLACKBOX_VERSION,
      operatorRoot: root,
      policyGeneration: current.policyGeneration + 1,
      policyDigest: '0'.repeat(64),
    });
    const normalized = { ...parsed, policyDigest: '' };
    const spec = engagementSpecSchema.parse({
      ...normalized,
      policyDigest: sha256(canonicalJson(normalized)),
    });
    const unsigned: Omit<PolicyEnvelope, 'signature'> = {
      version: BLACKBOX_VERSION,
      spec,
      publicKeyId: keys.keyId,
    };
    const envelope = {
      ...unsigned,
      signature: cryptoSign(null, Buffer.from(policyPayload(unsigned)), keys.privateKey).toString('hex'),
    } satisfies PolicyEnvelope;
    atomicJson(this.policyPath, envelope);
    this.publishHead(envelope);
    return this.authenticateCurrentInternal(true, false).spec;
  }

  /** Terminal signed kill switch. It increments generation and invalidates all earlier capabilities. */
  revoke(reason: string, now = Date.now()): EngagementSpec {
    return this.exclusive(() => this.revokeExclusive(reason, now));
  }

  private revokeExclusive(reason: string, now = Date.now()): EngagementSpec {
    if (typeof reason !== 'string' || reason.length === 0 || reason.length > 1000) {
      throw new Error('revocation reason must contain between 1 and 1000 characters');
    }
    if (!validTimestamp(now)) throw new Error('revocation timestamp is invalid');
    const { spec: current, keys } = this.authenticateCurrent();
    if (current.policyGeneration >= Number.MAX_SAFE_INTEGER) throw new Error('policy generation cannot be advanced safely');
    const normalized = {
      ...current,
      policyGeneration: current.policyGeneration + 1,
      policyDigest: '',
    };
    const spec = engagementSpecSchema.parse({
      ...normalized,
      policyDigest: sha256(canonicalJson(normalized)),
    });
    const unsigned: Omit<PolicyEnvelope, 'signature'> = {
      version: BLACKBOX_VERSION,
      spec,
      publicKeyId: keys.keyId,
      revokedAt: now,
      revocationReason: reason,
    };
    const envelope = {
      ...unsigned,
      signature: cryptoSign(null, Buffer.from(policyPayload(unsigned)), keys.privateKey).toString('hex'),
    } satisfies PolicyEnvelope;
    atomicJson(this.policyPath, envelope);
    this.publishHead(envelope);
    const persisted = this.authenticateCurrentInternal(true, true);
    if (canonicalJson(persisted.envelope) !== canonicalJson(envelope)) {
      throw new Error('persisted revocation failed post-write verification');
    }
    this.revoked = true;
    return persisted.spec;
  }

  /** Explicit exact-envelope republication after signed epoch recovery. */
  recoverWithTrustAnchor(anchor: ExternalTrustAnchor): EngagementSpec {
    return anchor.exclusive(() => {
      const snapshot = this.authenticateCurrentInternal(false, true, false);
      const input = this.anchorInput(snapshot.envelope);
      const current = this.authenticateCurrentInternal(false, true, false);
      if (canonicalJson(current.envelope) !== canonicalJson(snapshot.envelope)) {
        throw new Error('policy source changed during signed recovery');
      }
      publishRecoveredHead(anchor, input);
      const persisted = this.authenticateCurrentInternal(true, true, true, {
        anchor,
        expected: snapshot,
      });
      return persisted.spec;
    });
  }

  /** Explicit kill-switch spelling for host integration; identical terminal semantics. */
  killSwitch(reason: string, now = Date.now()): EngagementSpec {
    return this.revoke(reason, now);
  }

  /**
   * Idempotent administrative cleanup revocation. A retry may continue only
   * when the current, fully authenticated envelope is already revoked for this
   * exact reason. Active policies are revoked normally; every other revoked
   * policy, stale generation, bad signature/digest, and anchor mismatch fails.
   */
  killSwitchForCleanup(reason: string, now = Date.now()): EngagementSpec {
    return this.exclusive(() => {
      if (typeof reason !== 'string' || reason.length === 0 || reason.length > 1000) {
        throw new Error('revocation reason must contain between 1 and 1000 characters');
      }
      if (!validTimestamp(now)) throw new Error('revocation timestamp is invalid');
      const current = this.authenticateCurrentInternal(true, true);
      if (current.envelope.revokedAt !== undefined) {
        if (current.envelope.revocationReason !== reason) {
          throw new Error('blackbox policy is already revoked for a different reason');
        }
        return current.spec;
      }
      return this.revokeExclusive(reason, now);
    });
  }

  private authenticateCurrent(): { spec: EngagementSpec; envelope: PolicyEnvelope; keys: KeyPair } {
    return this.exclusive(() => this.authenticateCurrentInternal(true, false));
  }

  private authenticateCurrentInternal(
    authenticateAnchor: boolean,
    allowRevoked: boolean,
    commitTrust = true,
    recovery?: {
      anchor: ExternalTrustAnchor;
      expected: AuthenticatedPolicySnapshot;
    },
    commitOnRevoked = false,
  ): AuthenticatedPolicySnapshot {
    if (this.revoked && !allowRevoked) throw new Error('blackbox policy is revoked by the terminal kill switch');
    const envelope = this.readEnvelope();
    const keys = this.loadKeyPair(envelope.publicKeyId);
    const { signature, ...unsigned } = envelope;
    let valid = false;
    try {
      valid = cryptoVerify(null, Buffer.from(policyPayload(unsigned)), keys.publicKey, Buffer.from(signature, 'hex'));
    } catch {
      valid = false;
    }
    if (!valid) throw new Error('blackbox policy signature verification failed');

    const digestInput = { ...envelope.spec, policyDigest: '' };
    if (sha256(canonicalJson(digestInput)) !== envelope.spec.policyDigest) throw new Error('blackbox policy digest mismatch');
    if (!Number.isSafeInteger(envelope.spec.policyGeneration) || envelope.spec.policyGeneration < 0) {
      throw new Error('blackbox policy generation is not a safe integer');
    }
    if (envelope.spec.operatorRoot !== this.operatorRoot) throw new Error('blackbox policy operator root mismatch');
    assertTrustedHeadPaths(this.operatorRoot, envelope.spec.trustedEvidenceHeadPath, envelope.spec.trustedClaimHeadPath);
    if (this.observedGeneration !== undefined) {
      if (envelope.spec.policyGeneration < this.observedGeneration) throw new Error('stale blackbox policy generation');
      if (envelope.spec.policyGeneration === this.observedGeneration && envelope.spec.policyDigest !== this.observedDigest) {
        throw new Error('blackbox policy was replaced at the same generation');
      }
    }
    const anchor = recovery?.anchor ?? this.trustAnchor;
    if (authenticateAnchor && anchor) {
      const anchored = anchor.verifyStreamHead(this.anchorInput(envelope));
      if (canonicalJson(anchored.head) !== canonicalJson(envelope)) {
        throw new Error('authenticated policy envelope differs from the candidate');
      }
    }
    const candidate = { spec: envelope.spec, envelope, keys };
    if (recovery && canonicalJson(candidate.envelope) !== canonicalJson(recovery.expected.envelope)) {
      throw new Error('policy source differs from the signed recovery snapshot');
    }
    // A fully authenticated revocation is the intentional commit-and-throw
    // exception. Every other rejection remains free of trusted-state writes.
    if (commitTrust || (commitOnRevoked && envelope.revokedAt !== undefined)) {
      this.commitCurrent(candidate, recovery);
    }
    if (envelope.revokedAt !== undefined && !allowRevoked) {
      throw new Error(`blackbox policy revoked: ${envelope.revocationReason ?? 'operator revocation'}`);
    }
    return candidate;
  }

  private commitCurrent(
    candidate: AuthenticatedPolicySnapshot,
    recovery?: { anchor: ExternalTrustAnchor; expected: AuthenticatedPolicySnapshot },
  ): void {
    this.observedGeneration = candidate.envelope.spec.policyGeneration;
    this.observedDigest = candidate.envelope.spec.policyDigest;
    this.pinnedKeyId ??= candidate.envelope.publicKeyId;
    if (candidate.envelope.revokedAt !== undefined) this.revoked = true;
    if (recovery) this.trustAnchor = recovery.anchor;
  }

  private exclusive<T>(operation: () => T): T {
    return this.trustAnchor ? this.trustAnchor.exclusive(operation) : operation();
  }

  private anchorInput(envelope: PolicyEnvelope): AnchorStreamHeadInput {
    const exactHeadDigest = digestExactHead('policy', envelope);
    return {
      kind: 'policy',
      runId: GLOBAL_POLICY_ANCHOR_RUN_ID,
      engagementId: envelope.spec.engagementId,
      policyGeneration: envelope.spec.policyGeneration,
      policyDigest: envelope.spec.policyDigest,
      headHash: exactHeadDigest,
      headSequence: envelope.spec.policyGeneration,
      head: envelope,
    };
  }

  private publishHead(envelope: PolicyEnvelope): void {
    const anchor = this.trustAnchor;
    if (!anchor) return;
    const input = this.anchorInput(envelope);
    if (this.tipPin) anchor.publishStreamHeadDurably(input, this.tipPin);
    else anchor.publishStreamHead(input);
  }

  private readEnvelope(): PolicyEnvelope {
    if (!pathExists(this.policyPath)) throw new Error('blackbox operator policy is missing; hardened mode is unavailable');
    try {
      const raw = JSON.parse(safeRead(this.policyPath, MAX_POLICY_BYTES)) as unknown;
      assertCanonicalKeys(raw);
      const envelope = policyEnvelopeSchema.parse(raw);
      // Parsing must not silently repair a tampered file by re-adding defaults.
      if (canonicalJson(raw) !== canonicalJson(envelope)) throw new Error('non-canonical policy envelope');
      return envelope;
    } catch (error) {
      throw new Error(`blackbox policy is unreadable, malformed, or unsafe: ${(error as Error).message}`);
    }
  }

  /** Re-read both key files and prove that they are the same Ed25519 pair. */
  private loadKeyPair(expectedId?: string): KeyPair {
    if (!pathExists(this.privateKeyPath) || !pathExists(this.publicKeyPath)) {
      throw new Error('blackbox policy signing key is missing');
    }
    const privateStored = privateKeySchema.parse(JSON.parse(safeRead(this.privateKeyPath, MAX_KEY_BYTES)));
    const publicStored = publicKeySchema.parse(JSON.parse(safeRead(this.publicKeyPath, MAX_KEY_BYTES)));
    if (expectedId !== undefined && publicStored.publicKeyId !== expectedId) {
      throw new Error('blackbox policy public key identity mismatch');
    }
    const privateKey = createPrivateKey(privateStored.privateKey);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('blackbox policy private key must be Ed25519');
    const derivedPublic = createPublicKey(privateKey);
    const storedPublic = createPublicKey(publicStored.publicKey);
    if (storedPublic.asymmetricKeyType !== 'ed25519' || !publicDer(derivedPublic).equals(publicDer(storedPublic))) {
      throw new Error('blackbox policy private/public key pair mismatch');
    }
    const keyId = publicKeyId(derivedPublic);
    if ((expectedId !== undefined && keyId !== expectedId) || publicStored.publicKeyId !== keyId) {
      throw new Error('blackbox policy public key digest mismatch');
    }
    if (this.pinnedKeyId !== undefined && this.pinnedKeyId !== keyId) {
      throw new Error('blackbox policy signing key identity changed without an authenticated rotation');
    }
    return { privateKey, publicKey: derivedPublic, keyId };
  }
}

/**
 * Host-only custody for black-box credentials, sealed evidence, and exact-byte signatures.
 *
 * This module is a composition-root dependency, not a worker/model tool. Filesystem modes do not
 * isolate a same-UID worker process: the caller MUST also provide a real host/worker process or
 * sandbox boundary and inject only the broker-scoped resolver into the HTTP broker.
 *
 * Run credentials are ephemeral. Opening/restarting a store creates a fresh run epoch and never
 * imports old handle mappings; cleanup/rollback revoke the current epoch. Evidence encryption and
 * evidence/policy signing keys are durable so restart does not destroy operator evidence or its
 * trust root. destroy() is the explicit, irreversible durable-key revocation/recovery operation.
 * There is deliberately no environment, job, policy, or plaintext credential fallback.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as edSign,
  verify as edVerify,
  timingSafeEqual,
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
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const FORMAT = 'blackbox-secret-custody-v1';
const MAX_FILE_BYTES = 1024 * 1024;
const B64URL = /^[A-Za-z0-9_-]+$/;
const HEX256 = /^[0-9a-f]{64}$/;

export class CustodyError extends Error {
  constructor(public readonly code: string) {
    super(`blackbox custody denied: ${code}`);
    this.name = 'CustodyError';
  }
}

function deny(code: string): never {
  throw new CustodyError(code);
}

export interface SecretStoreOptions {
  /** Absolute host/operator-owned root. It must not overlap any worker-writable root. */
  operatorRoot: string;
  workerRoots: readonly string[];
}

export interface SecretBinding {
  runId: string;
  policyGeneration: number;
  policyDigest: string;
  role: string;
  identity: string;
  /** Canonical URL origin, for example https://example.test (no path/query/userinfo). */
  origin: string;
  method: string;
  /** SHA-256 of the exact replayable request body; hash the empty body when there is none. */
  bodySha256: string;
  /**
   * Optional request-template identity for template-qualified credentials.
   * Absent preserves the legacy binding bytes and signature format exactly.
   */
  templateId?: string;
}

export interface SignatureContext extends SecretBinding {
  recordType: string;
  sequence: number;
  /** SHA-256 of the previous signed head, or 64 zeroes for the genesis record. */
  previousSha256: string;
}

export interface ExactByteSignature {
  version: 1;
  algorithm: 'Ed25519';
  keyId: string;
  domain: 'blackbox-evidence-signature-v1' | 'blackbox-policy-signature-v1';
  signature: string;
}

type NormalizedBinding = SecretBinding;

interface DurableKey {
  namespace: KeyNamespace;
  keyId: string;
  secret?: Buffer;
  privateKey?: KeyObject;
  publicKey: KeyObject;
  publicDer: Buffer;
}

type KeyNamespace =
  | 'credential-encryption'
  | 'evidence-encryption'
  | 'evidence-signing'
  | 'policy-signing';

type DurableNamespace = Exclude<KeyNamespace, 'credential-encryption'>;

interface CredentialHandleEntry {
  binding: NormalizedBinding;
  recordPath: string;
  handleDigest: string;
}

function own(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) deny('malformed_storage');
  const object = value as Record<string, unknown>;
  const actual = Object.keys(object);
  if (actual.length !== keys.length || keys.some((key) => !own(object, key)) || actual.some((key) => !keys.includes(key))) {
    deny('malformed_storage');
  }
  return object;
}

function parseStoredJson(bytes: Buffer): Record<string, unknown> {
  let text: string;
  try {
    text = bytes.toString('utf8');
    const parsed: unknown = JSON.parse(text);
    // Our writer emits exactly this canonical form. This also rejects duplicate keys, alternate
    // number encodings, trailing data, and hand-edited whitespace instead of silently accepting them.
    if (text !== `${JSON.stringify(parsed)}\n`) deny('malformed_storage');
    return strictObject(parsed, Object.keys(parsed as object));
  } catch (error) {
    if (error instanceof CustodyError) throw error;
    deny('malformed_storage');
  }
}

function decodeB64Url(value: unknown, bytes?: number): Buffer {
  if (typeof value !== 'string' || !B64URL.test(value)) deny('malformed_storage');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value || (bytes !== undefined && decoded.length !== bytes)) {
    deny('malformed_storage');
  }
  return decoded;
}

function encodeB64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

function digest(...parts: Uint8Array[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
}

function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) deny('invalid_binding');
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== value || url.username || url.password) {
      deny('invalid_binding');
    }
    return url.origin;
  } catch (error) {
    if (error instanceof CustodyError) throw error;
    deny('invalid_binding');
  }
}

export function normalizeSecretBinding(binding: SecretBinding): NormalizedBinding {
  if (!binding || typeof binding !== 'object') deny('invalid_binding');
  const input = { ...binding } as Record<string, unknown>;
  // Optional TypeScript fields may be present with value undefined. Treat that
  // exactly like an absent legacy field; null and other values remain invalid.
  if (input.templateId === undefined) delete input.templateId;
  const templateQualified = own(input, 'templateId');
  const normalized = strictObject(input, [
    'runId', 'policyGeneration', 'policyDigest', 'role', 'identity', 'origin', 'method', 'bodySha256',
    ...(templateQualified ? ['templateId'] : []),
  ]);
  if (!validId(normalized.runId) || !validId(normalized.role) || !validId(normalized.identity)) deny('invalid_binding');
  if (!Number.isSafeInteger(normalized.policyGeneration) || (normalized.policyGeneration as number) < 1) deny('invalid_binding');
  if (typeof normalized.policyDigest !== 'string' || !HEX256.test(normalized.policyDigest)) deny('invalid_binding');
  if (typeof normalized.method !== 'string' || !/^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]{0,31}$/.test(normalized.method)) {
    deny('invalid_binding');
  }
  if (typeof normalized.bodySha256 !== 'string' || !HEX256.test(normalized.bodySha256)) deny('invalid_binding');
  const templateId = normalized.templateId;
  if (templateQualified && !validId(templateId)) deny('invalid_binding');
  return {
    runId: normalized.runId,
    policyGeneration: normalized.policyGeneration as number,
    policyDigest: normalized.policyDigest,
    role: normalized.role,
    identity: normalized.identity,
    origin: normalizeOrigin(normalized.origin),
    method: normalized.method,
    bodySha256: normalized.bodySha256,
    ...(templateQualified ? { templateId: templateId as string } : {}),
  };
}

function lengthPrefixed(value: Uint8Array): Buffer {
  const data = Buffer.from(value);
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(data.length, 0);
  return Buffer.concat([length, data]);
}

function bindingBytes(domain: string, binding: SecretBinding): Buffer {
  const b = normalizeSecretBinding(binding);
  const fields = [b.runId, String(b.policyGeneration), b.policyDigest, b.role, b.identity, b.origin, b.method, b.bodySha256];
  // Appending only for template-qualified records keeps every legacy AAD and
  // signature byte-for-byte identical while preventing cross-template replay.
  if (b.templateId !== undefined) fields.push(b.templateId);
  return Buffer.concat([
    lengthPrefixed(Buffer.from(domain)),
    ...fields.map((value) => lengthPrefixed(Buffer.from(value, 'utf8'))),
  ]);
}

function signatureBytes(domain: string, bytes: Uint8Array, context: SignatureContext): Buffer {
  const input = { ...context } as Record<string, unknown>;
  if (input.templateId === undefined) delete input.templateId;
  const templateQualified = own(input, 'templateId');
  const c = strictObject(input, [
    'runId', 'policyGeneration', 'policyDigest', 'role', 'identity', 'origin', 'method', 'bodySha256',
    ...(templateQualified ? ['templateId'] : []),
    'recordType', 'sequence', 'previousSha256',
  ]);
  if (!validId(c.recordType) || !Number.isSafeInteger(c.sequence) || (c.sequence as number) < 0 ||
      typeof c.previousSha256 !== 'string' || !HEX256.test(c.previousSha256)) deny('invalid_binding');
  return Buffer.concat([
    bindingBytes(domain, {
      runId: context.runId,
      policyGeneration: context.policyGeneration,
      policyDigest: context.policyDigest,
      role: context.role,
      identity: context.identity,
      origin: context.origin,
      method: context.method,
      bodySha256: context.bodySha256,
      ...(templateQualified ? { templateId: context.templateId! } : {}),
    }),
    lengthPrefixed(Buffer.from(c.recordType)),
    lengthPrefixed(Buffer.from(String(c.sequence))),
    lengthPrefixed(Buffer.from(c.previousSha256)),
    lengthPrefixed(bytes),
  ]);
}

export function pathContains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Resolve the nearest existing ancestor and reject symlink aliases, including for a new leaf. */
export function canonicalFuturePath(path: string): string {
  const absolute = resolve(path);
  let ancestor = absolute;
  const suffix: string[] = [];
  while (!lstatOrNull(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) deny('invalid_operator_root');
    suffix.unshift(basename(ancestor));
    ancestor = parent;
  }
  if (lstatOrNull(ancestor)?.isSymbolicLink()) deny('symlinked_root');
  return resolve(realpathSync(ancestor), ...suffix);
}

export function assertUnaliasedPath(path: string): void {
  if (canonicalFuturePath(path) !== resolve(path)) deny('symlinked_root');
}

export function validateLocations(options: SecretStoreOptions): { root: string; workers: string[] } {
  if (process.platform === 'win32') deny('unsupported_platform');
  if (!options || !isAbsolute(options.operatorRoot) || !Array.isArray(options.workerRoots)) deny('invalid_operator_root');
  const root = resolve(options.operatorRoot);
  assertUnaliasedPath(root);
  const canonicalRoot = canonicalFuturePath(root);
  const workers = options.workerRoots.map((worker) => {
    if (!isAbsolute(worker)) deny('invalid_worker_root');
    const absolute = resolve(worker);
    assertUnaliasedPath(absolute);
    const canonical = canonicalFuturePath(absolute);
    if (pathContains(canonicalRoot, canonical) || pathContains(canonical, canonicalRoot)) deny('overlapping_roots');
    return absolute;
  });
  return { root, workers };
}

export function assertDirectory(path: string): void {
  assertUnaliasedPath(path);
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700) deny('unsafe_directory');
  } catch (error) {
    if (error instanceof CustodyError) throw error;
    deny('unsafe_directory');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  assertUnaliasedPath(path);
}

function assertRegularFileStat(stat: ReturnType<typeof fstatSync>, size?: number): void {
  if (!stat.isFile() || stat.uid !== process.getuid!() || stat.nlink !== 1 || (Number(stat.mode) & 0o777) !== 0o600 ||
      Number(stat.size) > MAX_FILE_BYTES || (size !== undefined && Number(stat.size) !== size)) deny('unsafe_file');
}

function readPrivateFile(path: string, parent: string): Buffer {
  assertDirectory(parent);
  assertUnaliasedPath(path);
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const before = fstatSync(fd);
    assertRegularFileStat(before);
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    assertRegularFileStat(after, before.size);
    const pathAfter = lstatSync(path);
    if (pathAfter.dev !== after.dev || pathAfter.ino !== after.ino) deny('file_changed');
    assertUnaliasedPath(path);
    return bytes;
  } catch (error) {
    if (error instanceof CustodyError) throw error;
    return deny('unknown_or_unreadable_record');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readStoredJson(path: string, parent: string): Record<string, unknown> {
  return parseStoredJson(readPrivateFile(path, parent));
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Unique wx temp, full write + file fsync, atomic rename, then parent-directory fsync. */
function atomicPrivateWrite(path: string, parent: string, value: unknown): void {
  assertDirectory(parent);
  assertUnaliasedPath(path);
  const existing = lstatOrNull(path);
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink() || existing.uid !== process.getuid!() || (existing.mode & 0o777) !== 0o600) {
      deny('unsafe_file');
    }
  }
  const temporary = join(parent, `.${basename(path)}.${encodeB64Url(randomBytes(12))}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
    fsyncSync(fd);
    assertRegularFileStat(fstatSync(fd));
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    fsyncDirectory(parent);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
    if (error instanceof CustodyError) throw error;
    deny('persistence_failed');
  }
}

function makeDirectories(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const path of [root, join(root, 'runs'), join(root, 'durable'), join(root, 'durable', 'evidence')]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    assertDirectory(path);
  }
}

function publicKeyId(namespace: string, publicDer: Uint8Array): string {
  return digest(Buffer.from(`blackbox-key-id-v1\0${namespace}\0`), publicDer);
}

function createDurableKey(namespace: DurableNamespace, root: string): DurableKey {
  let secret: Buffer | undefined;
  let privateKey: KeyObject | undefined;
  let publicKey: KeyObject;
  let publicDer: Buffer;
  if (namespace === 'evidence-encryption') {
    secret = randomBytes(32);
    publicDer = createHash('sha256').update(secret).digest();
    // AES has no asymmetric public key. A domain-separated hash is used only as a key identifier;
    // publicKey is never used for AES operations.
    publicKey = null as unknown as KeyObject;
  } else {
    const pair = generateKeyPairSync('ed25519');
    privateKey = pair.privateKey;
    publicKey = pair.publicKey;
    publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  }
  const keyId = namespace === 'evidence-encryption'
    ? digest(Buffer.from(`blackbox-key-id-v1\0${namespace}\0`), secret!)
    : publicKeyId(namespace, publicDer);
  const key = namespace === 'evidence-encryption'
    ? encodeB64Url(secret!)
    : encodeB64Url(privateKey!.export({ format: 'der', type: 'pkcs8' }) as Buffer);
  atomicPrivateWrite(join(root, 'durable', `${namespace}.json`), join(root, 'durable'), {
    version: 1,
    namespace,
    keyId,
    key,
  });
  return { namespace, keyId, secret, privateKey, publicKey, publicDer };
}

function readDurableKey(namespace: DurableNamespace, root: string): DurableKey {
  const parent = join(root, 'durable');
  const file = readStoredJson(join(parent, `${namespace}.json`), parent);
  strictObject(file, ['version', 'namespace', 'keyId', 'key']);
  if (file.version !== 1 || file.namespace !== namespace || typeof file.keyId !== 'string' || !HEX256.test(file.keyId)) {
    deny('malformed_storage');
  }
  if (namespace === 'evidence-encryption') {
    const secret = decodeB64Url(file.key, 32);
    const keyId = digest(Buffer.from(`blackbox-key-id-v1\0${namespace}\0`), secret);
    if (keyId !== file.keyId) deny('key_id_mismatch');
    return { namespace, keyId, secret, publicKey: null as unknown as KeyObject, publicDer: createHash('sha256').update(secret).digest() };
  }
  try {
    const privateKey = createPrivateKey({ key: decodeB64Url(file.key), format: 'der', type: 'pkcs8' });
    if (privateKey.asymmetricKeyType !== 'ed25519') deny('wrong_key_type');
    const publicKey = createPublicKey(privateKey);
    const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    const keyId = publicKeyId(namespace, publicDer);
    if (keyId !== file.keyId) deny('key_id_mismatch');
    return { namespace, keyId, privateKey, publicKey, publicDer };
  } catch (error) {
    if (error instanceof CustodyError) throw error;
    deny('malformed_storage');
  }
}

function readManifest(root: string): { activeRun: string | null } {
  const file = readStoredJson(join(root, 'custody.json'), root);
  strictObject(file, ['version', 'format', 'activeRun']);
  if (file.version !== 1 || file.format !== FORMAT ||
      !(file.activeRun === null || (typeof file.activeRun === 'string' && B64URL.test(file.activeRun)))) deny('malformed_storage');
  return { activeRun: file.activeRun };
}

function writeManifest(root: string, activeRun: string | null): void {
  atomicPrivateWrite(join(root, 'custody.json'), root, { version: 1, format: FORMAT, activeRun });
}

function newRun(root: string): { runId: string; key: Buffer; keyId: string; directory: string } {
  const runId = encodeB64Url(randomBytes(18));
  const directory = join(root, 'runs', runId);
  mkdirSync(directory, { mode: 0o700 });
  assertDirectory(directory);
  const key = randomBytes(32);
  const keyId = digest(Buffer.from('blackbox-key-id-v1\0credential-encryption\0'), key);
  atomicPrivateWrite(join(directory, 'credential-encryption.json'), directory, {
    version: 1,
    namespace: 'credential-encryption',
    keyId,
    key: encodeB64Url(key),
  });
  return { runId, key, keyId, directory };
}

function readRunKey(root: string, runId: string, expectedKeyId: string): Buffer {
  const directory = join(root, 'runs', runId);
  const file = readStoredJson(join(directory, 'credential-encryption.json'), directory);
  strictObject(file, ['version', 'namespace', 'keyId', 'key']);
  if (file.version !== 1 || file.namespace !== 'credential-encryption' || file.keyId !== expectedKeyId) deny('key_id_mismatch');
  const key = decodeB64Url(file.key, 32);
  if (digest(Buffer.from('blackbox-key-id-v1\0credential-encryption\0'), key) !== expectedKeyId) deny('key_id_mismatch');
  return key;
}

function sealAes(key: Buffer, domain: string, aad: Buffer, plaintext: Uint8Array) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce: encodeB64Url(nonce), ciphertext: encodeB64Url(ciphertext), tag: encodeB64Url(cipher.getAuthTag()) };
}

function openAes(key: Buffer, domain: string, aad: Buffer, record: Record<string, unknown>): Buffer {
  strictObject(record, ['version', 'namespace', 'handleSha256', 'binding', 'nonce', 'ciphertext', 'tag']);
  if (record.version !== 1 || record.namespace !== domain) deny('wrong_namespace');
  try {
    const nonce = decodeB64Url(record.nonce, 12);
    const ciphertext = decodeB64Url(record.ciphertext);
    const tag = decodeB64Url(record.tag, 16);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad, { plaintextLength: ciphertext.length });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    if (error instanceof CustodyError) throw error;
    deny('authentication_failed');
  }
}

function credentialAad(runId: string, handleDigest: string, binding: SecretBinding): Buffer {
  return Buffer.concat([
    lengthPrefixed(Buffer.from('blackbox-credential-record-v1')),
    lengthPrefixed(Buffer.from(runId)),
    lengthPrefixed(Buffer.from(handleDigest)),
    bindingBytes('blackbox-credential-binding-v1', binding),
  ]);
}

function evidenceAad(handleDigest: string, binding: SecretBinding): Buffer {
  return Buffer.concat([
    lengthPrefixed(Buffer.from('blackbox-evidence-record-v1')),
    lengthPrefixed(Buffer.from(handleDigest)),
    bindingBytes('blackbox-evidence-binding-v1', binding),
  ]);
}

function normalizeSignature(value: unknown, domain: ExactByteSignature['domain']): ExactByteSignature {
  const signature = strictObject(value, ['version', 'algorithm', 'keyId', 'domain', 'signature']);
  if (signature.version !== 1 || signature.algorithm !== 'Ed25519' || signature.domain !== domain ||
      typeof signature.keyId !== 'string' || !HEX256.test(signature.keyId)) deny('malformed_signature');
  decodeB64Url(signature.signature, 64);
  return signature as unknown as ExactByteSignature;
}

export class BlackboxSecretStore {
  private readonly handles = new Map<string, CredentialHandleEntry>();
  private readonly durable = new Map<DurableNamespace, DurableKey>();
  private runActive = true;
  private durableActive = true;
  private policyRevoked = false;
  private cleanupCompleted = false;

  private constructor(
    private readonly root: string,
    private readonly workerRoots: readonly string[],
    private readonly runId: string,
    private readonly runDirectory: string,
    private credentialKey: Buffer,
    private readonly credentialKeyId: string,
  ) {
    for (const namespace of ['evidence-encryption', 'evidence-signing', 'policy-signing'] as const) {
      this.durable.set(namespace, readDurableKey(namespace, root));
    }
    const revoked = lstatOrNull(join(root, 'policy-revoked.json'));
    if (revoked) {
      const state = readStoredJson(join(root, 'policy-revoked.json'), root);
      strictObject(state, ['version', 'revoked']);
      if (state.version !== 1 || state.revoked !== true) deny('malformed_storage');
      this.policyRevoked = true;
    }
  }

  static provision(options: SecretStoreOptions): BlackboxSecretStore {
    const { root } = validateLocations(options);
    if (lstatOrNull(root)) {
      assertDirectory(root);
      if (readdirSync(root).length !== 0) deny('already_provisioned');
    }
    makeDirectories(root);
    for (const namespace of ['evidence-encryption', 'evidence-signing', 'policy-signing'] as const) {
      createDurableKey(namespace, root);
    }
    writeManifest(root, null);
    return BlackboxSecretStore.open(options);
  }

  /** Open durable custody with a NEW run epoch. No persisted handle mapping is trusted or imported. */
  static open(options: SecretStoreOptions): BlackboxSecretStore {
    const { root, workers } = validateLocations(options);
    assertDirectory(root);
    readManifest(root);
    for (const path of [join(root, 'runs'), join(root, 'durable'), join(root, 'durable', 'evidence')]) assertDirectory(path);
    const run = newRun(root);
    writeManifest(root, run.runId);
    return new BlackboxSecretStore(root, workers, run.runId, run.directory, run.key, run.keyId);
  }

  private assertLocationUnchanged(): void {
    validateLocations({ operatorRoot: this.root, workerRoots: this.workerRoots });
    assertDirectory(this.root);
  }

  private assertCurrentRun(): void {
    this.assertLocationUnchanged();
    if (!this.runActive || !this.durableActive || readManifest(this.root).activeRun !== this.runId) deny('revoked_run');
  }

  private currentDurable(namespace: DurableNamespace): DurableKey {
    this.assertLocationUnchanged();
    if (!this.durableActive) deny('revoked_durable_custody');
    if (namespace === 'policy-signing' && this.policyRevoked) deny('revoked_policy_key');
    const current = readDurableKey(namespace, this.root);
    const cached = this.durable.get(namespace)!;
    if (current.keyId !== cached.keyId || !safeEqual(current.publicDer, cached.publicDer)) deny('key_changed');
    if (current.secret && cached.secret && !safeEqual(current.secret, cached.secret)) deny('key_changed');
    return cached;
  }

  /** Provision raw material. The returned handle contains no binding or credential material. */
  sealCredential(plaintext: string | Uint8Array, binding: SecretBinding): string {
    this.assertCurrentRun();
    const normalized = normalizeSecretBinding(binding);
    const raw = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
    if (raw.length === 0 || raw.length > 64 * 1024) deny('invalid_credential');
    const handle = encodeB64Url(randomBytes(32));
    const handleDigest = digest(Buffer.from(handle));
    const recordPath = join(this.runDirectory, `${handleDigest}.json`);
    const aad = credentialAad(this.runId, handleDigest, normalized);
    const currentKey = readRunKey(this.root, this.runId, this.credentialKeyId);
    if (!safeEqual(currentKey, this.credentialKey)) deny('key_changed');
    const sealed = sealAes(this.credentialKey, 'credential', aad, raw);
    atomicPrivateWrite(recordPath, this.runDirectory, {
      version: 1,
      namespace: 'credential',
      handleSha256: handleDigest,
      binding: normalized,
      ...sealed,
    });
    raw.fill(0);
    this.handles.set(handle, { binding: normalized, recordPath, handleDigest });
    return handle;
  }

  /** Host-only validation for projection/handoff gates; returns no raw credential material. */
  assertCredentialHandle(handle: string, binding: SecretBinding): void {
    this.assertCurrentRun();
    const entry = this.handles.get(handle);
    if (!entry) deny('unknown_handle');
    const expected = normalizeSecretBinding(binding);
    if (JSON.stringify(entry.binding) !== JSON.stringify(expected)) deny('binding_mismatch');
    const record = readStoredJson(entry.recordPath, this.runDirectory);
    if (record.handleSha256 !== entry.handleDigest) deny('handle_mismatch');
  }

  /** Broker-scoped raw resolution. Call only after host authorization, immediately before send. */
  createBrokerResolver(): { resolveForAuthorizedSend(handle: string, binding: SecretBinding): Buffer } {
    return {
      resolveForAuthorizedSend: (handle: string, binding: SecretBinding): Buffer => {
        this.assertCredentialHandle(handle, binding);
        const entry = this.handles.get(handle)!;
        const normalized = normalizeSecretBinding(binding);
        const record = readStoredJson(entry.recordPath, this.runDirectory);
        strictObject(record.binding, Object.keys(entry.binding));
        if (JSON.stringify(record.binding) !== JSON.stringify(entry.binding)) deny('binding_mismatch');
        if (record.handleSha256 !== entry.handleDigest) deny('handle_mismatch');
        const key = readRunKey(this.root, this.runId, this.credentialKeyId);
        if (!safeEqual(key, this.credentialKey)) deny('key_changed');
        const aad = credentialAad(this.runId, entry.handleDigest, normalized);
        return openAes(key, 'credential', aad, record);
      },
    };
  }

  sealEvidence(plaintext: Uint8Array, binding: SecretBinding): string {
    const key = this.currentDurable('evidence-encryption');
    const normalized = normalizeSecretBinding(binding);
    if (plaintext.length === 0 || plaintext.length > 512 * 1024) deny('invalid_evidence');
    const locator = encodeB64Url(randomBytes(32));
    const handleDigest = digest(Buffer.from(locator));
    const parent = join(this.root, 'durable', 'evidence');
    const sealed = sealAes(key.secret!, 'evidence', evidenceAad(handleDigest, normalized), plaintext);
    atomicPrivateWrite(join(parent, `${handleDigest}.json`), parent, {
      version: 1,
      namespace: 'evidence',
      handleSha256: handleDigest,
      binding: normalized,
      ...sealed,
    });
    return locator;
  }

  /** Host/operator recovery only. Durable evidence locators intentionally survive process restart. */
  openEvidence(locator: string, binding: SecretBinding): Buffer {
    const key = this.currentDurable('evidence-encryption');
    if (typeof locator !== 'string' || !B64URL.test(locator)) deny('unknown_handle');
    const handleDigest = digest(Buffer.from(locator));
    const parent = join(this.root, 'durable', 'evidence');
    let record: Record<string, unknown>;
    try {
      record = readStoredJson(join(parent, `${handleDigest}.json`), parent);
    } catch {
      deny('unknown_handle');
    }
    const normalized = normalizeSecretBinding(binding);
    strictObject(record.binding, Object.keys(normalized));
    if (record.handleSha256 !== handleDigest || JSON.stringify(record.binding) !== JSON.stringify(normalized)) deny('binding_mismatch');
    return openAes(key.secret!, 'evidence', evidenceAad(handleDigest, normalized), record);
  }

  private sign(domain: ExactByteSignature['domain'], namespace: 'evidence-signing' | 'policy-signing', bytes: Uint8Array, context: SignatureContext): ExactByteSignature {
    const key = this.currentDurable(namespace);
    const message = signatureBytes(domain, bytes, context);
    const signature = edSign(null, message, key.privateKey!);
    return { version: 1, algorithm: 'Ed25519', keyId: key.keyId, domain, signature: encodeB64Url(signature) };
  }

  private verify(domain: ExactByteSignature['domain'], namespace: 'evidence-signing' | 'policy-signing', bytes: Uint8Array, context: SignatureContext, value: unknown): true {
    const key = this.currentDurable(namespace);
    const signature = normalizeSignature(value, domain);
    if (signature.keyId !== key.keyId) deny('unknown_verification_key');
    const message = signatureBytes(domain, bytes, context);
    let valid = false;
    try {
      valid = edVerify(null, message, key.publicKey, decodeB64Url(signature.signature, 64));
    } catch {
      deny('malformed_signature');
    }
    if (!valid) deny('signature_invalid');
    return true;
  }

  signEvidence(bytes: Uint8Array, context: SignatureContext): ExactByteSignature {
    return this.sign('blackbox-evidence-signature-v1', 'evidence-signing', bytes, context);
  }

  verifyEvidenceSignature(bytes: Uint8Array, context: SignatureContext, signature: unknown): true {
    return this.verify('blackbox-evidence-signature-v1', 'evidence-signing', bytes, context, signature);
  }

  signPolicy(bytes: Uint8Array, context: SignatureContext): ExactByteSignature {
    if (this.policyRevoked) deny('revoked_policy_key');
    return this.sign('blackbox-policy-signature-v1', 'policy-signing', bytes, context);
  }

  verifyPolicySignature(bytes: Uint8Array, context: SignatureContext, signature: unknown): true {
    return this.verify('blackbox-policy-signature-v1', 'policy-signing', bytes, context, signature);
  }

  /** Public verification anchors for an independent operator-trusted head/recovery store. */
  evidenceVerificationKey(): { keyId: string; spkiDer: Buffer } {
    const key = this.currentDurable('evidence-signing');
    return { keyId: key.keyId, spkiDer: Buffer.from(key.publicDer) };
  }

  policyVerificationKey(): { keyId: string; spkiDer: Buffer } {
    const key = this.currentDurable('policy-signing');
    return { keyId: key.keyId, spkiDer: Buffer.from(key.publicDer) };
  }

  /** Revoke only this instance's run. A stale instance cannot remove a newer active run. */
  cleanup(): void {
    if (this.cleanupCompleted) return;
    // Revoke in memory immediately, but do not mark durable cleanup complete
    // until every storage step succeeds. A failed attempt remains retryable.
    this.runActive = false;
    this.handles.clear();
    this.credentialKey.fill(0);
    this.assertLocationUnchanged();
    const manifest = readManifest(this.root);
    if (manifest.activeRun === this.runId) writeManifest(this.root, null);
    rmSync(this.runDirectory, { recursive: true, force: true });
    fsyncDirectory(join(this.root, 'runs'));
    this.cleanupCompleted = true;
  }

  /** Rollback revokes run credentials and policy signing; durable evidence remains recoverable. */
  rollback(): void {
    this.cleanup();
    if (!this.durableActive || this.policyRevoked) return;
    this.policyRevoked = true;
    atomicPrivateWrite(join(this.root, 'policy-revoked.json'), this.root, { version: 1, revoked: true });
    fsyncDirectory(this.root);
  }

  restart(): BlackboxSecretStore {
    this.cleanup();
    return BlackboxSecretStore.open({ operatorRoot: this.root, workerRoots: this.workerRoots });
  }

  /** Explicit operator recovery/destruction: revoke every handle and all durable key access. */
  destroy(): void {
    if (!this.durableActive) return;
    this.cleanup();
    this.durableActive = false;
    for (const key of this.durable.values()) key.secret?.fill(0);
    this.durable.clear();
    this.assertLocationUnchanged();
    rmSync(join(this.root, 'durable'), { recursive: true, force: true });
    rmSync(join(this.root, 'runs'), { recursive: true, force: true });
    rmSync(join(this.root, 'custody.json'), { force: true });
    rmSync(join(this.root, 'policy-revoked.json'), { force: true });
    fsyncDirectory(this.root);
  }
}

export function provisionSecretStore(options: SecretStoreOptions): BlackboxSecretStore {
  return BlackboxSecretStore.provision(options);
}

export function openSecretStore(options: SecretStoreOptions): BlackboxSecretStore {
  return BlackboxSecretStore.open(options);
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BlackboxSecretStore, CustodyError, provisionSecretStore, type SecretBinding, type SignatureContext,
} from '../src/security/blackbox/secretStore.js';

const COOKIE = 'opaque-cookie-canary-Q7v9Z2-custom-name';
const API_KEY = 'k7Qx9Z';
const EVIDENCE = 'raw-target-evidence-canary-9F27xQ';
const POLICY_DIGEST = '11'.repeat(32);
const BODY_DIGEST = '22'.repeat(32);

function binding(overrides: Partial<SecretBinding> = {}): SecretBinding {
  return {
    runId: 'run-A', policyGeneration: 7, policyDigest: POLICY_DIGEST, role: 'worker', identity: 'user-A',
    origin: 'https://target.test', method: 'POST', bodySha256: BODY_DIGEST, ...overrides,
  };
}

function signatureContext(overrides: Partial<SignatureContext> = {}): SignatureContext {
  return { ...binding(), recordType: 'observation', sequence: 0, previousSha256: '00'.repeat(32), ...overrides };
}

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-secrets-')));
  const operatorRoot = join(base, 'operator');
  const workerRoot = join(base, 'worker');
  const store = provisionSecretStore({ operatorRoot, workerRoots: [workerRoot] });
  return { base, operatorRoot, workerRoot, store };
}

function filesUnder(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

function persistedBytes(root: string): Buffer {
  return Buffer.concat(filesUnder(root).map((path) => readFileSync(path)));
}

function assertDenied(action: () => unknown): void {
  assert.throws(action, (error: unknown) => error instanceof CustodyError);
}

test('opaque canaries are absent from actual persisted bytes; files are atomic 0600 and dirs 0700', () => {
  const { base, operatorRoot, store } = fixture();
  try {
    const first = store.sealCredential(COOKIE, binding());
    const second = store.sealCredential(API_KEY, binding({ identity: 'user-B' }));
    const evidence = store.sealEvidence(Buffer.from(EVIDENCE), binding());
    assert.match(first, /^[A-Za-z0-9_-]{43}$/);
    assert.match(second, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(first, second);
    assert.equal(first.includes('run-A'), false);
    const bytes = persistedBytes(operatorRoot);
    for (const canary of [COOKIE, API_KEY, EVIDENCE]) {
      assert.equal(bytes.includes(Buffer.from(canary)), false, `persisted bytes leaked ${canary}`);
    }
    assert.equal(bytes.includes(Buffer.from(evidence)), false);
    for (const path of filesUnder(operatorRoot)) {
      assert.equal(lstatSync(path).isSymbolicLink(), false);
      assert.equal(statSync(path).mode & 0o777, 0o600, path);
      assert.equal(readdirSync(join(path, '..')).some((name) => name.endsWith('.tmp')), false);
    }
    const checkDirs = (path: string): void => {
      assert.equal(statSync(path).mode & 0o777, 0o700, path);
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory()) checkDirs(join(path, entry.name));
      }
    };
    checkDirs(operatorRoot);
    assert.deepEqual(store.createBrokerResolver().resolveForAuthorizedSend(first, binding()), Buffer.from(COOKIE));
    assert.deepEqual(store.createBrokerResolver().resolveForAuthorizedSend(second, binding({ identity: 'user-B' })), Buffer.from(API_KEY));
    assert.deepEqual(store.openEvidence(evidence, binding()), Buffer.from(EVIDENCE));
  } finally {
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

test('handles fail closed on unknown values and every run/policy/role/identity/origin/method/body replay', () => {
  const { base, store } = fixture();
  try {
    const handle = store.sealCredential(COOKIE, binding());
    const resolve = store.createBrokerResolver();
    const wrong: Array<Partial<SecretBinding>> = [
      { runId: 'run-B' }, { policyGeneration: 8 }, { policyDigest: '33'.repeat(32) }, { role: 'verifier' },
      { identity: 'user-B' }, { origin: 'https://other.test' }, { method: 'GET' }, { bodySha256: '44'.repeat(32) },
    ];
    for (const override of wrong) assertDenied(() => resolve.resolveForAuthorizedSend(handle, binding(override)));
    assertDenied(() => resolve.resolveForAuthorizedSend('A'.repeat(43), binding()));
    assertDenied(() => store.assertCredentialHandle(handle, binding({ role: 'thinker' })));
    assertDenied(() => store.sealCredential(COOKIE, binding({ origin: 'https://user:pass@target.test' })));
    assertDenied(() => store.sealCredential('', binding()));
  } finally {
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

test('malformed, truncated, tampered, wrong-mode, and symlinked storage never resolves', () => {
  const { base, operatorRoot, store } = fixture();
  try {
    const handle = store.sealCredential(COOKIE, binding());
    const resolve = store.createBrokerResolver();
    const runDir = readdirSync(join(operatorRoot, 'runs'))[0]!;
    const directory = join(operatorRoot, 'runs', runDir);
    const record = join(directory, filesUnder(directory).map((path) => path.split('/').pop()!).find((name) => name !== 'credential-encryption.json')!);
    const original = readFileSync(record);
    const parsed = JSON.parse(original.toString('utf8')) as { ciphertext: string; binding: { role: string } };
    parsed.binding.role = 'verifier';
    writeFileSync(record, `${JSON.stringify(parsed)}\n`, { mode: 0o600 });
    assertDenied(() => resolve.resolveForAuthorizedSend(handle, binding()));
    writeFileSync(record, original);
    assert.deepEqual(resolve.resolveForAuthorizedSend(handle, binding()), Buffer.from(COOKIE));
    writeFileSync(record, original.subarray(0, original.length - 8));
    assertDenied(() => resolve.resolveForAuthorizedSend(handle, binding()));
    writeFileSync(record, original);
    chmodSync(record, 0o644);
    assertDenied(() => resolve.resolveForAuthorizedSend(handle, binding()));
    chmodSync(record, 0o600);
    rmSync(record);
    symlinkSync(join(directory, 'credential-encryption.json'), record);
    assertDenied(() => resolve.resolveForAuthorizedSend(handle, binding()));
  } finally {
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

test('restart invalidates run handles but preserves sealed evidence and signed verification custody', () => {
  const { base, operatorRoot, workerRoot, store } = fixture();
  let restarted: BlackboxSecretStore | undefined;
  try {
    const handle = store.sealCredential(COOKIE, binding());
    const evidence = store.sealEvidence(Buffer.from(EVIDENCE), binding());
    const bytes = Buffer.from('exact-receipt-bytes');
    const context = signatureContext();
    const signature = store.signEvidence(bytes, context);
    restarted = store.restart();
    assertDenied(() => store.createBrokerResolver().resolveForAuthorizedSend(handle, binding()));
    assertDenied(() => restarted!.createBrokerResolver().resolveForAuthorizedSend(handle, binding()));
    assert.deepEqual(restarted.openEvidence(evidence, binding()), Buffer.from(EVIDENCE));
    assert.equal(restarted.verifyEvidenceSignature(bytes, context, signature), true);
    const newHandle = restarted.sealCredential(API_KEY, binding());
    store.cleanup(); // stale cleanup is idempotent and cannot revoke the replacement epoch
    assert.deepEqual(restarted.createBrokerResolver().resolveForAuthorizedSend(newHandle, binding()), Buffer.from(API_KEY));
    assert.notDeepEqual(readFileSync(join(operatorRoot, 'durable', 'evidence-encryption.json')), Buffer.alloc(0));
    assert.equal(restarted.evidenceVerificationKey().keyId, store.evidenceVerificationKey().keyId);
    assert.equal(restarted.policyVerificationKey().keyId, store.policyVerificationKey().keyId);
    assert.equal(BlackboxSecretStore.open({ operatorRoot, workerRoots: [workerRoot] }).evidenceVerificationKey().keyId, store.evidenceVerificationKey().keyId);
  } finally {
    restarted?.destroy();
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

test('four key namespaces are distinct; Ed25519 exact-byte/domain/binding checks fail closed', () => {
  const { base, operatorRoot, store } = fixture();
  try {
    const names = ['credential-encryption', 'evidence-encryption', 'evidence-signing', 'policy-signing'];
    const credentialKey = filesUnder(join(operatorRoot, 'runs')).find((path) => path.endsWith('credential-encryption.json'))!;
    const keyBytes = [readFileSync(credentialKey), ...names.slice(1).map((name) => readFileSync(join(operatorRoot, 'durable', `${name}.json`)))];
    assert.equal(new Set(keyBytes.map((bytes) => bytes.toString('base64'))).size, 4);
    const bytes = Buffer.from([0, 1, 2, 255]);
    const context = signatureContext();
    const evidenceSignature = store.signEvidence(bytes, context);
    const policySignature = store.signPolicy(bytes, context);
    assert.notEqual(evidenceSignature.keyId, policySignature.keyId);
    assert.equal(store.verifyEvidenceSignature(bytes, context, evidenceSignature), true);
    assert.equal(store.verifyPolicySignature(bytes, context, policySignature), true);
    assertDenied(() => store.verifyEvidenceSignature(Buffer.from([0, 1, 2, 254]), context, evidenceSignature));
    assertDenied(() => store.verifyEvidenceSignature(bytes, signatureContext({ sequence: 1 }), evidenceSignature));
    assertDenied(() => store.verifyEvidenceSignature(bytes, context, policySignature));
    assertDenied(() => store.verifyPolicySignature(bytes, context, evidenceSignature));
    assertDenied(() => store.verifyEvidenceSignature(bytes, context, { ...evidenceSignature, keyId: 'ff'.repeat(32) }));
    assertDenied(() => store.verifyEvidenceSignature(bytes, context, { ...evidenceSignature, signature: 'A' }));
  } finally {
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

test('cleanup, rollback, and destroy have explicit non-plaintext revocation semantics', () => {
  const { base, workerRoot, store } = fixture();
  try {
    const handle = store.sealCredential(COOKIE, binding());
    const evidence = store.sealEvidence(Buffer.from(EVIDENCE), binding());
    const bytes = Buffer.from('policy');
    const context = signatureContext({ recordType: 'policy' });
    const policySignature = store.signPolicy(bytes, context);
    const evidenceSignature = store.signEvidence(bytes, context);
    mkdirSync(workerRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(workerRoot, 'job.json'), JSON.stringify({ cookie: COOKIE, handle }), { mode: 0o600 });
    process.env.BLACKBOX_TEST_PLAINTEXT_FALLBACK = COOKIE;
    store.rollback();
    assertDenied(() => store.createBrokerResolver().resolveForAuthorizedSend(handle, binding()));
    assertDenied(() => store.signPolicy(bytes, context));
    assertDenied(() => store.verifyPolicySignature(bytes, context, policySignature));
    assert.deepEqual(store.openEvidence(evidence, binding()), Buffer.from(EVIDENCE));
    assert.equal(store.verifyEvidenceSignature(bytes, context, evidenceSignature), true);
    assertDenied(() => BlackboxSecretStore.open({ operatorRoot: join(base, 'missing'), workerRoots: [workerRoot] }).sealCredential(process.env.BLACKBOX_TEST_PLAINTEXT_FALLBACK!, binding()));
    store.destroy();
    assertDenied(() => store.openEvidence(evidence, binding()));
    assertDenied(() => store.verifyEvidenceSignature(bytes, context, evidenceSignature));
  } finally {
    delete process.env.BLACKBOX_TEST_PLAINTEXT_FALLBACK;
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

test('overlapping, aliased, and unsafe operator roots are rejected before provisioning', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-roots-')));
  try {
    const worker = join(base, 'worker');
    const operator = join(worker, 'operator');
    assertDenied(() => provisionSecretStore({ operatorRoot: operator, workerRoots: [worker] }));
    const real = join(base, 'real');
    const alias = join(base, 'alias');
    symlinkSync(real, alias);
    assertDenied(() => provisionSecretStore({ operatorRoot: alias, workerRoots: [join(base, 'other')] }));
    const unsafe = join(base, 'unsafe');
    const store = provisionSecretStore({ operatorRoot: unsafe, workerRoots: [join(base, 'elsewhere')] });
    store.destroy();
    rmSync(unsafe, { recursive: true, force: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

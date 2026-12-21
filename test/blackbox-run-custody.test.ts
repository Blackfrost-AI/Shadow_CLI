import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlackboxRunCustody, custodyBinding } from '../src/security/blackbox/runCustody.js';
import type { RunCapability } from '../src/security/blackbox/contract.js';

function capability(run: string, nonce: string): RunCapability {
  return {
    version: 'blackbox-v1', runId: `run_${run.repeat(32)}`, engagementId: 'engagement_custody',
    policyGeneration: 1, policyDigest: 'a'.repeat(64), nonce: nonce.repeat(64),
    issuedAt: 1, expiresAt: 9_999_999_999_999, maxDepth: 0,
    publicKeyId: 'host-key', signature: 'aa',
  };
}

function binding(cap: RunCapability, method = 'POST') {
  return custodyBinding(cap, {
    role: 'worker', identity: 'identity_a', origin: 'https://target.test', method,
    bodySha256: 'b'.repeat(64),
  });
}

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-run-custody-')));
  return {
    base,
    operatorRoot: join(base, 'operator'),
    workerRoot: join(base, 'worker'),
  };
}

test('concurrent capability runs have independent credentials and cleanup', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const a = capability('a', 'b');
  const b = capability('c', 'd');
  const custody = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    const storeA = custody.open(a);
    const storeB = custody.open(b);
    const handleA = storeA.sealCredential('canary-a', binding(a));
    const handleB = storeB.sealCredential('canary-b', binding(b));
    const resolverA = storeA.createBrokerResolver();
    const resolverB = storeB.createBrokerResolver();
    assert.equal(resolverA.resolveForAuthorizedSend(handleA, binding(a)).toString(), 'canary-a');
    assert.equal(resolverB.resolveForAuthorizedSend(handleB, binding(b)).toString(), 'canary-b');
    assert.throws(() => resolverA.resolveForAuthorizedSend(handleA, binding(a, 'GET')), /binding_mismatch/);
    assert.throws(() => resolverA.resolveForAuthorizedSend(handleB, binding(a)), /unknown_handle/);

    custody.cleanup(a);
    assert.throws(() => resolverA.resolveForAuthorizedSend(handleA, binding(a)), /revoked_run/);
    assert.equal(resolverB.resolveForAuthorizedSend(handleB, binding(b)).toString(), 'canary-b');

    const roots = readFileSync(join(operatorRoot, 'runs', a.runId, 'capability.json'), 'utf8');
    assert.equal(roots.includes('canary-a'), false);
  } finally {
    custody.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('same runId with a different nonce conflicts, including after restart', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const original = capability('a', 'b');
  const different = capability('a', 'f');
  const first = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    first.open(original);
    assert.throws(() => first.open(different), /different capability/);
  } finally { first.close(); }
  const restarted = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    assert.throws(() => restarted.open(different), /different capability/);
    const reopened = restarted.open(original);
    const handle = reopened.sealCredential('after-restart', binding(original));
    assert.equal(reopened.createBrokerResolver().resolveForAuthorizedSend(handle, binding(original)).toString(), 'after-restart');
  } finally {
    restarted.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('old handles are not imported after reopening and stale locks fail closed', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const cap = capability('a', 'b');
  const first = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  let oldHandle = '';
  try {
    const store = first.open(cap);
    oldHandle = store.sealCredential('old-secret', binding(cap));
  } finally { first.close(); }
  const restarted = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    const store = restarted.open(cap);
    assert.throws(() => store.createBrokerResolver().resolveForAuthorizedSend(oldHandle, binding(cap)), /unknown_handle/);
    restarted.close();
    const lock = join(operatorRoot, 'locks', `${cap.runId}.lock`);
    writeFileSync(lock, '{"pid":999999}\n', { mode: 0o600 });
    const blocked = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
    assert.throws(() => blocked.open(cap), /EEXIST/);
    assert.equal(existsSync(lock), true, 'stale lock is preserved for explicit operator recovery');
    rmSync(lock, { force: true });
    blocked.close();
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('capability binding fields cannot be overridden by caller input', () => {
  const cap = capability('a', 'b');
  const bound = custodyBinding(cap, {
    role: 'worker', identity: 'identity_a', origin: 'https://target.test', method: 'POST',
    bodySha256: 'b'.repeat(64),
    // Untyped JavaScript callers may include conflicting fields.
    runId: 'run_attacker', policyGeneration: 999, policyDigest: 'f'.repeat(64),
  } as never);
  assert.equal(bound.runId, cap.runId);
  assert.equal(bound.policyGeneration, cap.policyGeneration);
  assert.equal(bound.policyDigest, cap.policyDigest);
});

test('malformed run IDs and overlapping roots fail before creating custody artifacts', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const custody = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    assert.throws(() => custody.open({ ...capability('a', 'b'), runId: '../escape' } as RunCapability), /runId/);
    assert.equal(existsSync(join(base, 'escape')), false);
    assert.throws(() => new BlackboxRunCustody({ operatorRoot, workerRoots: [operatorRoot] }), /overlapping_roots/);
  } finally {
    custody.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('partial new provisioning is removed but existing roots are preserved for recovery', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const cap = capability('a', 'b');
  const root = join(operatorRoot, 'runs', cap.runId);
  const custody = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    // Overlap is rejected during composition, before any root or lock is created.
    assert.throws(() => new BlackboxRunCustody({ operatorRoot, workerRoots: [root] }), /overlapping_roots/);
    assert.equal(existsSync(root), false, 'overlap must be rejected before creating a root');

    const store = custody.open(cap);
    const handle = store.sealCredential('preserve-me', binding(cap));
    custody.destroy(cap);
    assert.equal(existsSync(root), false);
    assert.equal(existsSync(join(operatorRoot, 'locks', `${cap.runId}.lock`)), false);
    assert.throws(() => custody.cleanup(cap), /ENOENT|unknown|unreadable/);
    assert.equal(typeof handle, 'string');
  } finally {
    custody.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('symlinked custody roots are rejected rather than followed', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const actual = join(base, 'actual');
  const linked = join(base, 'linked');
  const custody = new BlackboxRunCustody({ operatorRoot: actual, workerRoots: [workerRoot] });
  custody.close();
  rmSync(actual, { recursive: true, force: true });
  symlinkSync(operatorRoot, linked);
  try {
    assert.throws(() => new BlackboxRunCustody({ operatorRoot: linked, workerRoots: [workerRoot] }), /symlink/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('directory mode and fingerprint tampering fail closed', () => {
  const { base, operatorRoot, workerRoot } = fixture();
  const cap = capability('a', 'b');
  const custody = new BlackboxRunCustody({ operatorRoot, workerRoots: [workerRoot] });
  try {
    custody.open(cap);
    const root = join(operatorRoot, 'runs', cap.runId);
    chmodSync(root, 0o755);
    assert.throws(() => custody.cleanup(cap), /unsafe_directory|unsafe custody directory/);
    chmodSync(root, 0o700);
    const fingerprintPath = join(root, 'capability.json');
    const validFingerprint = readFileSync(fingerprintPath, 'utf8');
    writeFileSync(fingerprintPath, '{"version":1,"capabilityDigest":"tampered"}\n', { mode: 0o600 });
    assert.throws(() => custody.cleanup(cap), /malformed run capability record/);
    // The failed entry remains present and retryable. Restoring the authenticated
    // fingerprint allows a subsequent cleanup instead of losing the operation.
    writeFileSync(fingerprintPath, validFingerprint, { mode: 0o600 });
    custody.close();
  } finally {
    chmodSync(join(operatorRoot, 'runs', cap.runId), 0o700);
    rmSync(base, { recursive: true, force: true });
  }
});

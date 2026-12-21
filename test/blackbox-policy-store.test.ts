import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BLACKBOX_VERSION, canonicalJson, sha256 } from '../src/security/blackbox/contract.js';
import { BlackboxPolicyStore, type PolicyInput } from '../src/security/blackbox/policyStore.js';

const NOW = 1_700_000_000_000;

function input(root: string, head: string, overrides: Record<string, unknown> = {}): PolicyInput {
  // Deliberately omit schema-defaulted fields in the base fixture.
  return {
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_policy_store_test',
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    allowedMethods: ['GET', 'POST'],
    maxRequests: 20,
    maxBytes: 100_000,
    maxWallClockSec: 60,
    maxTokens: 10_000,
    providerProfiles: ['host-only'],
    identities: [{ handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['get'] }],
    requestTemplates: [{ id: 'get', method: 'GET', url: 'https://target.test/', headers: {}, replayable: true }],
    comparators: [{
      id: 'comparison', description: 'test', baselineTemplateId: 'get', testTemplateId: 'get',
      baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a', expect: 'status_equal',
    }],
    trustedEvidenceHeadPath: head,
    ...overrides,
  } as PolicyInput;
}

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-policy-store-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'operator');
  const head = join(base, 'trusted', 'head.json');
  const store = new BlackboxPolicyStore(root);
  const spec = store.create(input(root, head));
  return { base, root, head, store, spec };
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

test('policy defaults are digested after normalization and all authority files are 0600', (t) => {
  const { store, spec, root, head } = fixture(t);
  assert.equal(spec.followRedirects, false);
  assert.equal(spec.maxDepth, 0);
  assert.deepEqual(store.current(), spec);
  for (const path of [store.policyPath, store.privateKeyPath, store.publicKeyPath]) {
    assert.equal(mode(path), 0o600, path);
    assert.equal(lstatSync(path).isSymbolicLink(), false);
  }
  assert.equal(readJson(store.privateKeyPath).namespace, 'policy-signing');
  assert.equal(readJson(store.publicKeyPath).namespace, 'policy-signing');
  assert.equal(root.length > 0 && head.length > 0, true);

  const otherBase = join(root, '..', 'inside-head-test');
  const other = new BlackboxPolicyStore(join(otherBase, 'operator'));
  assert.throws(() => other.create(input(join(otherBase, 'operator'), join(otherBase, 'operator', 'head.json'))), /outside/);
});

test('missing, malformed, non-canonical, and tampered policy fail closed', async (t) => {
  await t.test('missing', (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-policy-store-test-')));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    assert.throws(() => new BlackboxPolicyStore(join(base, 'operator')).current(), /missing/);
  });
  await t.test('malformed JSON', (t) => {
    const h = fixture(t);
    writeFileSync(h.store.policyPath, '{not-json\n');
    assert.throws(() => h.store.current(), /malformed|unreadable/);
  });
  await t.test('spec tamper', (t) => {
    const h = fixture(t);
    const envelope = readJson(h.store.policyPath);
    envelope.spec.maxRequests += 1;
    writeJson(h.store.policyPath, envelope);
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /digest|signature/);
  });
  await t.test('signature and unknown-field tamper', (t) => {
    const h = fixture(t);
    const original = readJson(h.store.policyPath);
    writeJson(h.store.policyPath, { ...original, signature: '0'.repeat(128) });
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /signature/);
    writeJson(h.store.policyPath, { ...original, unexpected: true });
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /malformed|unreadable/);
  });
});

test('capabilities are signed, expiring, depth-limited, and forged fields are rejected', (t) => {
  const h = fixture(t);
  const capability = h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 8, ttlMs: 5000, now: NOW });
  assert.equal(capability.maxDepth, h.spec.maxDepth);
  assert.match(capability.signature, /^[a-f0-9]{128}$/);
  assert.deepEqual(h.store.authorize(capability, NOW), h.spec);
  assert.deepEqual(h.store.authorize(capability, NOW + 4999), h.spec);
  assert.throws(() => h.store.authorize(capability, NOW - 1), /not yet valid|expired/);
  assert.throws(() => h.store.authorize(capability, NOW + 5000), /expired/);
  assert.throws(() => h.store.authorize({ ...capability, maxDepth: 1 }, NOW), /signature/);
  assert.throws(() => h.store.authorize({ ...capability, policyDigest: '0'.repeat(64) }, NOW), /stale|generation/);
  assert.throws(() => h.store.authorize({ ...capability, signature: '00' }, NOW), /signature|invalid/);
  assert.throws(() => h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 0, ttlMs: 0, now: NOW }), /TTL/);
  assert.throws(() => h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 0, ttlMs: 61_000, now: NOW }), /TTL/);
  assert.throws(() => h.store.issueCapability({ engagementId: 'engagement_other', maxDepth: 0, now: NOW }), /does not match/);
});

test('authorized rotation advances generation and invalidates old capabilities without clearing authority', (t) => {
  const h = fixture(t);
  const oldCapability = h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 0, now: NOW });
  const rotated = h.store.rotate(input(h.root, h.head, { maxRequests: 99 }), h.spec.policyGeneration, h.spec.policyDigest);
  assert.equal(rotated.policyGeneration, h.spec.policyGeneration + 1);
  assert.equal(rotated.maxRequests, 99);
  assert.throws(() => h.store.authorize(oldCapability, NOW), /stale|generation/);
  const newCapability = h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 0, now: NOW });
  assert.equal(newCapability.policyGeneration, rotated.policyGeneration);
  assert.deepEqual(h.store.authorize(newCapability, NOW), rotated);
  assert.throws(() => h.store.rotate(input(h.root, h.head), h.spec.policyGeneration, h.spec.policyDigest), /precondition/);
});

test('revocation and killSwitch are signed, terminal, and invalidate every earlier capability', async (t) => {
  await t.test('revoke', (t) => {
    const h = fixture(t);
    const capability = h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 0, now: NOW });
    const before = readFileSync(h.store.policyPath, 'utf8');
    const revoked = h.store.revoke('operator kill', NOW);
    assert.equal(revoked.policyGeneration, h.spec.policyGeneration + 1);
    assert.throws(() => h.store.current(), /revoked|kill switch/);
    assert.throws(() => h.store.authorize(capability, NOW), /revoked|kill switch/);
    assert.throws(() => h.store.issueCapability({ engagementId: h.spec.engagementId, maxDepth: 0, now: NOW }), /revoked|kill switch/);
    assert.throws(() => h.store.revoke('again', NOW + 1), /revoked|kill switch/);
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /revoked/);

    // Removing or changing revocation metadata invalidates the envelope signature.
    const envelope = readJson(h.store.policyPath);
    delete envelope.revokedAt;
    delete envelope.revocationReason;
    writeJson(h.store.policyPath, envelope);
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /signature/);
    envelope.revokedAt = NOW;
    envelope.revocationReason = 'attacker cleared the real reason';
    writeJson(h.store.policyPath, envelope);
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /signature/);

    // Restoring old bytes cannot reopen this host process's terminal switch.
    writeFileSync(h.store.policyPath, before);
    assert.throws(() => h.store.current(), /revoked|kill switch/);
  });
  await t.test('explicit killSwitch alias', (t) => {
    const h = fixture(t);
    h.store.killSwitch('disable hardened mode', NOW);
    assert.throws(() => h.store.current(), /revoked|kill switch/);
  });
});

test('key replacement, mismatched pairs, wrong namespaces, and symlink policy paths fail closed', async (t) => {
  await t.test('public key replaced after first use', (t) => {
    const h = fixture(t);
    h.store.current();
    const original = readJson(h.store.publicKeyPath);
    const other = generateKeyPairSync('ed25519');
    writeJson(h.store.publicKeyPath, {
      ...original,
      publicKey: other.publicKey.export({ type: 'spki', format: 'pem' }),
    });
    assert.throws(() => h.store.current(), /pair mismatch|digest|identity/);
  });
  await t.test('wrong key namespace', (t) => {
    const h = fixture(t);
    const stored = readJson(h.store.privateKeyPath);
    writeJson(h.store.privateKeyPath, { ...stored, namespace: 'evidence-signing' });
    assert.throws(() => h.store.current(), /namespace|unreadable|invalid/);
  });
  await t.test('policy leaf symlink including dangling symlink', (t) => {
    const h = fixture(t);
    const real = join(h.root, '.shadow', 'blackbox', 'policy-real.json');
    renameSync(h.store.policyPath, real);
    symlinkSync('policy-real.json', h.store.policyPath);
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /symlink|unsafe/);
    rmSync(h.store.policyPath);
    symlinkSync('missing-target.json', h.store.policyPath);
    assert.throws(() => new BlackboxPolicyStore(h.root).current(), /symlink|unsafe/);
  });
});

test('constructor and creation reject relative roots and trusted heads inside operator root', (t) => {
  assert.throws(() => new BlackboxPolicyStore('relative/root'), /absolute/);
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-policy-store-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'operator');
  const store = new BlackboxPolicyStore(root);
  assert.throws(() => store.create(input(root, join(root, 'trusted-head.json'))), /outside/);
  assert.throws(() => store.create(input(root, 'relative-head.json')), /absolute/);
  assert.throws(() => store.create(input(root, join(base, 'trusted', 'head.json'), { version: 'legacy-v1' })), /literal|version/);
});

test('generation advancement refuses the unsafe integer boundary', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-policy-store-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'operator');
  const store = new BlackboxPolicyStore(root);
  const spec = store.create(input(root, join(base, 'trusted', 'head.json'), {
    policyGeneration: Number.MAX_SAFE_INTEGER,
  }));
  assert.throws(() => store.rotate(input(root, join(base, 'trusted', 'head.json')), spec.policyGeneration, spec.policyDigest), /safe/);
  assert.throws(() => store.revoke('boundary', NOW), /safe/);
});

test('a fully matched replacement key with valid re-signatures cannot change pinned identity', (t) => {
  const h = fixture(t);
  h.store.current();
  const pair = generateKeyPairSync('ed25519');
  const id = sha256(pair.publicKey.export({ type: 'spki', format: 'der' }));
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
  writeJson(h.store.privateKeyPath, {
    namespace: 'policy-signing',
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  writeJson(h.store.publicKeyPath, { namespace: 'policy-signing', publicKeyId: id, publicKey: publicPem });
  const original = readJson(h.store.policyPath);
  const { signature: _signature, ...unsigned } = original;
  unsigned.publicKeyId = id;
  const signature = cryptoSign(null, Buffer.from(canonicalJson({
    domain: 'blackbox-policy-envelope-v1', payload: unsigned,
  })), pair.privateKey).toString('hex');
  writeJson(h.store.policyPath, { ...unsigned, signature });
  assert.throws(() => h.store.current(), /identity changed/);
});

test('own __proto__ keys cannot disappear from signed policy canonicalization', (t) => {
  const h = fixture(t);
  const envelope = readJson(h.store.policyPath);
  envelope.spec.requestTemplates[0].headers = JSON.parse('{"__proto__":{"polluted":true}}');
  writeJson(h.store.policyPath, envelope);
  assert.throws(() => new BlackboxPolicyStore(h.root).current(), /__proto__|malformed|unsafe/);
});

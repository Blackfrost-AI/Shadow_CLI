import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from 'node:crypto';
import {
  chmodSync,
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
import {
  canonicalJson,
  sha256,
  type EvidenceReceipt,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import {
  BlackboxClaimStore,
  type BlackboxClaim,
} from '../src/security/blackbox/claims.js';
import { BlackboxEvidenceStore, type ObservationInput } from '../src/security/blackbox/evidence.js';
import { BlackboxPolicyStore, type PolicyInput } from '../src/security/blackbox/policyStore.js';
import {
  BlackboxEvidenceReferences,
  receiptReferenceContext,
} from '../src/security/blackbox/references.js';

const NOW = 1_700_000_000_000;
const CLAIM_RECORD_DOMAIN = 'blackbox-claim-record-v1';
const CLAIM_SIGNATURE_DOMAIN = 'blackbox-claim-signature-v1';
const CLAIM_HEAD_DOMAIN = 'blackbox-claim-head-v1';
const EMPTY_CLAIM_HEAD_HASH = sha256(canonicalJson({ domain: CLAIM_HEAD_DOMAIN, empty: true }));

interface Fixture {
  base: string;
  root: string;
  evidenceHeadPath: string;
  claimHeadPath: string;
  policy: BlackboxPolicyStore;
  capability: RunCapability;
  evidence: BlackboxEvidenceStore;
  references: BlackboxEvidenceReferences;
  claims: BlackboxClaimStore;
  receipt: EvidenceReceipt;
  reference: string;
}

function observation(index = 0): ObservationInput {
  return {
    kind: 'observation',
    identityHandle: 'identity_a',
    templateId: 'get',
    method: 'GET',
    url: `https://target.test/observation/${index}`,
    status: 200,
    headers: { 'content-type': 'text/plain' },
    bodySha256: sha256(`body-${index}`),
    bodyPreview: `body-${index}`,
    bodyBytes: `body-${index}`.length,
    truncated: false,
    elapsedMs: 1,
    parentReceiptIds: [],
  };
}

function makeFixture(t: TestContext, provision = true): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-claims-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'operator');
  const evidenceHeadPath = join(base, 'trusted', 'evidence-head.json');
  const claimHeadPath = join(base, 'trusted', 'claim-head.json');
  const policy = new BlackboxPolicyStore(root);
  const spec = policy.create({
    version: 'blackbox-v1',
    engagementId: 'engagement_claim_test',
    operatorRoot: root,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    allowedMethods: ['GET'],
    maxRequests: 20,
    maxBytes: 100_000,
    maxWallClockSec: 60,
    maxTokens: 10_000,
    providerProfiles: ['host-only'],
    identities: [{ handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['get'] }],
    requestTemplates: [{ id: 'get', method: 'GET', url: 'https://target.test/', headers: {}, replayable: true }],
    comparators: [],
    trustedEvidenceHeadPath: evidenceHeadPath,
  } as unknown as PolicyInput);
  const capability = policy.issueCapability({
    engagementId: spec.engagementId, maxDepth: 0, ttlMs: 60_000, now: NOW,
  });
  const evidence = new BlackboxEvidenceStore({
    operatorRoot: root,
    runId: capability.runId,
    engagementId: capability.engagementId,
    policyGeneration: capability.policyGeneration,
    policyDigest: capability.policyDigest,
    trustedHeadPath: evidenceHeadPath,
    now: () => NOW,
  });
  const references = new BlackboxEvidenceReferences(capability);
  const claims = new BlackboxClaimStore({
    operatorRoot: root,
    capability,
    policyStore: policy,
    evidence,
    references,
    trustedClaimHeadPath: claimHeadPath,
    now: () => NOW,
  });
  if (!provision) {
    return { base, root, evidenceHeadPath, claimHeadPath, policy, capability, evidence, references, claims, receipt: {} as EvidenceReceipt, reference: '' };
  }
  evidence.provisionKeys();
  claims.provisionKeys();
  const receipt = evidence.appendObservation(observation(), NOW);
  const reference = references.issue(receipt, receiptReferenceContext('worker', receipt));
  return { base, root, evidenceHeadPath, claimHeadPath, policy, capability, evidence, references, claims, receipt, reference };
}

function finding(h: Fixture, title = 'Possible IDOR') {
  return h.claims.submit({
    capability: h.capability,
    role: 'worker',
    kind: 'finding_claim',
    title,
    description: 'model assertion, not an observation',
    evidenceRefs: [h.reference],
  });
}

function opinion(h: Fixture, parentClaimId: string, title = 'Retest recommended') {
  return h.claims.recordOpinion({
    capability: h.capability,
    role: 'verifier',
    kind: 'verifier_opinion',
    title,
    description: 'host-recorded verifier assertion',
    evidenceRefs: [h.reference],
    parentClaimId,
  });
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readClaims(h: Fixture): BlackboxClaim[] {
  const text = readFileSync(h.claims.path, 'utf8');
  return text.trim() ? text.trimEnd().split('\n').map((line) => JSON.parse(line)) : [];
}

function writeClaims(h: Fixture, claims: BlackboxClaim[]): void {
  writeFileSync(h.claims.path, claims.map((claim) => JSON.stringify(claim)).join('\n') + (claims.length ? '\n' : ''));
}

function claimPrivateKey(h: Fixture) {
  return createPrivateKey(readJson(h.claims.privateKeyPath).privateKey);
}

/** Re-sign structural tampering so semantic checks are tested independently. */
function resignChain(h: Fixture, input: BlackboxClaim[]): BlackboxClaim[] {
  const privateKey = claimPrivateKey(h);
  let previousHash: string | null = null;
  const claims = input.map((inputClaim) => {
    const { signature: _signature, recordHash: _recordHash, publicKeyId, ...rest } = inputClaim;
    const unsigned = { ...rest, previousHash };
    const recordHash = sha256(canonicalJson({ domain: CLAIM_RECORD_DOMAIN, payload: unsigned }));
    const signed = { ...unsigned, recordHash, publicKeyId };
    previousHash = recordHash;
    return {
      ...signed,
      signature: cryptoSign(null, Buffer.from(canonicalJson({ domain: CLAIM_SIGNATURE_DOMAIN, payload: signed })), privateKey).toString('hex'),
    } as BlackboxClaim;
  });
  const oldHead = readJson(h.claimHeadPath);
  const { signature: _signature, ...restHead } = oldHead;
  const unsignedHead = {
    ...restHead,
    sequence: claims.length - 1,
    headHash: claims.at(-1)?.recordHash ?? EMPTY_CLAIM_HEAD_HASH,
    claimCount: claims.length,
  };
  const head = {
    ...unsignedHead,
    signature: cryptoSign(null, Buffer.from(canonicalJson({ domain: CLAIM_HEAD_DOMAIN, payload: unsignedHead })), privateKey).toString('hex'),
  };
  writeClaims(h, claims);
  writeJson(h.claimHeadPath, head);
  return claims;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

test('genuine custody mints host IDs, authenticates reads, and preserves assertion semantics', (t) => {
  const h = makeFixture(t);
  const first = finding(h);
  const second = opinion(h, first.claimId);
  assert.match(first.claimId, /^claim_[a-f0-9]{32}$/);
  assert.match(first.findingId, /^finding_[a-f0-9]{32}$/);
  assert.match(first.signature, /^[a-f0-9]{128}$/);
  assert.equal(first.authenticity, 'model_assertion_not_observation');
  assert.equal(second.findingId, first.findingId);
  assert.equal(second.parentClaimId, first.claimId);
  assert.equal(second.sequence, 1);
  assert.equal(first.previousHash, null);
  assert.equal(second.previousHash, first.recordHash);
  assert.equal(first.evidenceReceiptCount, 1);
  assert.match(first.evidenceHeadDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(h.claims.readClaims(), [first, second]);
  assert.deepEqual(h.claims.get(first.claimId), first);
  assert.equal(h.claims.get(`claim_${'0'.repeat(32)}`), undefined);
  assert.equal(readJson(h.claimHeadPath).claimCount, 2);
  assert.notEqual(readJson(h.claims.publicKeyPath).publicKeyId, readJson(h.evidence.publicKeyPath).publicKeyId);
  assert.notEqual(readJson(h.claims.publicKeyPath).publicKeyId, h.capability.publicKeyId);
  assert.equal(readJson(h.claims.privateKeyPath).namespace, 'claim-signing');
  for (const path of [h.claims.path, h.claimHeadPath, h.claims.privateKeyPath, h.claims.publicKeyPath]) {
    assert.equal(mode(path), 0o600, path);
    assert.equal(lstatSync(path).isSymbolicLink(), false);
  }
});

test('finding and opinion evidence is mandatory, distinct, resolved, and context-bound', (t) => {
  const h = makeFixture(t);
  const parent = finding(h);
  const base = {
    capability: h.capability, role: 'worker' as const, kind: 'finding_claim' as const,
    title: 'Finding', description: 'assertion',
  };
  assert.throws(() => h.claims.submit(base), /evidenceRefs|required/i);
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [] }), /evidenceRefs|too_small/i);
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [h.reference, h.reference] }), /distinct/);
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [`${'A'.repeat(43)}`] }), /unknown|expired/);
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [h.reference], receiptIds: [h.receipt.receiptId] }), /unrecognized|strict/i);
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [h.reference], claimId: `claim_${'f'.repeat(32)}` }), /unrecognized|strict/i);
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [h.reference], findingId: `finding_${'f'.repeat(32)}` }), /unrecognized|strict/i);
  assert.throws(() => h.claims.recordOpinion({
    capability: h.capability, role: 'verifier', kind: 'verifier_opinion', title: 'Opinion',
    description: 'assertion', evidenceRefs: [], parentClaimId: parent.claimId,
  }), /evidenceRefs|too_small/i);

  const wrongContext = h.references.issue(h.receipt, {
    role: 'worker', identityHandle: 'identity_other', origin: 'https://target.test',
  });
  assert.throws(() => h.claims.submit({ ...base, evidenceRefs: [wrongContext] }), /identity\/origin/);
});

test('opinion parent must be an existing worker finding, not missing or another opinion', (t) => {
  const h = makeFixture(t);
  const parent = finding(h);
  const firstOpinion = opinion(h, parent.claimId);
  assert.throws(() => opinion(h, `claim_${'f'.repeat(32)}`), /parent/);
  assert.throws(() => opinion(h, firstOpinion.claimId), /worker finding claim/);
  assert.throws(() => h.claims.recordOpinion({
    capability: h.capability, role: 'verifier', kind: 'verifier_opinion', title: 'Opinion',
    description: 'assertion', evidenceRefs: [h.reference],
  }), /parent/);
  assert.throws(() => h.claims.submit({
    capability: h.capability, role: 'worker', kind: 'finding_claim', title: 'Bad parent',
    description: 'assertion', evidenceRefs: [h.reference], parentClaimId: parent.claimId,
  }), /cannot have a parent/);
});

test('forged, reordered, duplicated, truncated, forked, and fully rewritten logs fail closed', async (t) => {
  await t.test('forged record', (t) => {
    const h = makeFixture(t);
    finding(h);
    const claims = readClaims(h);
    claims[0]!.title = 'Forged title';
    writeClaims(h, claims);
    assert.throws(() => h.claims.readClaims(), /recordHash|signature/);
    assert.throws(() => h.claims.get(claims[0]!.claimId), /recordHash|signature/);
  });
  await t.test('reordered records with valid individual signatures', (t) => {
    const h = makeFixture(t);
    const first = finding(h, 'first');
    opinion(h, first.claimId);
    const claims = readClaims(h).reverse();
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /sequence|previousHash|completeness/);
  });
  await t.test('duplicate IDs and sequences with valid signatures', (t) => {
    const h = makeFixture(t);
    const first = finding(h, 'first');
    opinion(h, first.claimId);
    const claims = readClaims(h);
    claims[1] = { ...claims[1]!, claimId: claims[0]!.claimId };
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /duplicate claim ID/);
  });
  await t.test('truncation against an unchanged head', (t) => {
    const h = makeFixture(t);
    const first = finding(h, 'first');
    opinion(h, first.claimId);
    writeClaims(h, readClaims(h).slice(0, 1));
    assert.throws(() => h.claims.readClaims(), /completeness|truncation|stale/);
    assert.throws(() => finding(h, 'after truncation'), /completeness|truncation|stale/);
  });
  await t.test('signed later-sequence fork changes a previously trusted prefix', (t) => {
    const h = makeFixture(t);
    const first = finding(h, 'first');
    const second = {
      ...first,
      claimId: `claim_${'e'.repeat(32)}`,
      role: 'verifier' as const,
      kind: 'verifier_opinion' as const,
      title: 'fork opinion',
      parentClaimId: first.claimId,
      sequence: 1,
    };
    resignChain(h, [{ ...first, title: 'rewritten prefix' }, second]);
    assert.throws(() => h.claims.readClaims(), /fork: previously trusted prefix changed/);
  });
  await t.test('full valid rewrite is rejected across store instances in the process', (t) => {
    const h = makeFixture(t);
    finding(h, 'original');
    const claims = readClaims(h);
    claims[0] = { ...claims[0]!, title: 'complete replacement' };
    resignChain(h, claims);
    const replacement = new BlackboxClaimStore({
      operatorRoot: h.root, capability: h.capability, policyStore: h.policy,
      evidence: h.evidence, references: h.references, trustedClaimHeadPath: h.claimHeadPath, now: () => NOW,
    });
    assert.throws(() => replacement.readClaims(), /same sequence|rewrite|fork|stale/);
  });
});

test('validly re-signed semantic tampering still fails parent and binding checks', async (t) => {
  await t.test('opinion parent link', (t) => {
    const h = makeFixture(t);
    const first = finding(h);
    opinion(h, first.claimId);
    const claims = readClaims(h);
    claims[1] = { ...claims[1]!, parentClaimId: `claim_${'f'.repeat(32)}` };
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /parent/);
  });
  await t.test('finding parent link', (t) => {
    const h = makeFixture(t);
    const first = finding(h);
    opinion(h, first.claimId);
    const claims = readClaims(h);
    claims[0] = { ...claims[0]!, parentClaimId: claims[1]!.claimId };
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /finding claim cannot have a parent/);
  });
  await t.test('run engagement and policy binding', (t) => {
    const h = makeFixture(t);
    finding(h);
    const claims = readClaims(h);
    claims[0] = { ...claims[0]!, engagementId: 'engagement_forged', policyGeneration: 99 };
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /run\/engagement\/policy|binding/);
  });
  await t.test('duplicate finding ID', (t) => {
    const h = makeFixture(t);
    const first = finding(h, 'first');
    finding(h, 'second');
    const claims = readClaims(h);
    claims[1] = { ...claims[1]!, findingId: first.findingId };
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /duplicate finding/);
  });
  await t.test('contradictory evidence snapshot count', (t) => {
    const h = makeFixture(t);
    finding(h);
    const claims = readClaims(h);
    claims[0] = { ...claims[0]!, evidenceReceiptCount: 0 };
    resignChain(h, claims);
    assert.throws(() => h.claims.readClaims(), /present in the evidence snapshot count/);
  });
});

test('stale policy invalidates both reads and appends', (t) => {
  const h = makeFixture(t);
  finding(h);
  const current = h.policy.current();
  h.policy.rotate({ ...current }, current.policyGeneration, current.policyDigest);
  assert.throws(() => h.claims.readClaims(), /stale|generation/);
  assert.throws(() => finding(h, 'stale'), /stale|generation/);
});

test('claim key, head, mode, and symlink tampering fail closed', async (t) => {
  await t.test('private key replacement', (t) => {
    const h = makeFixture(t);
    finding(h);
    const stored = readJson(h.claims.privateKeyPath);
    const pair = generateKeyPairSync('ed25519');
    writeJson(h.claims.privateKeyPath, {
      ...stored, privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    assert.throws(() => h.claims.readClaims(), /pair mismatch|key/);
  });
  await t.test('public key replacement', (t) => {
    const h = makeFixture(t);
    finding(h);
    const stored = readJson(h.claims.publicKeyPath);
    const pair = generateKeyPairSync('ed25519');
    writeJson(h.claims.publicKeyPath, {
      ...stored, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }),
    });
    assert.throws(() => h.claims.readClaims(), /pair mismatch|key/);
  });
  await t.test('head signature and binding', (t) => {
    const h = makeFixture(t);
    finding(h);
    const head = readJson(h.claimHeadPath);
    writeJson(h.claimHeadPath, { ...head, signature: '0'.repeat(128) });
    assert.throws(() => h.claims.readClaims(), /head signature/);
    writeJson(h.claimHeadPath, { ...head, engagementId: 'engagement_forged' });
    assert.throws(() => h.claims.readClaims(), /binding/);
  });
  await t.test('unsafe mode', (t) => {
    const h = makeFixture(t);
    finding(h);
    chmodSync(h.claims.privateKeyPath, 0o644);
    assert.throws(() => h.claims.readClaims(), /mode must be 0600/);
  });
  await t.test('symlink log', (t) => {
    const h = makeFixture(t);
    finding(h);
    renameSync(h.claims.path, `${h.claims.path}.real`);
    symlinkSync(`${h.claims.path}.real`, h.claims.path);
    assert.throws(() => h.claims.readClaims(), /symlink/);
  });
  await t.test('symlink head', (t) => {
    const h = makeFixture(t);
    finding(h);
    renameSync(h.claimHeadPath, `${h.claimHeadPath}.real`);
    symlinkSync(`${h.claimHeadPath}.real`, h.claimHeadPath);
    assert.throws(() => h.claims.readClaims(), /symlink/);
  });
});

test('the exact candidate evidence array must authenticate to the returned signed head', (t) => {
  const h = makeFixture(t);
  const verification = h.evidence.verify(NOW);
  assert.equal(verification.valid, true);
  assert.ok(verification.head);
  const originalVerify = h.evidence.verify.bind(h.evidence);
  const originalRead = h.evidence.readReceipts.bind(h.evidence);
  // Capture a genuine signed result first; only the subsequent candidate read is forged.
  h.evidence.verify = () => verification;
  h.evidence.readReceipts = () => [{ ...h.receipt, bodyPreview: 'forged-after-verify' }];
  assert.throws(() => finding(h), /receipt hash\/signature|snapshot/);
  h.evidence.verify = originalVerify;
  h.evidence.readReceipts = originalRead;
  assert.equal(finding(h).receiptIds[0], h.receipt.receiptId);
});

test('setup fails closed without dedicated keys, an external head, or genuine evidence', (t) => {
  const h = makeFixture(t, false);
  assert.throws(() => h.claims.readClaims(), /key is missing|provision/);
  assert.throws(() => new BlackboxClaimStore({
    operatorRoot: h.root, capability: h.capability, policyStore: h.policy,
    evidence: h.evidence, references: h.references, now: () => NOW,
  }), /trustedClaimHeadPath/);
  assert.throws(() => new BlackboxClaimStore({
    operatorRoot: h.root, capability: h.capability, policyStore: h.policy,
    evidence: h.evidence, references: h.references,
    trustedClaimHeadPath: join(h.root, 'inside-head.json'), now: () => NOW,
  }), /outside/);
});


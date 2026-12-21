import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  sha256,
  type EngagementSpec,
  type RunCapability,
  type SignedEvidenceHead,
} from '../src/security/blackbox/contract.js';
import { BlackboxPolicyStore, type PolicyInput } from '../src/security/blackbox/policyStore.js';
import { BlackboxEvidenceStore, type ObservationInput } from '../src/security/blackbox/evidence.js';
import { BlackboxClaimStore, type SignedClaimHead } from '../src/security/blackbox/claims.js';
import { BlackboxEvidenceReferences, receiptReferenceContext } from '../src/security/blackbox/references.js';
import {
  ExternalTrustAnchor,
  GLOBAL_POLICY_ANCHOR_RUN_ID,
  TRUST_ANCHOR_VERSION,
  digestExactHead,
  recoverTrustAnchor,
  recoveryTicketSigningPayload,
  trustAnchorGenesisTip,
  trustAnchorKeyId,
  type AnchorStreamHeadInput,
  type RecoveryTicket,
  type UnsignedRecoveryTicket,
} from '../src/security/blackbox/trustAnchor.js';

const NOW = 1_700_000_000_000;
const ENGAGEMENT_ID = 'engagement_trust_state';
const POLICY_DOMAIN = 'blackbox-policy-envelope-v1';
const CLAIM_HEAD_DOMAIN = 'blackbox-claim-head-v1';

interface RunFixture {
  capability: RunCapability;
  evidence: BlackboxEvidenceStore;
  claims: BlackboxClaimStore;
  references: BlackboxEvidenceReferences;
  evidenceHeadPath: string;
  claimHeadPath: string;
}

interface Fixture {
  base: string;
  workspaceRoot: string;
  operatorRoot: string;
  trustRoot: string;
  keyRoot: string;
  epochId: string;
  pinnedPublicKeyPem: string;
  sourcePublicKeys: Record<'policy' | 'evidence' | 'claim', string>;
  anchor: ExternalTrustAnchor;
  policy: BlackboxPolicyStore;
  spec: EngagementSpec;
  runs: RunFixture[];
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function publicPem(key: { export: (options: { type: 'spki'; format: 'pem' }) => string | Buffer }): string {
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

function privatePem(key: { export: (options: { type: 'pkcs8'; format: 'pem' }) => string | Buffer }): string {
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function sourcePublicKeys(root: string): Record<'policy' | 'evidence' | 'claim', string> {
  const keys = resolve(root, '.shadow', 'blackbox', 'keys');
  return {
    policy: readJson(join(keys, 'policy-signing-public.pem')).publicKey,
    evidence: readJson(join(keys, 'evidence-signing-public.json')).publicKey,
    claim: readJson(join(keys, 'claim-signing-public.json')).publicKey,
  };
}

function policyInput(root: string, head: string): PolicyInput {
  return {
    version: BLACKBOX_VERSION,
    engagementId: ENGAGEMENT_ID,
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
    trustedEvidenceHeadPath: head,
  } as unknown as PolicyInput;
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

function anchorOptions(f: Pick<Fixture, 'workspaceRoot' | 'operatorRoot' | 'trustRoot' | 'keyRoot' | 'epochId' | 'pinnedPublicKeyPem' | 'sourcePublicKeys'>, tip: string) {
  return {
    workspaceRoot: f.workspaceRoot,
    operatorRoot: f.operatorRoot,
    trustRoot: f.trustRoot,
    keyRoot: f.keyRoot,
    epochId: f.epochId,
    pinnedPublicKeyPem: f.pinnedPublicKeyPem,
    pinnedTipDigest: tip,
    sourcePublicKeys: f.sourcePublicKeys,
    now: () => NOW,
  };
}

function evidenceOptions(f: Fixture, run: RunFixture, headPath = run.evidenceHeadPath) {
  return {
    operatorRoot: f.operatorRoot,
    runId: run.capability.runId,
    engagementId: run.capability.engagementId,
    policyGeneration: run.capability.policyGeneration,
    policyDigest: run.capability.policyDigest,
    trustedHeadPath: headPath,
    trustAnchor: f.anchor,
    now: () => NOW,
  };
}

function openClaims(f: Fixture, run: RunFixture, headPath = run.claimHeadPath): BlackboxClaimStore {
  return new BlackboxClaimStore({
    operatorRoot: f.operatorRoot,
    capability: run.capability,
    policyStore: f.policy,
    evidence: run.evidence,
    references: run.references,
    trustedClaimHeadPath: headPath,
    trustAnchor: f.anchor,
    now: () => NOW,
  });
}

function provisionFixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-trust-state-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const keyRoot = join(base, 'key-custody');
  mkdirSync(workspaceRoot, { mode: 0o700 });
  mkdirSync(operatorRoot, { mode: 0o700 });
  mkdirSync(keyRoot, { mode: 0o700 });
  chmodSync(keyRoot, 0o700);

  BlackboxPolicyStore.provisionKeyCustody(operatorRoot);
  BlackboxEvidenceStore.provisionKeyCustody(operatorRoot);
  BlackboxClaimStore.provisionKeyCustody(operatorRoot);
  const anchorKey = generateKeyPairSync('ed25519');
  const pinnedPublicKeyPem = publicPem(anchorKey.publicKey);
  writeFileSync(join(keyRoot, 'trust-anchor-private.pem'), privatePem(anchorKey.privateKey), { mode: 0o600 });
  const epochId = sha256(canonicalJson({ testEpoch: base }));
  const identity = {
    base,
    workspaceRoot,
    operatorRoot,
    trustRoot: join(base, 'trust'),
    keyRoot,
    epochId,
    pinnedPublicKeyPem,
    sourcePublicKeys: sourcePublicKeys(operatorRoot),
  };
  const anchor = new ExternalTrustAnchor(anchorOptions(identity, trustAnchorGenesisTip(epochId)));
  const policy = new BlackboxPolicyStore(operatorRoot, { trustAnchor: anchor });
  const evidenceHeadPath = join(base, 'heads', 'evidence-0.json');
  const claimHeadPath = join(base, 'heads', 'claim-0.json');
  const spec = policy.create(policyInput(operatorRoot, evidenceHeadPath));
  const capability = policy.issueCapability({ engagementId: ENGAGEMENT_ID, maxDepth: 0, ttlMs: 60_000, now: NOW });
  const evidence = new BlackboxEvidenceStore(evidenceOptions({ ...identity, anchor, policy, spec, runs: [] }, {
    capability,
    evidenceHeadPath,
  } as RunFixture));
  const references = new BlackboxEvidenceReferences(capability);
  const run = { capability, evidence, references, evidenceHeadPath, claimHeadPath } as RunFixture;
  const claims = openClaims({ ...identity, anchor, policy, spec, runs: [run] }, run);
  run.claims = claims;
  evidence.provisionKeys();
  claims.provisionKeys();
  return { ...identity, anchor, policy, spec, runs: [run] };
}

function submitFinding(run: RunFixture, index = 0) {
  const receipt = run.evidence.appendObservation(observation(index), NOW);
  const evidence = run.evidence.verifySnapshot(NOW);
  const reference = run.references.issue(receipt, receiptReferenceContext('worker', receipt));
  const claim = run.claims.submit({
    capability: run.capability,
    role: 'worker',
    kind: 'finding_claim',
    title: `Possible IDOR ${index}`,
    description: 'model assertion, not an observation',
    evidenceRefs: [reference],
  });
  return { receipt, evidence, claim };
}

function suppressPublication(anchor: ExternalTrustAnchor, predicate: (input: AnchorStreamHeadInput) => boolean): () => void {
  const original = anchor.publishStreamHead;
  anchor.publishStreamHead = (input: AnchorStreamHeadInput) => {
    if (predicate(input)) return undefined as never;
    return original.call(anchor, input);
  };
  return () => { anchor.publishStreamHead = original; };
}

function ordinaryAnchor(f: Fixture, name: string): ExternalTrustAnchor {
  const epochId = sha256(`ordinary-${name}-${f.base}`);
  return new ExternalTrustAnchor(anchorOptions({
    ...f,
    trustRoot: join(f.base, `${name}-trust`),
    epochId,
  }, trustAnchorGenesisTip(epochId)));
}

function optionalBytes(path: string): Buffer | null {
  return existsSync(path) ? readFileSync(path) : null;
}

function restoreBytes(path: string, bytes: Buffer | null): void {
  if (bytes === null) {
    if (existsSync(path)) unlinkSync(path);
  } else {
    writeFileSync(path, bytes, { mode: 0o600 });
  }
}

interface EvidenceTrustState {
  pinnedKeyId?: string;
  trustedHead?: SignedEvidenceHead;
  trustAnchor?: ExternalTrustAnchor;
}

function evidenceTrust(store: BlackboxEvidenceStore) {
  const state = store as unknown as EvidenceTrustState;
  return {
    pinnedKeyId: state.pinnedKeyId,
    trustedHead: state.trustedHead,
    trustAnchor: state.trustAnchor,
  };
}

interface PolicyTrustState {
  observedGeneration?: number;
  observedDigest?: string;
  pinnedKeyId?: string;
  revoked: boolean;
}

function policyTrust(store: BlackboxPolicyStore) {
  const state = store as unknown as PolicyTrustState;
  return {
    observedGeneration: state.observedGeneration,
    observedDigest: state.observedDigest,
    pinnedKeyId: state.pinnedKeyId,
    revoked: state.revoked,
  };
}

function currentTip(f: Fixture): string {
  const current = f.anchor.current();
  assert.ok(current);
  return current.recordDigest;
}

function recoverAll(f: Fixture): ExternalTrustAnchor {
  const recoveryKey = generateKeyPairSync('ed25519');
  const newAnchorKey = generateKeyPairSync('ed25519');
  const newTrustRoot = join(f.base, 'recovered-trust');
  const newKeyRoot = join(f.base, 'recovered-key-custody');
  mkdirSync(newKeyRoot, { mode: 0o700 });
  chmodSync(newKeyRoot, 0o700);
  writeFileSync(join(newKeyRoot, 'trust-anchor-private.pem'), privatePem(newAnchorKey.privateKey), { mode: 0o600 });
  const newEpochId = sha256(`signed-recovery-${f.base}`);
  const policyHead = readJson(f.policy.policyPath);
  const evidenceHead = readJson(f.runs[0]!.evidenceHeadPath) as SignedEvidenceHead;
  const claimHead = readJson(f.runs[0]!.claimHeadPath) as SignedClaimHead;
  const unsigned: UnsignedRecoveryTicket = {
    version: TRUST_ANCHOR_VERSION,
    action: 'new-epoch',
    workspaceRoot: f.workspaceRoot,
    operatorRoot: f.operatorRoot,
    previousTrustRoot: f.trustRoot,
    previousEpochId: f.epochId,
    previousTipDigest: currentTip(f),
    previousAnchorPublicKeyId: trustAnchorKeyId(f.pinnedPublicKeyPem),
    newTrustRoot,
    newKeyRoot,
    newEpochId,
    newAnchorPublicKeyId: trustAnchorKeyId(publicPem(newAnchorKey.publicKey)),
    recoveryPublicKeyId: trustAnchorKeyId(publicPem(recoveryKey.publicKey)),
    sourcePublicKeyIds: {
      policy: trustAnchorKeyId(f.sourcePublicKeys.policy),
      evidence: trustAnchorKeyId(f.sourcePublicKeys.evidence),
      claim: trustAnchorKeyId(f.sourcePublicKeys.claim),
    },
    recoveredHeads: [
      {
        kind: 'policy', runId: GLOBAL_POLICY_ANCHOR_RUN_ID, engagementId: ENGAGEMENT_ID,
        exactHeadDigest: digestExactHead('policy', policyHead),
      },
      {
        kind: 'evidence', runId: evidenceHead.runId, engagementId: ENGAGEMENT_ID,
        exactHeadDigest: digestExactHead('evidence', evidenceHead),
      },
      {
        kind: 'claim', runId: claimHead.runId, engagementId: claimHead.engagementId,
        exactHeadDigest: digestExactHead('claim', claimHead),
      },
    ],
    nonce: sha256(`recovery-nonce-${f.base}`),
    issuedAt: NOW,
    expiresAt: NOW + 1000,
  };
  const ticket: RecoveryTicket = {
    ...unsigned,
    signature: cryptoSign(null, Buffer.from(recoveryTicketSigningPayload(unsigned)), recoveryKey.privateKey).toString('hex'),
  };
  const recovered = recoverTrustAnchor({
    workspaceRoot: f.workspaceRoot,
    operatorRoot: f.operatorRoot,
    trustRoot: newTrustRoot,
    keyRoot: newKeyRoot,
    previousTrustRoot: f.trustRoot,
    previousEpochId: f.epochId,
    previousTipDigest: currentTip(f),
    previousAnchorPublicKeyPem: f.pinnedPublicKeyPem,
    recoveryPublicKeyPem: publicPem(recoveryKey.publicKey),
    pinnedPublicKeyPem: publicPem(newAnchorKey.publicKey),
    sourcePublicKeys: f.sourcePublicKeys,
    ticket,
    now: () => NOW,
  });
  f.policy.recoverWithTrustAnchor(recovered);
  f.runs[0]!.evidence.recoverWithTrustAnchor(recovered, NOW);
  f.runs[0]!.claims.recoverWithTrustAnchor(recovered, NOW);
  return recovered;
}

test('evidence rejection and recovery pre-reads do not poison later reads or signed recovery', (t) => {
  const f = provisionFixture(t);
  const run = f.runs[0]!;
  const genesis = run.evidence.verifySnapshot(NOW);
  const headBytes = optionalBytes(run.evidenceHeadPath);
  const receiptBytes = optionalBytes(run.evidence.receiptsPath);
  const before = evidenceTrust(run.evidence);
  const restorePublish = suppressPublication(f.anchor, (input) => input.kind === 'evidence' && input.headSequence === 0);
  assert.throws(() => run.evidence.appendObservation(observation(0), NOW), /current stream tip/);
  restorePublish();
  assert.deepEqual(evidenceTrust(run.evidence), before);

  const ordinary = ordinaryAnchor(f, 'evidence-ordinary');
  assert.throws(() => run.evidence.recoverWithTrustAnchor(ordinary, NOW), /signed recovery/);
  assert.deepEqual(evidenceTrust(run.evidence), before);

  restoreBytes(run.evidenceHeadPath, headBytes);
  restoreBytes(run.evidence.receiptsPath, receiptBytes);
  assert.deepEqual(run.evidence.verifySnapshot(NOW), genesis);
  const recovered = recoverAll(f);
  assert.equal(recovered.streamTip('evidence', run.capability.runId, ENGAGEMENT_ID)?.record.headSequence, -1);
  assert.deepEqual(run.evidence.verifySnapshot(NOW), genesis);
});

test('a stale evidence candidate leaves a fresh instance unchanged and restorable', (t) => {
  const f = provisionFixture(t);
  const run = f.runs[0]!;
  const genesisHead = optionalBytes(run.evidenceHeadPath);
  const genesisReceipts = optionalBytes(run.evidence.receiptsPath);
  run.evidence.appendObservation(observation(0), NOW);
  const current = run.evidence.verifySnapshot(NOW);
  const currentHead = optionalBytes(run.evidenceHeadPath);
  const currentReceipts = optionalBytes(run.evidence.receiptsPath);
  restoreBytes(run.evidenceHeadPath, genesisHead);
  restoreBytes(run.evidence.receiptsPath, genesisReceipts);

  const fresh = new BlackboxEvidenceStore(evidenceOptions(f, run));
  assert.throws(() => fresh.verifySnapshot(NOW), /current stream tip/);
  assert.deepEqual(evidenceTrust(fresh), { pinnedKeyId: undefined, trustedHead: undefined, trustAnchor: f.anchor });
  restoreBytes(run.evidenceHeadPath, currentHead);
  restoreBytes(run.evidence.receiptsPath, currentReceipts);
  assert.deepEqual(fresh.verifySnapshot(NOW), current);
});

test('a wrong-key evidence candidate does not pin or trust the replacement key', (t) => {
  const f = provisionFixture(t);
  const run = f.runs[0]!;
  const originalHead = optionalBytes(run.evidenceHeadPath);
  const originalPrivate = optionalBytes(run.evidence.privateKeyPath);
  const originalPublic = optionalBytes(run.evidence.publicKeyPath);
  const replacement = generateKeyPairSync('ed25519');
  const publicKey = publicPem(replacement.publicKey);
  const id = trustAnchorKeyId(publicKey);
  writeJson(run.evidence.privateKeyPath, {
    namespace: 'evidence-signing', publicKeyId: id,
    privateKey: privatePem(replacement.privateKey), publicKey,
  });
  writeJson(run.evidence.publicKeyPath, { namespace: 'evidence-signing', publicKeyId: id, publicKey });
  const head = readJson(run.evidenceHeadPath) as SignedEvidenceHead;
  const { signature: _signature, ...unsigned } = head;
  const resigned = {
    ...unsigned,
    publicKeyId: id,
    signature: '',
  };
  const payload = { ...resigned };
  delete (payload as Partial<SignedEvidenceHead>).signature;
  resigned.signature = cryptoSign(null, Buffer.from(canonicalJson(payload)), replacement.privateKey).toString('hex');
  writeJson(run.evidenceHeadPath, resigned);

  const fresh = new BlackboxEvidenceStore(evidenceOptions(f, run));
  assert.throws(() => fresh.verifySnapshot(NOW), /source key mismatch|current stream tip/);
  assert.deepEqual(evidenceTrust(fresh), { pinnedKeyId: undefined, trustedHead: undefined, trustAnchor: f.anchor });
  restoreBytes(run.evidenceHeadPath, originalHead);
  restoreBytes(run.evidence.privateKeyPath, originalPrivate);
  restoreBytes(run.evidence.publicKeyPath, originalPublic);
  assert.equal(fresh.verifySnapshot(NOW).head.sequence, -1);
});

test('policy rotation and recovery rejection leave observed generation, digest, and key unchanged', (t) => {
  const f = provisionFixture(t);
  const original = optionalBytes(f.policy.policyPath);
  const before = policyTrust(f.policy);
  const restorePublish = suppressPublication(f.anchor, (input) => input.kind === 'policy' && input.headSequence === 1);
  assert.throws(() => f.policy.rotate(policyInput(f.operatorRoot, f.runs[0]!.evidenceHeadPath), 0, f.spec.policyDigest), /current stream tip/);
  restorePublish();
  assert.deepEqual(policyTrust(f.policy), before);

  const ordinary = ordinaryAnchor(f, 'policy-ordinary');
  assert.throws(() => f.policy.recoverWithTrustAnchor(ordinary), /signed recovery/);
  assert.deepEqual(policyTrust(f.policy), before);
  restoreBytes(f.policy.policyPath, original);
  assert.deepEqual(f.policy.current(), f.spec);
  const recovered = recoverAll(f);
  assert.equal(recovered.streamTip('policy', GLOBAL_POLICY_ANCHOR_RUN_ID, ENGAGEMENT_ID)?.record.headSequence, 0);
  assert.deepEqual(f.policy.current(), f.spec);
});

test('a same-generation policy fork does not commit on a fresh instance', (t) => {
  const f = provisionFixture(t);
  const original = optionalBytes(f.policy.policyPath);
  const envelope = readJson(f.policy.policyPath);
  envelope.spec.maxRequests += 1;
  envelope.spec.policyDigest = sha256(canonicalJson({ ...envelope.spec, policyDigest: '' }));
  const { signature: _signature, ...unsigned } = envelope;
  const privateKey = createPrivateKey(readJson(f.policy.privateKeyPath).privateKey);
  envelope.signature = cryptoSign(null, Buffer.from(canonicalJson({ domain: POLICY_DOMAIN, payload: unsigned })), privateKey).toString('hex');
  writeJson(f.policy.policyPath, envelope);

  const fresh = new BlackboxPolicyStore(f.operatorRoot, { trustAnchor: f.anchor });
  assert.throws(() => fresh.current(), /current stream tip/);
  assert.deepEqual(policyTrust(fresh), {
    observedGeneration: undefined, observedDigest: undefined, pinnedKeyId: undefined, revoked: false,
  });
  restoreBytes(f.policy.policyPath, original);
  assert.deepEqual(fresh.current(), f.spec);
});

test('a wrong-key policy candidate does not commit on a fresh instance', (t) => {
  const f = provisionFixture(t);
  const originalEnvelope = optionalBytes(f.policy.policyPath);
  const originalPrivate = optionalBytes(f.policy.privateKeyPath);
  const originalPublic = optionalBytes(f.policy.publicKeyPath);
  const replacement = generateKeyPairSync('ed25519');
  const publicKey = publicPem(replacement.publicKey);
  const id = trustAnchorKeyId(publicKey);
  writeJson(f.policy.privateKeyPath, { namespace: 'policy-signing', privateKey: privatePem(replacement.privateKey) });
  writeJson(f.policy.publicKeyPath, { namespace: 'policy-signing', publicKeyId: id, publicKey });
  const envelope = readJson(f.policy.policyPath);
  const { signature: _signature, ...unsigned } = envelope;
  unsigned.publicKeyId = id;
  envelope.publicKeyId = id;
  envelope.signature = cryptoSign(null, Buffer.from(canonicalJson({ domain: POLICY_DOMAIN, payload: unsigned })), replacement.privateKey).toString('hex');
  writeJson(f.policy.policyPath, envelope);

  const fresh = new BlackboxPolicyStore(f.operatorRoot, { trustAnchor: f.anchor });
  assert.throws(() => fresh.current(), /source key mismatch|current stream tip/);
  assert.deepEqual(policyTrust(fresh), {
    observedGeneration: undefined, observedDigest: undefined, pinnedKeyId: undefined, revoked: false,
  });
  restoreBytes(f.policy.policyPath, originalEnvelope);
  restoreBytes(f.policy.privateKeyPath, originalPrivate);
  restoreBytes(f.policy.publicKeyPath, originalPublic);
  assert.deepEqual(fresh.current(), f.spec);
});

test('claim rejection cannot poison a second instance or signed recovery pre-reads', (t) => {
  const f = provisionFixture(t);
  const run = f.runs[0]!;
  const baseline = submitFinding(run, 0);
  const headBytes = optionalBytes(run.claimHeadPath);
  const claimBytes = optionalBytes(run.claims.path);
  const second = openClaims(f, run);
  const restorePublish = suppressPublication(f.anchor, (input) => input.kind === 'claim' && input.headSequence === 1);
  assert.throws(() => submitFinding(run, 1), /current stream tip/);
  restorePublish();

  const ordinary = ordinaryAnchor(f, 'claim-ordinary');
  assert.throws(() => second.recoverWithTrustAnchor(ordinary, NOW), /signed recovery/);
  restoreBytes(run.claimHeadPath, headBytes);
  restoreBytes(run.claims.path, claimBytes);
  assert.deepEqual(second.readClaims(), [baseline.claim]);
  assert.deepEqual(run.claims.readClaims(), [baseline.claim]);

  const reference = run.references.issue(baseline.receipt, receiptReferenceContext('worker', baseline.receipt));
  const later = run.claims.submit({
    capability: run.capability,
    role: 'worker',
    kind: 'finding_claim',
    title: 'valid after rejection',
    description: 'the rejected candidate did not advance the process-wide head',
    evidenceRefs: [reference],
  });
  assert.equal(later.sequence, 1);
  assert.deepEqual(second.readClaims(), [baseline.claim, later]);
  recoverAll(f);
  assert.deepEqual(run.claims.readClaims(), [baseline.claim, later]);
});

test('a wrong-key claim candidate does not poison a fresh process-map key', (t) => {
  const f = provisionFixture(t);
  const run = f.runs[0]!;
  const alternateHeadPath = join(f.base, 'heads', 'claim-wrong-key.json');
  const originalHead = optionalBytes(run.claimHeadPath);
  const originalPrivate = optionalBytes(run.claims.privateKeyPath);
  const originalPublic = optionalBytes(run.claims.publicKeyPath);
  restoreBytes(alternateHeadPath, originalHead);
  const replacement = generateKeyPairSync('ed25519');
  const publicKey = publicPem(replacement.publicKey);
  const id = trustAnchorKeyId(publicKey);
  writeJson(run.claims.privateKeyPath, {
    namespace: 'claim-signing', publicKeyId: id,
    privateKey: privatePem(replacement.privateKey), publicKey,
  });
  writeJson(run.claims.publicKeyPath, { namespace: 'claim-signing', publicKeyId: id, publicKey });
  const head = readJson(alternateHeadPath) as SignedClaimHead;
  const { signature: _signature, ...unsigned } = head;
  const resigned = { ...unsigned, publicKeyId: id, signature: '' };
  const payload = { ...resigned };
  delete (payload as Partial<SignedClaimHead>).signature;
  resigned.signature = cryptoSign(null, Buffer.from(canonicalJson({ domain: CLAIM_HEAD_DOMAIN, payload })), replacement.privateKey).toString('hex');
  writeJson(alternateHeadPath, resigned);

  const fresh = openClaims(f, run, alternateHeadPath);
  assert.throws(() => fresh.readClaims(), /source key mismatch|current stream tip/);
  restoreBytes(alternateHeadPath, originalHead);
  restoreBytes(run.claims.privateKeyPath, originalPrivate);
  restoreBytes(run.claims.publicKeyPath, originalPublic);
  assert.deepEqual(fresh.readClaims(), []);
});

test('standalone capability rejection cannot pin a replacement policy key', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-trust-state-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'operator');
  const head = join(base, 'trusted', 'evidence.json');
  const store = new BlackboxPolicyStore(root);
  const spec = store.create(policyInput(root, head));
  const capability = store.issueCapability({ engagementId: ENGAGEMENT_ID, maxDepth: 0, now: NOW });
  const originalEnvelope = optionalBytes(store.policyPath);
  const originalPrivate = optionalBytes(store.privateKeyPath);
  const originalPublic = optionalBytes(store.publicKeyPath);
  const replacement = generateKeyPairSync('ed25519');
  const publicKey = publicPem(replacement.publicKey);
  const id = trustAnchorKeyId(publicKey);
  writeJson(store.privateKeyPath, { namespace: 'policy-signing', privateKey: privatePem(replacement.privateKey) });
  writeJson(store.publicKeyPath, { namespace: 'policy-signing', publicKeyId: id, publicKey });
  const envelope = readJson(store.policyPath);
  const { signature: _signature, ...unsigned } = envelope;
  unsigned.publicKeyId = id;
  envelope.publicKeyId = id;
  envelope.signature = cryptoSign(
    null,
    Buffer.from(canonicalJson({ domain: POLICY_DOMAIN, payload: unsigned })),
    replacement.privateKey,
  ).toString('hex');
  writeJson(store.policyPath, envelope);

  const fresh = new BlackboxPolicyStore(root);
  assert.throws(() => fresh.authorize(capability, NOW), /stale|bound to another policy/);
  assert.throws(() => fresh.issueCapability({ engagementId: 'wrong', maxDepth: 0, now: NOW }), /does not match/);
  assert.deepEqual(policyTrust(fresh), {
    observedGeneration: undefined, observedDigest: undefined, pinnedKeyId: undefined, revoked: false,
  });
  restoreBytes(store.policyPath, originalEnvelope);
  restoreBytes(store.privateKeyPath, originalPrivate);
  restoreBytes(store.publicKeyPath, originalPublic);
  assert.deepEqual(fresh.authorize(capability, NOW), spec);
});

test('exact authorized recovery heads can resume without republication', (t) => {
  const f = provisionFixture(t);
  const submitted = submitFinding(f.runs[0]!, 0);
  const recovered = recoverAll(f);
  assert.deepEqual(f.policy.recoverWithTrustAnchor(recovered), f.spec);
  assert.deepEqual(f.runs[0]!.evidence.recoverWithTrustAnchor(recovered, NOW), submitted.evidence);
  assert.deepEqual(f.runs[0]!.claims.recoverWithTrustAnchor(recovered, NOW).claims, [submitted.claim]);
});

test('durable tip-pin handoff covers every store and propagates uncertain CAS', (t) => {
  const f = provisionFixture(t);
  const run = f.runs[0]!;
  let tip = currentTip(f);
  const tipPin = {
    current: () => tip,
    compareAndSet: (expectedGlobalOldTip: string, newRecordDigest: string) => {
      assert.equal(expectedGlobalOldTip, tip);
      tip = newRecordDigest;
      return { expectedGlobalOldTip, newRecordDigest };
    },
  };
  assert.throws(() => new BlackboxPolicyStore(f.operatorRoot, { tipPin }), /requires a trust anchor/);
  const policy = new BlackboxPolicyStore(f.operatorRoot, { trustAnchor: f.anchor, tipPin });
  policy.assertTrustConfiguration(f.anchor, tipPin);
  assert.throws(() => policy.assertTrustConfiguration(f.anchor, { ...tipPin }), /not bound/);
  const evidence = new BlackboxEvidenceStore({ ...evidenceOptions(f, run), tipPin });
  const receipt = evidence.appendObservation(observation(0), NOW);
  assert.equal(tip, currentTip(f));
  const claims = new BlackboxClaimStore({
    operatorRoot: f.operatorRoot,
    capability: run.capability,
    policyStore: policy,
    evidence,
    references: run.references,
    trustedClaimHeadPath: run.claimHeadPath,
    trustAnchor: f.anchor,
    tipPin,
    now: () => NOW,
  });
  const reference = run.references.issue(receipt, receiptReferenceContext('worker', receipt));
  const claim = claims.submit({
    capability: run.capability,
    role: 'worker',
    kind: 'finding_claim',
    title: 'durable publication',
    description: 'every final head uses the host-owned synchronous tip pin',
    evidenceRefs: [reference],
  });
  assert.equal(claim.sequence, 0);
  assert.equal(tip, currentTip(f));

  const uncertainPin = {
    current: () => tip,
    compareAndSet: () => { throw new Error('injected uncertain CAS'); },
  };
  const uncertain = new BlackboxEvidenceStore({ ...evidenceOptions(f, run), tipPin: uncertainPin });
  let committedTip = '';
  assert.throws(
    () => uncertain.appendObservation(observation(1), NOW),
    (error: unknown) => {
      if (!(error instanceof Error)) return false;
      assert.equal(error.name, 'DurableTipPinHandoffError');
      assert.equal((error as Error & { anchorCommitted?: boolean }).anchorCommitted, true);
      committedTip = (error as Error & { newRecordDigest?: string }).newRecordDigest ?? '';
      return true;
    },
  );

  // The old anchor is intentionally latched after an uncertain handoff. Explicit
  // reconciliation requires a fresh anchor pinned to the committed record and a
  // fresh store; reusing either old object must not silently clear the latch.
  assert.match(committedTip, /^[a-f0-9]{64}$/);
  assert.throws(() => currentTip(f), /durable external tip-pin outcome is unknown/);
  tip = committedTip;
  const reconciledAnchor = new ExternalTrustAnchor(anchorOptions(f, tip));
  const reconciledPolicy = new BlackboxPolicyStore(f.operatorRoot, { trustAnchor: reconciledAnchor, tipPin });
  const rotated = reconciledPolicy.rotate(policyInput(f.operatorRoot, run.evidenceHeadPath), 0, f.spec.policyDigest);
  assert.equal(rotated.policyGeneration, 1);
  assert.equal(tip, reconciledAnchor.current()?.recordDigest);
});

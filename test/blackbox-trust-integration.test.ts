import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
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
  verifyAnchorChain,
  type AnchorStreamHeadInput,
  type RecoveryTicket,
  type UnsignedRecoveryTicket,
} from '../src/security/blackbox/trustAnchor.js';

const NOW = 1_700_000_000_000;
const ENGAGEMENT_ID = 'engagement_trust_integration';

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

function anchorOptions(f: Pick<Fixture, 'base' | 'workspaceRoot' | 'operatorRoot' | 'trustRoot' | 'keyRoot' | 'epochId' | 'pinnedPublicKeyPem' | 'sourcePublicKeys'>, tip: string) {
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

function openFixture(base: string, tip: string, runCount: number): Fixture {
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key-custody');
  const epochId = sha256(canonicalJson({ testEpoch: base }));
  const pinnedPublicKeyPem = readFileSync(join(base, 'anchor-public.pem'), 'utf8');
  const identity = {
    base, workspaceRoot, operatorRoot, trustRoot, keyRoot, epochId, pinnedPublicKeyPem,
    sourcePublicKeys: readJson(join(base, 'source-public-keys.json')),
  };
  const anchor = new ExternalTrustAnchor(anchorOptions(identity, tip));
  const policy = new BlackboxPolicyStore(operatorRoot, { trustAnchor: anchor });
  const spec = policy.current();
  const capabilities = readJson(join(base, 'capabilities.json')) as RunCapability[];
  const runs = capabilities.slice(0, runCount).map((capability, index): RunFixture => {
    const evidenceHeadPath = join(base, 'heads', `evidence-${index}.json`);
    const claimHeadPath = join(base, 'heads', `claim-${index}.json`);
    const evidence = new BlackboxEvidenceStore({
      operatorRoot,
      runId: capability.runId,
      engagementId: capability.engagementId,
      policyGeneration: capability.policyGeneration,
      policyDigest: capability.policyDigest,
      trustedHeadPath: evidenceHeadPath,
      trustAnchor: anchor,
      now: () => NOW,
    });
    const references = new BlackboxEvidenceReferences(capability);
    const claims = new BlackboxClaimStore({
      operatorRoot,
      capability,
      policyStore: policy,
      evidence,
      references,
      trustedClaimHeadPath: claimHeadPath,
      trustAnchor: anchor,
      now: () => NOW,
    });
    return { capability, evidence, claims, references, evidenceHeadPath, claimHeadPath };
  });
  return { ...identity, anchor, policy, spec, runs };
}

function provisionFixture(t: TestContext, runCount = 1): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-trust-integration-test-')));
  writeFileSync(join(base, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const keyRoot = join(base, 'key-custody');
  mkdirSync(workspaceRoot, { mode: 0o700 });
  mkdirSync(operatorRoot, { mode: 0o700 });
  mkdirSync(keyRoot, { mode: 0o700 });
  chmodSync(keyRoot, 0o700);

  // Production order: dedicated source custody first, then external public-key pins.
  BlackboxPolicyStore.provisionKeyCustody(operatorRoot);
  BlackboxEvidenceStore.provisionKeyCustody(operatorRoot);
  BlackboxClaimStore.provisionKeyCustody(operatorRoot);
  const anchorKey = generateKeyPairSync('ed25519');
  const pinnedPublicKeyPem = publicPem(anchorKey.publicKey);
  writeFileSync(join(keyRoot, 'trust-anchor-private.pem'), privatePem(anchorKey.privateKey), { mode: 0o600 });
  writeFileSync(join(base, 'anchor-public.pem'), pinnedPublicKeyPem, { mode: 0o600 });
  const epochId = sha256(canonicalJson({ testEpoch: base }));
  const identity = {
    base, workspaceRoot, operatorRoot, trustRoot: join(base, 'trust'), keyRoot, epochId,
    pinnedPublicKeyPem, sourcePublicKeys: sourcePublicKeys(operatorRoot),
  };
  writeJson(join(base, 'source-public-keys.json'), identity.sourcePublicKeys);
  const anchor = new ExternalTrustAnchor(anchorOptions(identity, trustAnchorGenesisTip(epochId)));
  const policy = new BlackboxPolicyStore(operatorRoot, { trustAnchor: anchor });
  const firstHead = join(base, 'heads', 'evidence-0.json');
  const spec = policy.create(policyInput(operatorRoot, firstHead));
  const capabilities: RunCapability[] = [];
  const runs: RunFixture[] = [];
  for (let index = 0; index < runCount; index++) {
    const capability = policy.issueCapability({ engagementId: ENGAGEMENT_ID, maxDepth: 0, ttlMs: 60_000, now: NOW });
    capabilities.push(capability);
    const evidenceHeadPath = join(base, 'heads', `evidence-${index}.json`);
    const claimHeadPath = join(base, 'heads', `claim-${index}.json`);
    const evidence = new BlackboxEvidenceStore({
      operatorRoot,
      runId: capability.runId,
      engagementId: capability.engagementId,
      policyGeneration: capability.policyGeneration,
      policyDigest: capability.policyDigest,
      trustedHeadPath: evidenceHeadPath,
      trustAnchor: anchor,
      now: () => NOW,
    });
    const references = new BlackboxEvidenceReferences(capability);
    const claims = new BlackboxClaimStore({
      operatorRoot,
      capability,
      policyStore: policy,
      evidence,
      references,
      trustedClaimHeadPath: claimHeadPath,
      trustAnchor: anchor,
      now: () => NOW,
    });
    evidence.provisionKeys();
    claims.provisionKeys();
    runs.push({ capability, evidence, claims, references, evidenceHeadPath, claimHeadPath });
  }
  writeJson(join(base, 'capabilities.json'), capabilities);
  return { ...identity, anchor, policy, spec, runs };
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

function currentTip(f: Fixture): string {
  const current = f.anchor.current();
  assert.ok(current);
  return current.recordDigest;
}

function registerTests(): void {
  test('concurrent runs retain stream-specific historical verification and exact snapshots', (t) => {
    const f = provisionFixture(t, 2);
    const genesis = f.runs[0]!.evidence.verifySnapshot(NOW);
    const first = submitFinding(f.runs[0]!, 0);
    assert.equal(first.claim.evidenceHeadDigest, digestExactHead('evidence', first.evidence.head));
    assert.equal(genesis.head.sequence, -1);
    assert.equal(genesis.receipts.length, 0);
    assert.equal(first.evidence.receipts.length, 1);

    // Advance the global tip through the other run's evidence and claim streams.
    submitFinding(f.runs[1]!, 1);
    const tip = currentTip(f);
    const restarted = openFixture(f.base, tip, 2);
    const historical = restarted.runs[0]!.evidence.verifySnapshot(NOW);
    assert.deepEqual(historical, first.evidence);
    assert.deepEqual(restarted.runs[0]!.claims.readClaims(), [first.claim]);
    assert.deepEqual(restarted.policy.current(), f.spec);

    const policyTip = restarted.anchor.streamTip('policy', GLOBAL_POLICY_ANCHOR_RUN_ID, ENGAGEMENT_ID);
    const evidenceTip = restarted.anchor.streamTip('evidence', f.runs[0]!.capability.runId, ENGAGEMENT_ID);
    const claimTip = restarted.anchor.streamTip('claim', f.runs[0]!.capability.runId, ENGAGEMENT_ID);
    assert.equal(policyTip?.record.headSequence, 0);
    assert.equal(evidenceTip?.record.exactHeadDigest, digestExactHead('evidence', first.evidence.head));
    assert.equal(claimTip?.record.exactHeadDigest, digestExactHead('claim', readJson(f.runs[0]!.claimHeadPath)));
    assert.notEqual(evidenceTip?.record.runId, restarted.runs[1]!.capability.runId);
  });

  test('restart detects source rollback, valid same-generation rewrite, and pinned source-key substitution', async (t) => {
    await t.test('complete older evidence snapshot cannot roll back a newer stream tip', (t) => {
      const f = provisionFixture(t);
      submitFinding(f.runs[0]!, 0);
      const oldHead = readFileSync(f.runs[0]!.evidenceHeadPath);
      const oldReceipts = readFileSync(f.runs[0]!.evidence.receiptsPath);
      f.runs[0]!.evidence.appendObservation(observation(1), NOW);
      const tip = currentTip(f);
      writeFileSync(f.runs[0]!.evidenceHeadPath, oldHead);
      writeFileSync(f.runs[0]!.evidence.receiptsPath, oldReceipts);
      const restarted = openFixture(f.base, tip, 1);
      assert.throws(() => restarted.runs[0]!.evidence.verifySnapshot(NOW), /current stream tip|stale|completeness/);
    });

    await t.test('correctly re-signed same-generation policy rewrite is not the authenticated head', (t) => {
      const f = provisionFixture(t);
      const tip = currentTip(f);
      const envelope = readJson(f.policy.policyPath);
      envelope.spec.maxRequests += 1;
      envelope.spec.policyDigest = sha256(canonicalJson({ ...envelope.spec, policyDigest: '' }));
      const { signature: _signature, ...unsigned } = envelope;
      const privateKey = createPrivateKey(readJson(f.policy.privateKeyPath).privateKey);
      envelope.signature = cryptoSign(null, Buffer.from(canonicalJson({
        domain: 'blackbox-policy-envelope-v1', payload: unsigned,
      })), privateKey).toString('hex');
      writeJson(f.policy.policyPath, envelope);
      assert.throws(() => openFixture(f.base, tip, 1), /current stream tip|binding|digest|signature/);
    });

    await t.test('a fully matched replacement source key and re-signed head still fail the external pin', (t) => {
      const f = provisionFixture(t);
      const tip = currentTip(f);
      const replacement = generateKeyPairSync('ed25519');
      const publicKey = publicPem(replacement.publicKey);
      const id = trustAnchorKeyId(publicKey);
      writeJson(f.runs[0]!.evidence.privateKeyPath, {
        namespace: 'evidence-signing', publicKeyId: id,
        privateKey: privatePem(replacement.privateKey), publicKey,
      });
      writeJson(f.runs[0]!.evidence.publicKeyPath, {
        namespace: 'evidence-signing', publicKeyId: id, publicKey,
      });
      const head = readJson(f.runs[0]!.evidenceHeadPath) as SignedEvidenceHead;
      const unsigned = { ...head, publicKeyId: id } as Omit<SignedEvidenceHead, 'signature'> & { signature?: string };
      delete unsigned.signature;
      const resigned = {
        ...unsigned,
        signature: cryptoSign(null, Buffer.from(canonicalJson(unsigned)), replacement.privateKey).toString('hex'),
      };
      writeJson(f.runs[0]!.evidenceHeadPath, resigned);
      const restarted = openFixture(f.base, tip, 1);
      assert.throws(() => restarted.runs[0]!.evidence.verifySnapshot(NOW), /source key mismatch|identity mismatch|current stream tip/);
    });
  });

  test('a real crash after source-head replacement but before anchor commit fails closed on restart', (t) => {
    const f = provisionFixture(t);
    const tip = currentTip(f);
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', fileURLToPath(import.meta.url), '--crash-child',
    ], {
      cwd: process.cwd(),
      env: { ...process.env, BLACKBOX_CRASH_BASE: f.base, BLACKBOX_CRASH_TIP: tip },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(result.status, 23, `${result.stdout}\n${result.stderr}`);
    assert.equal(readJson(f.runs[0]!.evidenceHeadPath).sequence, 0);
    const values = readdirSync(join(f.trustRoot, 'records')).sort().map((name) =>
      readJson(join(f.trustRoot, 'records', name)));
    const chain = verifyAnchorChain(values, {
      pinnedPublicKeyPem: f.pinnedPublicKeyPem,
      epochId: f.epochId,
      pinnedTipDigest: tip,
    });
    const anchored = chain.records.findLast((record) => record.kind === 'evidence' &&
      record.runId === f.runs[0]!.capability.runId);
    assert.equal(anchored?.headSequence, -1);
    assert.throws(() => openFixture(f.base, tip, 1), /lock exists|operator recovery/);
  });

  test('signed recovery authorizes exact heads and never clears the old crash state', (t) => {
    const f = provisionFixture(t);
    const submitted = submitFinding(f.runs[0]!, 0);
    const previousTip = currentTip(f);
    const oldLock = join(f.trustRoot, 'anchor.lock');
    writeFileSync(oldLock, 'preserve-crash-state', { mode: 0o600 });

    const ordinaryEpoch = sha256('ordinary-not-recovery');
    const ordinary = new ExternalTrustAnchor(anchorOptions({
      ...f,
      trustRoot: join(f.base, 'ordinary-trust'),
      epochId: ordinaryEpoch,
    }, trustAnchorGenesisTip(ordinaryEpoch)));
    assert.throws(() => f.runs[0]!.evidence.recoverWithTrustAnchor(ordinary, NOW), /signed recovery/);

    const recoveryKey = generateKeyPairSync('ed25519');
    const newAnchorKey = generateKeyPairSync('ed25519');
    const newTrustRoot = join(f.base, 'recovered-trust');
    const newKeyRoot = join(f.base, 'recovered-key-custody');
    mkdirSync(newKeyRoot, { mode: 0o700 });
    chmodSync(newKeyRoot, 0o700);
    writeFileSync(join(newKeyRoot, 'trust-anchor-private.pem'), privatePem(newAnchorKey.privateKey), { mode: 0o600 });
    const newEpochId = sha256('signed-source-recovery');
    const policyHead = readJson(f.policy.policyPath);
    const evidenceHead = readJson(f.runs[0]!.evidenceHeadPath) as SignedEvidenceHead;
    const claimHead = readJson(f.runs[0]!.claimHeadPath) as SignedClaimHead;
    const recoveredHeads = [
      {
        kind: 'policy' as const,
        runId: GLOBAL_POLICY_ANCHOR_RUN_ID,
        engagementId: ENGAGEMENT_ID,
        exactHeadDigest: digestExactHead('policy', policyHead),
      },
      {
        kind: 'evidence' as const,
        runId: evidenceHead.runId,
        engagementId: ENGAGEMENT_ID,
        exactHeadDigest: digestExactHead('evidence', evidenceHead),
      },
      {
        kind: 'claim' as const,
        runId: claimHead.runId,
        engagementId: claimHead.engagementId,
        exactHeadDigest: digestExactHead('claim', claimHead),
      },
    ];
    const unsigned: UnsignedRecoveryTicket = {
      version: TRUST_ANCHOR_VERSION,
      action: 'new-epoch',
      workspaceRoot: f.workspaceRoot,
      operatorRoot: f.operatorRoot,
      previousTrustRoot: f.trustRoot,
      previousEpochId: f.epochId,
      previousTipDigest: previousTip,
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
      recoveredHeads,
      nonce: sha256('integration-recovery-nonce'),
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
      previousTipDigest: previousTip,
      previousAnchorPublicKeyPem: f.pinnedPublicKeyPem,
      recoveryPublicKeyPem: publicPem(recoveryKey.publicKey),
      pinnedPublicKeyPem: publicPem(newAnchorKey.publicKey),
      sourcePublicKeys: f.sourcePublicKeys,
      ticket,
      now: () => NOW,
    });

    assert.deepEqual(f.policy.recoverWithTrustAnchor(recovered), f.spec);
    assert.deepEqual(f.runs[0]!.evidence.recoverWithTrustAnchor(recovered, NOW), submitted.evidence);
    assert.deepEqual(f.runs[0]!.claims.recoverWithTrustAnchor(recovered, NOW).claims, [submitted.claim]);
    assert.equal(recovered.streamTip('policy', GLOBAL_POLICY_ANCHOR_RUN_ID, ENGAGEMENT_ID)?.record.exactHeadDigest,
      digestExactHead('policy', policyHead));
    assert.equal(readFileSync(oldLock, 'utf8'), 'preserve-crash-state');
    assert.throws(() => f.anchor.current(), /lock exists|operator recovery/);
  });
}

function runCrashChild(): void {
  const base = process.env.BLACKBOX_CRASH_BASE;
  const tip = process.env.BLACKBOX_CRASH_TIP;
  if (!base || !tip) throw new Error('crash child requires base and tip');
  const f = openFixture(base, tip, 1);
  const publish = f.anchor.publishStreamHead.bind(f.anchor);
  f.anchor.publishStreamHead = (input: AnchorStreamHeadInput) => {
    if (input.kind === 'evidence' && input.headSequence === 0) process.exit(23);
    return publish(input);
  };
  f.runs[0]!.evidence.appendObservation(observation(0), NOW);
  throw new Error('crash child did not reach the simulated crash boundary');
}

if (process.argv.includes('--crash-child')) runCrashChild();
else registerTests();

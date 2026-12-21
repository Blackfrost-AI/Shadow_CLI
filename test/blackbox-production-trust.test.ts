import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  sha256,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import {
  BlackboxEvidenceReferences,
  receiptReferenceContext,
} from '../src/security/blackbox/references.js';
import {
  DurableTipPinHandoffError,
  ExternalTrustAnchor,
  trustAnchorGenesisTip,
} from '../src/security/blackbox/trustAnchor.js';
import type { BlackboxClaimStore } from '../src/security/blackbox/claims.js';
import type { BlackboxEvidenceStore, ObservationInput } from '../src/security/blackbox/evidence.js';
import type { BlackboxPolicyStore, PolicyInput } from '../src/security/blackbox/policyStore.js';
import {
  DurablePinCasConflictError,
  DurablePinUnknownOutcomeError,
  FileBackedDurableExternalTipPin,
  ProductionTrustComposition,
  composeProductionTrust,
  openProductionTrust,
  provisionProductionTrust,
  type ProductionTrustCompositionOptions,
  type ProductionTrustIdentity,
} from '../src/security/blackbox/productionTrust.js';

const NOW = 1_700_000_000_000;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENGAGEMENT_ID = 'engagement_production_trust';

interface RunFixture {
  policy: BlackboxPolicyStore;
  capability: RunCapability;
  evidence: BlackboxEvidenceStore;
  claims: BlackboxClaimStore;
  references: BlackboxEvidenceReferences;
  evidenceHeadPath: string;
  claimHeadPath: string;
}

function fixture(t: TestContext): ProductionTrustComposition {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-production-trust-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return provisionProductionTrust({
    workspaceRoot: join(base, 'workspace'),
    operatorRoot: join(base, 'operator'),
    trustRoot: join(base, 'trust'),
    keyRoot: join(base, 'key-custody'),
    pinRoot: join(base, 'pin-custody'),
    epochId: sha256(canonicalJson({ fixture: base })),
    now: () => NOW,
    lockTimeoutMs: 100,
  });
}

function paths(composition: ProductionTrustComposition) {
  const base = dirname(composition.identity.operatorRoot);
  return {
    base,
    evidenceHeadPath: join(base, 'heads', 'evidence.json'),
    claimHeadPath: join(base, 'heads', 'claim.json'),
  };
}

function policyInput(composition: ProductionTrustComposition): PolicyInput {
  const headPaths = paths(composition);
  return {
    version: BLACKBOX_VERSION,
    engagementId: ENGAGEMENT_ID,
    operatorRoot: composition.identity.operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    allowedMethods: ['GET'],
    maxRequests: 20,
    maxBytes: 100_000,
    maxWallClockSec: 60,
    maxTokens: 10_000,
    providerProfiles: ['host-only'],
    identities: [
      {
        handle: 'identity_a',
        label: 'A',
        origins: ['https://target.test'],
        requestTemplateIds: ['get'],
      },
    ],
    requestTemplates: [
      {
        id: 'get',
        method: 'GET',
        url: 'https://target.test/',
        headers: {},
        replayable: true,
      },
    ],
    comparators: [],
    trustedEvidenceHeadPath: headPaths.evidenceHeadPath,
    trustedClaimHeadPath: headPaths.claimHeadPath,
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

function evidenceOptions(composition: ProductionTrustComposition, capability: RunCapability) {
  return {
    operatorRoot: composition.identity.operatorRoot,
    runId: capability.runId,
    engagementId: capability.engagementId,
    policyGeneration: capability.policyGeneration,
    policyDigest: capability.policyDigest,
    trustedHeadPath: paths(composition).evidenceHeadPath,
    now: () => NOW,
  };
}

function createRun(composition: ProductionTrustComposition): RunFixture {
  const policy = composition.createPolicyStore();
  policy.create(policyInput(composition));
  const capability = policy.issueCapability({
    engagementId: ENGAGEMENT_ID,
    maxDepth: 0,
    ttlMs: 60_000,
    now: NOW,
  });
  const evidence = composition.createEvidenceStore(evidenceOptions(composition, capability));
  const references = new BlackboxEvidenceReferences(capability);
  const claims = composition.createClaimStore({
    operatorRoot: composition.identity.operatorRoot,
    capability,
    policyStore: policy,
    evidence,
    references,
    trustedClaimHeadPath: paths(composition).claimHeadPath,
    now: () => NOW,
  });
  return {
    policy,
    capability,
    evidence,
    claims,
    references,
    evidenceHeadPath: paths(composition).evidenceHeadPath,
    claimHeadPath: paths(composition).claimHeadPath,
  };
}

function writePin(composition: ProductionTrustComposition, tipDigest: string): void {
  const pin = composition.tipPin;
  assert.ok(pin instanceof FileBackedDurableExternalTipPin);
  writeFileSync(
    pin.pinPath,
    `${canonicalJson({
      version: 'blackbox-production-tip-pin-v1',
      epochId: composition.identity.epochId,
      tipDigest,
    })}\n`,
    { mode: 0o600 },
  );
  chmodSync(pin.pinPath, 0o600);
}

function recordCount(composition: ProductionTrustComposition): number {
  return readdirSync(join(composition.identity.trustRoot, 'records')).length;
}

class FaultyDirectorySyncPin extends FileBackedDurableExternalTipPin {
  failPinCommit = false;

  protected override syncDirectory(
    path: string,
    phase: 'provision' | 'lock-acquire' | 'pin-commit' | 'lock-release',
  ): void {
    if (this.failPinCommit && phase === 'pin-commit')
      throw new Error('injected pin-directory fsync failure');
    super.syncDirectory(path, phase);
  }
}

test('composition requires the exact anchor and durable pin before store construction', (t) => {
  const composition = fixture(t);
  const options: ProductionTrustCompositionOptions = {
    identity: composition.identity,
    trustAnchor: composition.trustAnchor,
    tipPin: composition.tipPin,
  };
  const before = recordCount(composition);
  const withoutAnchor = {
    identity: options.identity,
    tipPin: options.tipPin,
  } as unknown as ProductionTrustCompositionOptions;
  const withoutPin = {
    identity: options.identity,
    trustAnchor: options.trustAnchor,
  } as unknown as ProductionTrustCompositionOptions;
  assert.throws(() => composeProductionTrust(withoutAnchor), /anchor.*required|required.*anchor/i);
  assert.throws(() => composeProductionTrust(withoutPin), /pin.*required|required.*pin/i);
  assert.throws(
    () => composeProductionTrust({ ...options, tipPin: { ...options.tipPin } }),
    /exact|bound|identity/i,
  );
  assert.equal(recordCount(composition), before);
  assert.equal(composition.tipPin.current(), trustAnchorGenesisTip(composition.identity.epochId));
});

test('operator provisioning rejects overlapping roots before creating key custody', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-production-roots-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const operatorRoot = join(base, 'operator');
  assert.throws(
    () =>
      provisionProductionTrust({
        workspaceRoot: join(base, 'workspace'),
        operatorRoot,
        trustRoot: join(operatorRoot, 'nested-trust'),
        keyRoot: join(base, 'keys'),
        pinRoot: join(base, 'pin'),
        epochId: sha256('overlapping-roots'),
      }),
    /pairwise disjoint/,
  );
  assert.equal(existsSync(join(operatorRoot, '.shadow')), false);
  assert.equal(existsSync(join(base, 'keys')), false);
});

test('operator provisioning gives anchor and every source stream separate keys', (t) => {
  const composition = fixture(t);
  const identity = composition.identity;
  const publicKeys = [
    identity.pinnedPublicKeyPem,
    identity.sourcePublicKeys.policy,
    identity.sourcePublicKeys.evidence,
    identity.sourcePublicKeys.claim,
  ];
  assert.equal(new Set(publicKeys).size, 4);
  assert.throws(
    () =>
      new ExternalTrustAnchor({
        ...composition.restartAnchorOptions(),
        sourcePublicKeys: {
          ...identity.sourcePublicKeys,
          evidence: identity.sourcePublicKeys.policy,
        },
      }),
    /separate keys|pairwise key reuse/,
  );
});

test('all composed stores use durable publication for genesis and final heads', (t) => {
  const composition = fixture(t);
  const run = createRun(composition);
  run.policy.assertTrustConfiguration(composition.trustAnchor, composition.tipPin);
  const policyTip = composition.assertDurablyCurrent();
  assert.notEqual(policyTip, trustAnchorGenesisTip(composition.identity.epochId));

  run.evidence.initialize();
  const evidenceGenesisTip = composition.assertDurablyCurrent();
  assert.notEqual(evidenceGenesisTip, policyTip);
  run.claims.initialize();
  const claimGenesisTip = composition.assertDurablyCurrent();
  assert.notEqual(claimGenesisTip, evidenceGenesisTip);

  const receipt = run.evidence.appendObservation(observation(), NOW);
  const evidenceFinalTip = composition.assertDurablyCurrent();
  assert.notEqual(evidenceFinalTip, claimGenesisTip);
  const reference = run.references.issue(receipt, receiptReferenceContext('worker', receipt));
  run.claims.submit({
    capability: run.capability,
    role: 'worker',
    kind: 'finding_claim',
    title: 'durable production head',
    description: 'constructed through the mandatory production trust composition',
    evidenceRefs: [reference],
  });
  assert.notEqual(composition.assertDurablyCurrent(), evidenceFinalTip);
});

test('CAS conflict preserves old and new digests and leaves the current pin unchanged', (t) => {
  const composition = fixture(t);
  const pin = composition.tipPin;
  const oldTip = pin.current();
  const newRecordDigest = 'a'.repeat(64);
  assert.throws(
    () => pin.compareAndSet('0'.repeat(64), newRecordDigest),
    (error: unknown) => {
      assert.ok(error instanceof DurablePinCasConflictError);
      assert.equal(error.expectedGlobalOldTip, '0'.repeat(64));
      assert.equal(error.actualTipDigest, oldTip);
      assert.equal(error.newRecordDigest, newRecordDigest);
      return true;
    },
  );
  assert.equal(pin.current(), oldTip);
});

test('a stale external pin fails before another anchor record is appended', (t) => {
  const composition = fixture(t);
  const run = createRun(composition);
  const authenticatedTip = composition.assertDurablyCurrent();
  const genesis = trustAnchorGenesisTip(composition.identity.epochId);
  const before = recordCount(composition);
  writePin(composition, genesis);
  assert.throws(() => run.evidence.initialize(), /stale|does not match|tip mismatch/i);
  assert.equal(recordCount(composition), before);
  assert.equal(composition.tipPin.current(), genesis);
  assert.notEqual(authenticatedTip, genesis);
});

test('restart detects rollback to an earlier pin even when that pin was previously valid', (t) => {
  const composition = fixture(t);
  const run = createRun(composition);
  const policyTip = composition.assertDurablyCurrent();
  run.evidence.initialize();
  const evidenceTip = composition.assertDurablyCurrent();
  assert.notEqual(evidenceTip, policyTip);

  writePin(composition, policyTip);
  assert.throws(
    () => openProductionTrust({ keyRoot: composition.identity.keyRoot, now: () => NOW }),
    /tip mismatch|rollback|full rewrite|wrong external pin/i,
  );
  writePin(composition, evidenceTip);
  const restarted = openProductionTrust({ keyRoot: composition.identity.keyRoot, now: () => NOW });
  assert.equal(restarted.assertDurablyCurrent(), evidenceTip);
});

test('post-rename sync failure is an unknown outcome and is latched with both digests', (t) => {
  const composition = fixture(t);
  const pin = new FaultyDirectorySyncPin({
    pinRoot: composition.identity.pinRoot,
    epochId: composition.identity.epochId,
    lockTimeoutMs: 100,
  });
  const oldTipDigest = pin.current();
  const newRecordDigest = 'b'.repeat(64);
  pin.failPinCommit = true;
  assert.throws(
    () => pin.compareAndSet(oldTipDigest, newRecordDigest),
    (error: unknown) => {
      assert.ok(error instanceof DurablePinUnknownOutcomeError);
      assert.equal(error.oldTipDigest, oldTipDigest);
      assert.equal(error.newRecordDigest, newRecordDigest);
      assert.equal(error.phase, 'pin-commit');
      return true;
    },
  );
  assert.equal(pin.current(), newRecordDigest);
  assert.throws(
    () => pin.compareAndSet(newRecordDigest, 'c'.repeat(64)),
    DurablePinUnknownOutcomeError,
  );
});

test('store publication wraps an uncertain pin commit with anchor old and new digests', (t) => {
  const composition = fixture(t);
  const run = createRun(composition);
  const oldTipDigest = composition.assertDurablyCurrent();
  const pin = new FaultyDirectorySyncPin({
    pinRoot: composition.identity.pinRoot,
    epochId: composition.identity.epochId,
    lockTimeoutMs: 100,
  });
  pin.failPinCommit = true;
  const uncertain = composeProductionTrust({
    identity: composition.identity,
    trustAnchor: composition.trustAnchor,
    tipPin: pin,
  });
  const evidence = uncertain.createEvidenceStore(evidenceOptions(composition, run.capability));
  assert.throws(
    () => evidence.initialize(),
    (error: unknown) => {
      assert.ok(error instanceof DurableTipPinHandoffError);
      assert.equal(error.anchorCommitted, true);
      assert.equal(error.externalPinOutcome, 'unknown');
      assert.equal(error.oldTipDigest, oldTipDigest);
      assert.equal(error.newRecordDigest, pin.current());
      assert.notEqual(error.newRecordDigest, oldTipDigest);
      return true;
    },
  );
});

interface Publisher {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  opened: Promise<void>;
  done: Promise<{ code: number | null; output: string }>;
  output: () => string;
}

function startPublisher(
  composition: ProductionTrustComposition,
  run: RunFixture,
  index: number,
): Publisher {
  const script = `
    import { readFileSync } from 'node:fs';
    import { openProductionTrust } from './src/security/blackbox/productionTrust.ts';
    import { sha256 } from './src/security/blackbox/contract.ts';
    const NOW = ${NOW};
    const index = ${index};
    let composition;
    let evidence;
    const finish = (value) => process.stdout.write(JSON.stringify(value) + '\\n', () => process.exit(0));
    process.stdout.write('ready\\n');
    process.stdin.on('data', (data) => {
      const command = data.toString().trim();
      if (command === 'open') {
        try {
          composition = openProductionTrust({
            keyRoot: process.env.PRODUCTION_TRUST_KEY_ROOT,
            now: () => NOW + 2,
            lockTimeoutMs: 2000,
          });
          const capability = JSON.parse(readFileSync(process.env.PRODUCTION_TRUST_CAPABILITY_PATH, 'utf8'));
          evidence = composition.createEvidenceStore({
            operatorRoot: composition.identity.operatorRoot,
            runId: capability.runId,
            engagementId: capability.engagementId,
            policyGeneration: capability.policyGeneration,
            policyDigest: capability.policyDigest,
            trustedHeadPath: process.env.PRODUCTION_TRUST_EVIDENCE_HEAD_PATH,
            now: () => NOW + 2,
          });
          process.stdout.write('opened\\n');
        } catch (error) {
          process.stderr.write(error instanceof Error ? error.stack : String(error));
          process.exit(2);
        }
      }
      if (command === 'publish') {
        try {
          evidence.appendObservation({
            kind: 'observation', identityHandle: 'identity_a', templateId: 'get', method: 'GET',
            url: 'https://target.test/concurrent/' + index, status: 200, headers: {},
            bodySha256: sha256('concurrent-' + index), bodyPreview: 'concurrent-' + index,
            bodyBytes: 11 + String(index).length, truncated: false, elapsedMs: 1, parentReceiptIds: [],
          }, NOW + 2);
          finish({ ok: true, tip: composition.assertDurablyCurrent() });
        } catch (error) {
          finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx/esm', '--input-type=module', '--eval', script],
    {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        PRODUCTION_TRUST_KEY_ROOT: composition.identity.keyRoot,
        PRODUCTION_TRUST_CAPABILITY_PATH: join(paths(composition).base, 'capability.json'),
        PRODUCTION_TRUST_EVIDENCE_HEAD_PATH: run.evidenceHeadPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let output = '';
  let stderr = '';
  let markReady!: () => void;
  let markOpened!: () => void;
  const ready = new Promise<void>((resolveReady) => {
    markReady = resolveReady;
  });
  const opened = new Promise<void>((resolveOpened) => {
    markOpened = resolveOpened;
  });
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
    if (output.includes('ready\n')) markReady();
    if (output.includes('opened\n')) markOpened();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<{ code: number | null; output: string }>((resolveDone, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      markReady();
      markOpened();
      resolveDone({ code, output: output + stderr });
    });
  });
  return { child, ready, opened, done, output: () => output + stderr };
}

test('concurrent process publishers have one durable winner and no forked or orphaned record', async (t) => {
  const composition = fixture(t);
  const run = createRun(composition);
  run.evidence.initialize();
  const initialTip = composition.assertDurablyCurrent();
  const initialRecords = recordCount(composition);
  writeFileSync(join(paths(composition).base, 'capability.json'), JSON.stringify(run.capability), {
    mode: 0o600,
  });

  const publishers = Array.from({ length: 4 }, (_, index) =>
    startPublisher(composition, run, index),
  );
  t.after(() => {
    for (const publisher of publishers) publisher.child.kill('SIGKILL');
  });
  await Promise.all(publishers.map((publisher) => publisher.ready));
  // Open against one unchanged tip before releasing any publisher. The anchor's
  // constructor lock is non-waiting, so startup itself is deliberately sequential.
  for (const publisher of publishers) {
    publisher.child.stdin.write('open\n');
    await publisher.opened;
    assert.equal(publisher.child.exitCode, null, publisher.output());
    assert.equal(publisher.child.signalCode, null, publisher.output());
  }
  for (const publisher of publishers) publisher.child.stdin.write('publish\n');
  const results = await Promise.all(publishers.map((publisher) => publisher.done));
  const outcomes = results.map((result) => {
    assert.equal(result.code, 0, result.output);
    const line = result.output.split('\n').find((entry) => entry.startsWith('{'));
    assert.ok(line, result.output);
    return JSON.parse(line) as { ok: boolean; tip?: string; error?: string };
  });
  const winners = outcomes.filter((outcome) => outcome.ok);
  assert.equal(winners.length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes.filter((outcome) => !outcome.ok).length, 3);

  const restarted = openProductionTrust({
    keyRoot: composition.identity.keyRoot,
    now: () => NOW + 3,
  });
  const finalTip = restarted.assertDurablyCurrent();
  assert.equal(finalTip, winners[0]!.tip);
  assert.notEqual(finalTip, initialTip);
  assert.equal(recordCount(restarted), initialRecords + 1);
});

test('concurrent file-pin CAS writers have one winner and three known conflicts', async (t) => {
  const composition = fixture(t);
  const oldTip = composition.tipPin.current();
  const script = `
    import { FileBackedDurableExternalTipPin } from './src/security/blackbox/productionTrust.ts';
    const pin = new FileBackedDurableExternalTipPin({
      pinRoot: process.env.PRODUCTION_TRUST_PIN_ROOT,
      epochId: process.env.PRODUCTION_TRUST_EPOCH,
      lockTimeoutMs: 2000,
    });
    const finish = (value) => process.stdout.write(JSON.stringify(value) + '\\n', () => process.exit(0));
    process.stdout.write('ready\\n');
    process.stdin.once('data', () => {
      try {
        const receipt = pin.compareAndSet(process.env.PRODUCTION_TRUST_OLD_TIP, process.env.PRODUCTION_TRUST_NEW_TIP);
        finish({ ok: true, receipt });
      } catch (error) {
        finish({ ok: false, name: error instanceof Error ? error.name : 'Error' });
      }
    });
  `;
  const publishers = Array.from({ length: 4 }, (_, index) => {
    const newTip = sha256(`direct-cas-${index}`);
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', '--input-type=module', '--eval', script],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          PRODUCTION_TRUST_PIN_ROOT: composition.identity.pinRoot,
          PRODUCTION_TRUST_EPOCH: composition.identity.epochId,
          PRODUCTION_TRUST_OLD_TIP: oldTip,
          PRODUCTION_TRUST_NEW_TIP: newTip,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let output = '';
    let markReady!: () => void;
    const ready = new Promise<void>((resolveReady) => {
      markReady = resolveReady;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('ready\n')) markReady();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const done = new Promise<{ code: number | null; output: string }>((resolveDone, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        markReady();
        resolveDone({ code, output });
      });
    });
    return { child, ready, done, newTip, output: () => output };
  });
  t.after(() => {
    for (const publisher of publishers) publisher.child.kill('SIGKILL');
  });
  await Promise.all(publishers.map((publisher) => publisher.ready));
  for (const publisher of publishers) {
    assert.equal(publisher.child.exitCode, null, publisher.output());
    publisher.child.stdin.write('go\n');
  }
  const results = await Promise.all(
    publishers.map(async (publisher) => ({
      newTip: publisher.newTip,
      result: await publisher.done,
    })),
  );
  const outcomes = results.map(({ newTip, result }) => {
    assert.equal(result.code, 0, result.output);
    const line = result.output.split('\n').find((entry) => entry.startsWith('{'));
    assert.ok(line, result.output);
    return { newTip, ...(JSON.parse(line) as { ok: boolean; name?: string }) };
  });
  const winners = outcomes.filter((outcome) => outcome.ok);
  assert.equal(winners.length, 1, JSON.stringify(outcomes));
  assert.equal(
    outcomes.filter((outcome) => !outcome.ok && outcome.name === 'DurablePinCasConflictError')
      .length,
    3,
  );
  assert.equal(composition.tipPin.current(), winners[0]!.newTip);
  const reopened = new FileBackedDurableExternalTipPin({
    pinRoot: composition.identity.pinRoot,
    epochId: composition.identity.epochId,
  });
  assert.equal(reopened.current(), winners[0]!.newTip);
});

test('identity loading rejects malformed or non-canonical public provisioning metadata', (t) => {
  const composition = fixture(t);
  const identityPath = join(composition.identity.keyRoot, 'production-trust.json');
  const identity = JSON.parse(readFileSync(identityPath, 'utf8')) as ProductionTrustIdentity;
  writeFileSync(identityPath, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  assert.throws(
    () => openProductionTrust({ keyRoot: composition.identity.keyRoot }),
    /canonical|metadata|production trust/i,
  );
});

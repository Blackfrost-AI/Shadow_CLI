import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from 'node:crypto';
import {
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
  type SignedEvidenceHead,
} from '../src/security/blackbox/contract.js';
import { BlackboxEvidenceStore, type ObservationInput } from '../src/security/blackbox/evidence.js';

const NOW = 1_700_000_000_000;
const RUN_ID = `run_${'1'.repeat(32)}`;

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

interface Fixture {
  base: string;
  root: string;
  headPath: string;
  store: BlackboxEvidenceStore;
  clock: { now: number };
  options: ConstructorParameters<typeof BlackboxEvidenceStore>[0];
}

function makeFixture(t: TestContext, provision = true): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-evidence-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'operator');
  const headPath = join(base, 'trusted', 'head.json');
  const clock = { now: NOW };
  const options = {
    operatorRoot: root,
    runId: RUN_ID,
    engagementId: 'engagement_evidence_test',
    policyGeneration: 3,
    policyDigest: 'a'.repeat(64),
    trustedHeadPath: headPath,
    now: () => clock.now,
  };
  const store = new BlackboxEvidenceStore(options);
  if (provision) store.provisionKeys();
  return { base, root, headPath, store, clock, options };
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeReceipts(store: BlackboxEvidenceStore, receipts: EvidenceReceipt[]): void {
  writeFileSync(store.receiptsPath, receipts.map((receipt) => JSON.stringify(receipt)).join('\n') + (receipts.length ? '\n' : ''));
}

function privateKey(store: BlackboxEvidenceStore) {
  return createPrivateKey(readJson(store.privateKeyPath).privateKey);
}

/** Re-sign structural tampering so tests exercise more than signature rejection. */
function resignReceipt(store: BlackboxEvidenceStore, receipt: EvidenceReceipt): EvidenceReceipt {
  const { signature: _signature, headHash: _headHash, ...unsigned } = receipt;
  const headHash = sha256(canonicalJson(unsigned));
  const payload = { ...unsigned, headHash };
  return {
    ...payload,
    signature: cryptoSign(null, Buffer.from(canonicalJson(payload)), privateKey(store)).toString('hex'),
  };
}

function resignHead(store: BlackboxEvidenceStore, head: SignedEvidenceHead, receipts: EvidenceReceipt[]): SignedEvidenceHead {
  const last = receipts.at(-1);
  const unsigned = {
    version: head.version,
    runId: head.runId,
    policyGeneration: head.policyGeneration,
    policyDigest: head.policyDigest,
    sequence: last?.sequence ?? -1,
    headHash: last?.headHash ?? sha256(canonicalJson({ empty: true })),
    receiptCount: receipts.length,
    createdAt: head.createdAt,
    publicKeyId: head.publicKeyId,
  };
  return {
    ...unsigned,
    signature: cryptoSign(null, Buffer.from(canonicalJson(unsigned)), privateKey(store)).toString('hex'),
  };
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

test('dedicated keys and signed empty genesis are valid, idempotent, and mode 0600', (t) => {
  const h = makeFixture(t);
  const genesis = h.store.readHead();
  assert.equal(genesis.sequence, -1);
  assert.equal(genesis.receiptCount, 0);
  assert.equal(genesis.headHash, sha256(canonicalJson({ empty: true })));
  assert.match(genesis.signature, /^[a-f0-9]{128}$/);
  assert.deepEqual(h.store.initialize(), genesis);
  assert.deepEqual(h.store.verify(), { valid: true, receiptCount: 0, head: genesis });
  assert.equal(readJson(h.store.privateKeyPath).namespace, 'evidence-signing');
  assert.equal(readJson(h.store.publicKeyPath).namespace, 'evidence-signing');
  for (const path of [h.store.privateKeyPath, h.store.publicKeyPath, h.store.headPath]) {
    assert.equal(mode(path), 0o600, path);
  }
  assert.throws(() => new BlackboxEvidenceStore({ ...h.options, trustedHeadPath: join(h.root, 'head.json') }), /outside/);
  assert.throws(() => new BlackboxEvidenceStore({ ...h.options, trustedHeadPath: 'relative-head.json' }), /absolute/);
});

test('one operator key pair can initialize independent runs without replacing custody', (t) => {
  const first = makeFixture(t);
  const secondHead = join(first.base, 'trusted', 'second-head.json');
  const second = new BlackboxEvidenceStore({
    ...first.options,
    runId: `run_${'2'.repeat(32)}`,
    trustedHeadPath: secondHead,
  });
  assert.equal(second.provisionKeys(), first.store.readHead().publicKeyId);
  assert.equal(second.readHead().sequence, -1);
  assert.equal(second.verify().valid, true);
  assert.equal(first.store.verify().valid, true);
});

test('host alone mints IDs, bindings, sequences, hashes, and signatures', (t) => {
  const h = makeFixture(t);
  const forged = {
    ...observation(1),
    receiptId: `receipt_${'f'.repeat(32)}`,
    runId: `run_${'f'.repeat(32)}`,
    engagementId: 'engagement_forged',
    policyGeneration: 999,
    sequence: 99,
    previousHead: 'f'.repeat(64),
    headHash: 'f'.repeat(64),
    signature: '00',
  };
  const first = h.store.appendObservation(forged);
  assert.notEqual(first.receiptId, forged.receiptId);
  assert.equal(first.runId, RUN_ID);
  assert.equal(first.engagementId, h.options.engagementId);
  assert.equal(first.policyGeneration, 3);
  assert.equal(first.sequence, 0);
  assert.equal(first.previousHead, null);
  assert.match(first.signature, /^[a-f0-9]{128}$/);
  const second = h.store.appendObservation({ ...observation(2), parentReceiptIds: [first.receiptId] });
  assert.equal(second.sequence, 1);
  assert.equal(second.previousHead, first.headHash);
  assert.equal(h.store.verify().valid, true);
  assert.equal(h.store.verify().receiptCount, 2);
  assert.equal(mode(h.store.receiptsPath), 0o600);
  assert.equal(mode(h.store.headPath), 0o600);
  assert.throws(() => h.store.appendObservation({ ...observation(3), parentReceiptIds: [`receipt_${'e'.repeat(32)}`] }), /parent receipt/);
  assert.throws(() => h.store.appendObservation({ ...observation(3), parentReceiptIds: [first.receiptId, first.receiptId] }), /parent receipt/);
});

test('receipt tampering fails closed and append leaves damaged bytes unchanged', (t) => {
  const h = makeFixture(t);
  h.store.appendObservation(observation(1));
  h.store.appendObservation(observation(2));
  const receipts = h.store.readReceipts();
  const originalReceipts = readFileSync(h.store.receiptsPath, 'utf8');
  const originalHead = readFileSync(h.store.headPath, 'utf8');
  receipts[1]!.status = 201;
  writeReceipts(h.store, receipts);
  const damagedReceipts = readFileSync(h.store.receiptsPath, 'utf8');
  const result = h.store.verify();
  assert.equal(result.valid, false);
  assert.equal(result.receiptCount, 2);
  assert.match(result.reason ?? '', /hash|signature/);
  assert.throws(() => h.store.appendObservation(observation(3)), /hash|signature/);
  assert.equal(readFileSync(h.store.receiptsPath, 'utf8'), damagedReceipts);
  assert.equal(readFileSync(h.store.headPath, 'utf8'), originalHead);
  writeFileSync(h.store.receiptsPath, originalReceipts);
  assert.equal(h.store.verify().valid, true);
});

test('duplicate receipt IDs and unknown or duplicate parent links fail even with valid host re-signatures', async (t) => {
  await t.test('duplicate ID', (t) => {
    const h = makeFixture(t);
    const first = h.store.appendObservation(observation(1));
    h.store.appendObservation({ ...observation(2), parentReceiptIds: [first.receiptId] });
    const receipts = h.store.readReceipts();
    receipts[1] = resignReceipt(h.store, { ...receipts[1]!, receiptId: first.receiptId });
    const head = resignHead(h.store, h.store.readHead(), receipts);
    writeReceipts(h.store, receipts);
    writeJson(h.store.headPath, head);
    const result = new BlackboxEvidenceStore(h.options).verify();
    assert.equal(result.valid, false);
    assert.equal(result.receiptCount, 2);
    assert.match(result.reason ?? '', /duplicate|ID/);
  });
  await t.test('unknown parent', (t) => {
    const h = makeFixture(t);
    h.store.appendObservation(observation(1));
    h.store.appendObservation(observation(2));
    const receipts = h.store.readReceipts();
    receipts[1] = resignReceipt(h.store, { ...receipts[1]!, parentReceiptIds: [`receipt_${'e'.repeat(32)}`] });
    const head = resignHead(h.store, h.store.readHead(), receipts);
    writeReceipts(h.store, receipts);
    writeJson(h.store.headPath, head);
    const result = new BlackboxEvidenceStore(h.options).verify();
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /parent IDs/);
  });
});

test('truncation, stale heads, and rollback are rejected without automatic re-anchoring', (t) => {
  const h = makeFixture(t);
  h.store.appendObservation(observation(1));
  const head1 = readFileSync(h.store.headPath, 'utf8');
  const receipts1 = readFileSync(h.store.receiptsPath, 'utf8');
  h.store.appendObservation(observation(2));
  const head2 = readFileSync(h.store.headPath, 'utf8');
  const receipts2 = readFileSync(h.store.receiptsPath, 'utf8');

  writeFileSync(h.store.receiptsPath, receipts1);
  let result = h.store.verify();
  assert.equal(result.valid, false);
  assert.equal(result.receiptCount, 1);
  assert.match(result.reason ?? '', /completeness|truncation|stale/);
  const beforeAppendReceipts = readFileSync(h.store.receiptsPath, 'utf8');
  const beforeAppendHead = readFileSync(h.store.headPath, 'utf8');
  assert.throws(() => h.store.appendObservation(observation(3)));
  assert.equal(readFileSync(h.store.receiptsPath, 'utf8'), beforeAppendReceipts);
  assert.equal(readFileSync(h.store.headPath, 'utf8'), beforeAppendHead);

  writeFileSync(h.store.receiptsPath, receipts2);
  writeFileSync(h.store.headPath, head1);
  result = h.store.verify();
  assert.equal(result.valid, false);
  assert.equal(result.receiptCount, 2);

  writeFileSync(h.store.receiptsPath, receipts1);
  result = h.store.verify();
  assert.equal(result.valid, false);
  assert.match(result.reason ?? '', /stale|completeness/);

  writeFileSync(h.store.receiptsPath, receipts2);
  writeFileSync(h.store.headPath, head2);
  assert.equal(h.store.verify().valid, true);
});

test('same-length forks and complete signed rewrites are detected by the live host high-water mark', (t) => {
  const h = makeFixture(t);
  h.store.appendObservation(observation(1));
  const receipts1 = readFileSync(h.store.receiptsPath, 'utf8');
  const head1 = readFileSync(h.store.headPath, 'utf8');
  h.store.appendObservation(observation(2));
  const originalReceipts2 = readFileSync(h.store.receiptsPath, 'utf8');
  const originalHead2 = readFileSync(h.store.headPath, 'utf8');

  // A fresh host instance represents another writer starting at the saved prefix.
  writeFileSync(h.store.receiptsPath, receipts1);
  writeFileSync(h.store.headPath, head1);
  const alternateWriter = new BlackboxEvidenceStore(h.options);
  alternateWriter.appendObservation(observation(99));
  const forkReceipts = readFileSync(h.store.receiptsPath, 'utf8');
  const forkHead = readFileSync(h.store.headPath, 'utf8');
  assert.notEqual(forkReceipts, originalReceipts2);
  assert.notEqual(forkHead, originalHead2);
  const liveResult = h.store.verify();
  assert.equal(liveResult.valid, false);
  assert.match(liveResult.reason ?? '', /same sequence|replaced|fork|stale/);

  // Rewriting both files to a different valid one-receipt chain is also stale
  // for the live host. A new process needs an external monotonic anchor.
  rmSync(h.store.receiptsPath);
  rmSync(h.store.headPath);
  const rewriteWriter = new BlackboxEvidenceStore(h.options);
  rewriteWriter.initialize();
  rewriteWriter.appendObservation(observation(100));
  const rewrittenResult = h.store.verify();
  assert.equal(rewrittenResult.valid, false);
  assert.match(rewrittenResult.reason ?? '', /stale|fork|prefix/);
  assert.equal(new BlackboxEvidenceStore(h.options).verify().valid, true);
  void forkHead;
});

test('a complete receipt rewrite cannot be hidden behind an unchanged trusted head', (t) => {
  const h = makeFixture(t);
  const original = h.store.appendObservation(observation(1));
  const trustedHead = readFileSync(h.store.headPath, 'utf8');
  const rewritten = resignReceipt(h.store, { ...original, url: 'https://target.test/rewritten', bodyPreview: 'rewritten' });
  writeReceipts(h.store, [rewritten]);
  const result = new BlackboxEvidenceStore(h.options).verify();
  assert.equal(result.valid, false);
  assert.equal(result.receiptCount, 1);
  assert.match(result.reason ?? '', /head does not match/);
  assert.equal(readFileSync(h.store.headPath, 'utf8'), trustedHead);
});

test('missing or malformed heads, wrong run/policy binding, and future heads fail closed', async (t) => {
  await t.test('missing before provisioning', (t) => {
    const h = makeFixture(t, false);
    assert.equal(h.store.verify().valid, false);
  });
  await t.test('missing after genesis', (t) => {
    const h = makeFixture(t);
    rmSync(h.store.headPath);
    const result = h.store.verify();
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /missing/);
  });
  await t.test('malformed', (t) => {
    const h = makeFixture(t);
    writeFileSync(h.store.headPath, '{bad json\n');
    assert.equal(h.store.verify().valid, false);
  });
  await t.test('wrong run binding', (t) => {
    const h = makeFixture(t);
    const other = new BlackboxEvidenceStore({ ...h.options, runId: `run_${'2'.repeat(32)}` });
    const result = other.verify();
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /binding/);
  });
  await t.test('future head', (t) => {
    const h = makeFixture(t);
    assert.equal(h.store.verify(NOW - 120_000).valid, false);
    assert.equal(h.store.verify(NOW).valid, true);
  });
});

test('key namespace or pair replacement is detected on every verification and append', async (t) => {
  await t.test('wrong namespace', (t) => {
    const h = makeFixture(t);
    const stored = readJson(h.store.privateKeyPath);
    writeJson(h.store.privateKeyPath, { ...stored, namespace: 'policy-signing' });
    assert.equal(h.store.verify().valid, false);
    assert.throws(() => h.store.appendObservation(observation()), /namespace|key|invalid/);
  });
  await t.test('public key replaced after first use', (t) => {
    const h = makeFixture(t);
    h.store.verify();
    const stored = readJson(h.store.publicKeyPath);
    const other = generateKeyPairSync('ed25519');
    writeJson(h.store.publicKeyPath, {
      ...stored,
      publicKey: other.publicKey.export({ type: 'spki', format: 'pem' }),
    });
    assert.equal(h.store.verify().valid, false);
    assert.throws(() => h.store.appendObservation(observation()), /pair mismatch|digest|identity/);
  });
});

test('leaf and ancestor symlinks are rejected for heads, receipts, and key writes', async (t) => {
  await t.test('head symlink', (t) => {
    const h = makeFixture(t);
    h.store.appendObservation(observation());
    const real = join(h.base, 'trusted', 'head-real.json');
    renameSync(h.store.headPath, real);
    symlinkSync('head-real.json', h.store.headPath);
    assert.equal(h.store.verify().valid, false);
    assert.throws(() => h.store.appendObservation(observation(2)), /symlink|unsafe/);
  });
  await t.test('receipts symlink', (t) => {
    const h = makeFixture(t);
    h.store.appendObservation(observation());
    const real = join(h.root, '.shadow', 'blackbox', 'evidence', RUN_ID, 'receipts-real.jsonl');
    renameSync(h.store.receiptsPath, real);
    symlinkSync('receipts-real.jsonl', h.store.receiptsPath);
    assert.throws(() => h.store.readReceipts(), /symlink/);
    assert.equal(h.store.verify().valid, false);
  });
  await t.test('trusted parent symlink', (t) => {
    const h = makeFixture(t, false);
    const actual = join(h.base, 'actual-trusted');
    const linked = join(h.base, 'linked-trusted');
    // provisionKeys creates the real target through a host-safe path first.
    const direct = new BlackboxEvidenceStore({ ...h.options, trustedHeadPath: join(actual, 'head.json') });
    direct.provisionKeys();
    rmSync(join(actual, 'head.json'));
    symlinkSync(actual, linked);
    const throughLink = new BlackboxEvidenceStore({ ...h.options, trustedHeadPath: join(linked, 'head.json') });
    assert.throws(() => throughLink.initialize(), /symlink/);
  });
});

test('same-store deletion cannot reinitialize genesis and erase trusted history', (t) => {
  const h = makeFixture(t);
  h.store.appendObservation(observation());
  rmSync(h.store.receiptsPath);
  rmSync(h.store.headPath);
  assert.throws(() => h.store.initialize(), /reinitialize|trusted head/);
  assert.throws(() => h.store.provisionKeys(), /reinitialize|trusted head/);
  assert.equal(h.store.verify().valid, false);
});

test('receipt parsing never silently restores removed defaulted fields', (t) => {
  const h = makeFixture(t);
  h.store.appendObservation(observation());
  const raw = JSON.parse(readFileSync(h.store.receiptsPath, 'utf8').trimEnd()) as Record<string, unknown>;
  delete raw.parentReceiptIds;
  writeFileSync(h.store.receiptsPath, `${JSON.stringify(raw)}\n`);
  const result = new BlackboxEvidenceStore(h.options).verify();
  assert.equal(result.valid, false);
  assert.match(result.reason ?? '', /non-canonical|invalid receipt/);
});

test('a fully matched evidence key replacement with valid re-signatures cannot change pinned identity', (t) => {
  const h = makeFixture(t);
  h.store.appendObservation(observation(1));
  h.store.appendObservation(observation(2));
  const pair = generateKeyPairSync('ed25519');
  const id = sha256(pair.publicKey.export({ type: 'spki', format: 'der' }));
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  writeJson(h.store.privateKeyPath, {
    namespace: 'evidence-signing', publicKeyId: id, privateKey: privatePem, publicKey: publicPem,
  });
  writeJson(h.store.publicKeyPath, { namespace: 'evidence-signing', publicKeyId: id, publicKey: publicPem });
  const receipts = h.store.readReceipts().map((receipt) => resignReceipt(h.store, receipt));
  const head = resignHead(h.store, { ...h.store.readHead(), publicKeyId: id }, receipts);
  writeReceipts(h.store, receipts);
  writeJson(h.store.headPath, head);
  const result = h.store.verify();
  assert.equal(result.valid, false);
  assert.match(result.reason ?? '', /identity changed/);
});

test('own __proto__ keys are rejected at mint and verification boundaries', (t) => {
  const h = makeFixture(t);
  const hostileHeaders = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, string>;
  assert.throws(() => h.store.appendObservation({ ...observation(), headers: hostileHeaders }), /__proto__/);
  h.store.appendObservation(observation());
  const raw = JSON.parse(readFileSync(h.store.receiptsPath, 'utf8').trimEnd()) as any;
  raw.headers = hostileHeaders;
  writeFileSync(h.store.receiptsPath, `${JSON.stringify(raw)}\n`);
  const result = new BlackboxEvidenceStore(h.options).verify();
  assert.equal(result.valid, false);
  assert.match(result.reason ?? '', /__proto__|invalid receipt/);
});

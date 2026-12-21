import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  engagementSpecSchema,
  sha256,
  type SignedEvidenceHead,
} from '../src/security/blackbox/contract.js';
import {
  ExternalTrustAnchor,
  TRUST_ANCHOR_RECORD_DOMAIN,
  TRUST_ANCHOR_VERSION,
  authenticateAnchorHead,
  digestAnchorRecord,
  digestExactHead,
  recoverTrustAnchor,
  recoveryTicketSigningPayload,
  trustAnchorGenesisTip,
  trustAnchorKeyId,
  verifyAnchorChain,
  verifyAnchorRecord,
  verifyRecoveryTicket,
  type AnchorHeadInput,
  type RecoveryTicket,
  type TrustAnchorRecord,
  type UnsignedRecoveryTicket,
} from '../src/security/blackbox/trustAnchor.js';

const NOW = 1_700_000_000_000;
const RUN_ID = `run_${'1'.repeat(32)}`;
const OTHER_RUN_ID = `run_${'2'.repeat(32)}`;
const ENGAGEMENT_ID = 'engagement_trust_anchor_test';
const POLICY_DIGEST = 'a'.repeat(64);
const CLAIM_HEAD_DOMAIN = 'blackbox-claim-head-v1';
const POLICY_HEAD_DOMAIN = 'blackbox-policy-envelope-v1';

interface Pair {
  privateKey: KeyObject;
  publicKey: KeyObject;
}

function pair(): Pair {
  return generateKeyPairSync('ed25519');
}

function publicPem(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

function privatePem(key: KeyObject): string {
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function sign(payload: string, key: KeyObject): string {
  return cryptoSign(null, Buffer.from(payload), key).toString('hex');
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-trust-anchor-test-')));
  writeFileSync(join(base, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key-custody');
  mkdirSync(workspaceRoot, { mode: 0o700 });
  mkdirSync(operatorRoot, { mode: 0o700 });
  mkdirSync(keyRoot, { mode: 0o700 });
  chmodSync(keyRoot, 0o700);
  const anchorKey = pair();
  const sources = { policy: pair(), evidence: pair(), claim: pair() };
  const privateKeyPath = join(keyRoot, 'trust-anchor-private.pem');
  writeFileSync(privateKeyPath, privatePem(anchorKey.privateKey), { mode: 0o600 });
  chmodSync(privateKeyPath, 0o600);
  const epochId = sha256(canonicalJson({ testEpoch: base }));
  const pinnedPublicKeyPem = publicPem(anchorKey.publicKey);
  const sourcePublicKeys = {
    policy: publicPem(sources.policy.publicKey),
    evidence: publicPem(sources.evidence.publicKey),
    claim: publicPem(sources.claim.publicKey),
  };
  const options = (pinnedTipDigest = trustAnchorGenesisTip(epochId)) => ({
    workspaceRoot,
    operatorRoot,
    trustRoot,
    keyRoot,
    epochId,
    pinnedPublicKeyPem,
    pinnedTipDigest,
    sourcePublicKeys,
    now: () => NOW,
  });
  const anchor = new ExternalTrustAnchor(options());
  return {
    base, workspaceRoot, operatorRoot, trustRoot, keyRoot, privateKeyPath,
    anchorKey, sources, epochId, pinnedPublicKeyPem, sourcePublicKeys,
    options, anchor,
    recordsPath: join(trustRoot, 'records'),
  };
}

type Fixture = ReturnType<typeof fixture>;

function restart(f: Fixture, tip: string, overrides: Record<string, unknown> = {}): ExternalTrustAnchor {
  return new ExternalTrustAnchor({ ...f.options(tip), ...overrides });
}

function evidenceHead(
  source: Pair,
  sequence: number,
  options: { nonce?: string; runId?: string; policyGeneration?: number; policyDigest?: string; createdAt?: number } = {},
): SignedEvidenceHead {
  const createdAt = options.createdAt ?? NOW + sequence + 1;
  const unsigned = {
    version: BLACKBOX_VERSION,
    runId: options.runId ?? RUN_ID,
    policyGeneration: options.policyGeneration ?? 0,
    policyDigest: options.policyDigest ?? POLICY_DIGEST,
    sequence,
    headHash: sha256(canonicalJson({
      domain: 'test-evidence-head', sequence, createdAt, nonce: options.nonce ?? '',
    })),
    receiptCount: sequence + 1,
    createdAt,
    publicKeyId: trustAnchorKeyId(publicPem(source.publicKey)),
  };
  return { ...unsigned, signature: sign(canonicalJson(unsigned), source.privateKey) };
}

function evidenceInput(head: SignedEvidenceHead, previousSourceHeadDigest: string | null = null): AnchorHeadInput {
  return {
    kind: 'evidence',
    runId: head.runId,
    engagementId: ENGAGEMENT_ID,
    policyGeneration: head.policyGeneration,
    policyDigest: head.policyDigest,
    headHash: head.headHash,
    headSequence: head.sequence,
    previousSourceHeadDigest,
    head,
  };
}

function claimHead(source: Pair, sequence: number, nonce = ''): any {
  const createdAt = NOW + sequence + 1;
  const unsigned = {
    version: BLACKBOX_VERSION,
    runId: RUN_ID,
    engagementId: ENGAGEMENT_ID,
    policyGeneration: 0,
    policyDigest: POLICY_DIGEST,
    sequence,
    headHash: sha256(canonicalJson({ domain: 'test-claim-head', sequence, createdAt, nonce })),
    claimCount: sequence + 1,
    createdAt,
    publicKeyId: trustAnchorKeyId(publicPem(source.publicKey)),
  };
  return {
    ...unsigned,
    signature: sign(canonicalJson({ domain: CLAIM_HEAD_DOMAIN, payload: unsigned }), source.privateKey),
  };
}

function claimInput(head: any, previousSourceHeadDigest: string | null = null): AnchorHeadInput {
  return {
    kind: 'claim', runId: head.runId, engagementId: head.engagementId,
    policyGeneration: head.policyGeneration, policyDigest: head.policyDigest,
    headHash: head.headHash, headSequence: head.sequence, previousSourceHeadDigest, head,
  };
}

function policyHead(source: Pair, operatorRoot: string, generation = 0, revoked = false): {
  head: any;
  input: AnchorHeadInput;
} {
  const parsed = engagementSpecSchema.parse({
    version: BLACKBOX_VERSION,
    engagementId: ENGAGEMENT_ID,
    operatorRoot,
    policyGeneration: generation,
    policyDigest: '0'.repeat(64),
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    allowedMethods: ['GET'],
    maxRequests: 10,
    maxBytes: 1000,
    maxWallClockSec: 60,
    maxTokens: 1000,
    providerProfiles: ['host-only'],
    identities: [{ handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['get'] }],
    requestTemplates: [{ id: 'get', method: 'GET', url: 'https://target.test/', headers: {}, replayable: true }],
    comparators: [],
    trustedEvidenceHeadPath: join(operatorRoot, '..', 'source-evidence-head.json'),
  });
  const policyDigest = sha256(canonicalJson({ ...parsed, policyDigest: '' }));
  const spec = { ...parsed, policyDigest };
  const unsigned: Record<string, unknown> = {
    version: BLACKBOX_VERSION,
    spec,
    publicKeyId: trustAnchorKeyId(publicPem(source.publicKey)),
  };
  if (revoked) {
    unsigned.revokedAt = NOW;
    unsigned.revocationReason = 'operator test revocation';
  }
  const head = {
    ...unsigned,
    signature: sign(canonicalJson({ domain: POLICY_HEAD_DOMAIN, payload: unsigned }), source.privateKey),
  };
  const exactHeadDigest = digestExactHead('policy', head);
  return {
    head,
    input: {
      kind: 'policy', runId: RUN_ID, engagementId: ENGAGEMENT_ID,
      policyGeneration: generation, policyDigest, headHash: exactHeadDigest,
      headSequence: generation, previousSourceHeadDigest: null, head,
    },
  };
}

function records(f: Fixture): TrustAnchorRecord[] {
  return readdirSync(f.recordsPath).sort().map((name) => readJson(join(f.recordsPath, name)));
}

function resignRecord(record: TrustAnchorRecord, key: KeyObject): TrustAnchorRecord {
  const { signature: _signature, ...unsigned } = record;
  return {
    ...unsigned,
    signature: sign(canonicalJson({ domain: TRUST_ANCHOR_RECORD_DOMAIN, payload: unsigned }), key),
  };
}

function recordPath(f: Fixture, record: TrustAnchorRecord, digest: string): string {
  return join(f.recordsPath, `${String(record.sequence).padStart(20, '0')}-${digest}.json`);
}

test('roots are pairwise disjoint and symlink aliases fail closed', (t) => {
  const f = fixture(t);
  assert.throws(
    () => restart(f, trustAnchorGenesisTip(f.epochId), { trustRoot: join(f.operatorRoot, 'trust') }),
    /pairwise disjoint/,
  );
  assert.throws(
    () => restart(f, trustAnchorGenesisTip(f.epochId), { keyRoot: join(f.workspaceRoot, 'keys') }),
    /pairwise disjoint/,
  );
  assert.throws(
    () => restart(f, trustAnchorGenesisTip(f.epochId), { trustRoot: f.keyRoot }),
    /pairwise disjoint|symlink|mode|lock/,
  );
  const alias = join(f.base, 'trust-alias');
  symlinkSync(f.trustRoot, alias);
  assert.throws(
    () => restart(f, trustAnchorGenesisTip(f.epochId), { trustRoot: alias }),
    /symlink/,
  );
});

test('current policy, evidence, and claim heads authenticate and persist as canonical 0600 records', (t) => {
  const f = fixture(t);
  assert.equal(f.anchor.current(), null);
  assert.equal(mode(f.privateKeyPath), 0o600);
  assert.equal(mode(f.trustRoot), 0o700);
  assert.equal(mode(f.recordsPath), 0o700);

  const policy = policyHead(f.sources.policy, f.operatorRoot);
  const policyAnchor = f.anchor.publish(trustAnchorGenesisTip(f.epochId), policy.input);
  assert.equal(policyAnchor.record.kind, 'policy');
  assert.equal(policyAnchor.record.headSequence, 0);
  assert.equal(policyAnchor.record.exactHeadDigest, policy.input.headHash);
  assert.equal(f.anchor.verify(policy.input).recordDigest, policyAnchor.recordDigest);
  assert.equal(verifyAnchorRecord(policyAnchor.record, {
    pinnedPublicKeyPem: f.pinnedPublicKeyPem, epochId: f.epochId,
  }), policyAnchor.recordDigest);

  const evidence = evidenceHead(f.sources.evidence, -1);
  const evidenceAnchor = f.anchor.publish(policyAnchor.recordDigest, evidenceInput(evidence));
  assert.equal(f.anchor.verify(evidenceInput(evidence)).recordDigest, evidenceAnchor.recordDigest);

  const claim = claimHead(f.sources.claim, -1);
  const claimAnchor = f.anchor.publish(evidenceAnchor.recordDigest, claimInput(claim));
  assert.equal(f.anchor.verify(claimInput(claim)).recordDigest, claimAnchor.recordDigest);
  // A newer record in another stream does not make this stream's current head stale.
  assert.equal(f.anchor.verify(policy.input).recordDigest, policyAnchor.recordDigest);
  assert.equal(f.anchor.verify(evidenceInput(evidence)).recordDigest, evidenceAnchor.recordDigest);
  assert.deepEqual(records(f).map((record) => record.sequence), [0, 1, 2]);
  assert.deepEqual(records(f).map((record) => record.kind), ['policy', 'evidence', 'claim']);
  for (const name of readdirSync(f.recordsPath)) {
    const path = join(f.recordsPath, name);
    assert.equal(mode(path), 0o600);
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    assert.equal(lstatSync(path).nlink, 1);
    assert.equal(readFileSync(path, 'utf8'), `${canonicalJson(readJson(path))}\n`);
  }
  assert.equal(readdirSync(f.trustRoot).includes('anchor.lock'), false);
});

test('anchor and source key substitution are rejected even when records carry attacker key IDs', (t) => {
  const f = fixture(t);
  const otherAnchor = pair();
  writeFileSync(f.privateKeyPath, privatePem(otherAnchor.privateKey), { mode: 0o600 });
  assert.throws(() => restart(f, trustAnchorGenesisTip(f.epochId)), /pinned public identity/);

  const g = fixture(t);
  const head = evidenceHead(g.sources.evidence, 0);
  const published = g.anchor.publish(trustAnchorGenesisTip(g.epochId), evidenceInput(head));
  const substituted = { ...published.record, publicKeyId: trustAnchorKeyId(publicPem(otherAnchor.publicKey)) };
  assert.throws(() => verifyAnchorRecord(substituted, {
    pinnedPublicKeyPem: g.pinnedPublicKeyPem, epochId: g.epochId,
  }), /key identity|signature/);

  const otherSource = pair();
  const foreignHead = evidenceHead(otherSource, 0);
  assert.throws(
    () => authenticateAnchorHead(evidenceInput(foreignHead), g.sourcePublicKeys.evidence),
    /source key mismatch/,
  );
  assert.throws(() => restart(g, published.recordDigest, {
    pinnedPublicKeyPem: publicPem(otherAnchor.publicKey),
  }), /pinned public identity|key identity|signature/);
});

test('source binding tampering and cross-kind replay fail before anchor signing', (t) => {
  const f = fixture(t);
  const original = evidenceHead(f.sources.evidence, 0);
  const wrongRun = evidenceHead(f.sources.evidence, 0, { runId: OTHER_RUN_ID });
  assert.throws(
    () => authenticateAnchorHead({ ...evidenceInput(wrongRun), runId: RUN_ID }, f.sourcePublicKeys.evidence),
    /binding|source key/,
  );
  assert.throws(
    () => authenticateAnchorHead({ ...evidenceInput(original), kind: 'claim' }, f.sourcePublicKeys.claim),
    /claim|binding|signature/,
  );

  const claim = claimHead(f.sources.claim, 0);
  const unsignedClaim = { ...claim, engagementId: 'engagement_attacker' };
  delete unsignedClaim.signature;
  const resignedClaim = {
    ...unsignedClaim,
    signature: sign(canonicalJson({ domain: CLAIM_HEAD_DOMAIN, payload: unsignedClaim }), f.sources.claim.privateKey),
  };
  assert.throws(
    () => authenticateAnchorHead({ ...claimInput(resignedClaim), engagementId: ENGAGEMENT_ID }, f.sourcePublicKeys.claim),
    /binding|source key/,
  );

  const policy = policyHead(f.sources.policy, f.operatorRoot);
  const tampered = structuredClone(policy.head);
  tampered.spec.maxRequests += 1;
  assert.throws(
    () => authenticateAnchorHead({ ...policy.input, head: tampered }, f.sourcePublicKeys.policy),
    /digest|binding|signature/,
  );
});

test('stale sequence, same-sequence replacement, duplicate replay, and old-tip compare-and-append fail', (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const zero = evidenceHead(f.sources.evidence, 0, { nonce: 'zero' });
  const first = f.anchor.publish(genesis, evidenceInput(zero));
  const one = evidenceHead(f.sources.evidence, 1, { nonce: 'one' });
  const second = f.anchor.publish(first.recordDigest, evidenceInput(one, first.record.exactHeadDigest));

  const stale = evidenceHead(f.sources.evidence, 0, { nonce: 'stale' });
  assert.throws(
    () => f.anchor.publish(second.recordDigest, evidenceInput(stale, second.record.exactHeadDigest)),
    /stale/,
  );
  assert.throws(() => f.anchor.verify(evidenceInput(zero)), /current stream tip|stale/);
  const replacement = evidenceHead(f.sources.evidence, 1, { nonce: 'replacement' });
  assert.throws(
    () => f.anchor.publish(second.recordDigest, evidenceInput(replacement, second.record.exactHeadDigest)),
    /same-sequence/,
  );
  assert.throws(
    () => f.anchor.publish(second.recordDigest, evidenceInput(one, second.record.exactHeadDigest)),
    /replay/,
  );
  const next = evidenceHead(f.sources.evidence, 2, { nonce: 'next' });
  assert.throws(
    () => f.anchor.publish(first.recordDigest, evidenceInput(next, second.record.exactHeadDigest)),
    /expected tip mismatch/,
  );
  assert.equal(records(f).length, 2);
});

test('a correctly signed alternate global fork fails previous-digest verification', (t) => {
  const f = fixture(t);
  const firstHead = evidenceHead(f.sources.evidence, 0, { nonce: 'first' });
  const first = f.anchor.publish(trustAnchorGenesisTip(f.epochId), evidenceInput(firstHead));
  const secondHead = evidenceHead(f.sources.evidence, 1, { nonce: 'second' });
  const second = f.anchor.publish(first.recordDigest, evidenceInput(secondHead, first.record.exactHeadDigest));
  const forked = resignRecord({
    ...second.record,
    previousAnchorDigest: '0'.repeat(64),
    headHash: sha256('attacker-fork'),
  }, f.anchorKey.privateKey);
  assert.notEqual(digestAnchorRecord(forked), second.recordDigest);
  assert.throws(() => verifyAnchorChain([first.record, forked], {
    pinnedPublicKeyPem: f.pinnedPublicKeyPem,
    epochId: f.epochId,
    pinnedTipDigest: digestAnchorRecord(forked),
  }), /fork|previous digest/);
});

test('full trust-root restoration and alternate valid forks require the external tip pin', (t) => {
  const f = fixture(t);
  const zero = evidenceHead(f.sources.evidence, 0, { nonce: 'zero' });
  const first = f.anchor.publish(trustAnchorGenesisTip(f.epochId), evidenceInput(zero));
  const snapshot = join(f.base, 'full-root-snapshot');
  cpSync(f.trustRoot, snapshot, { recursive: true });
  const one = evidenceHead(f.sources.evidence, 1, { nonce: 'one' });
  const second = f.anchor.publish(first.recordDigest, evidenceInput(one, first.record.exactHeadDigest));

  rmSync(f.trustRoot, { recursive: true, force: true });
  cpSync(snapshot, f.trustRoot, { recursive: true });
  assert.throws(() => restart(f, second.recordDigest), /tip mismatch|rollback|full rewrite/);
  const rolledBack = restart(f, first.recordDigest);
  assert.equal(rolledBack.current()?.recordDigest, first.recordDigest);

  const alternate = evidenceHead(f.sources.evidence, 1, { nonce: 'alternate' });
  const alternateAnchor = rolledBack.publish(first.recordDigest, evidenceInput(alternate, first.record.exactHeadDigest));
  assert.equal(alternateAnchor.record.sequence, 1);
  assert.throws(() => restart(f, second.recordDigest), /tip mismatch|rollback|full rewrite/);
  assert.equal(restart(f, alternateAnchor.recordDigest).current()?.recordDigest, alternateAnchor.recordDigest);
});

test('symlink, nonregular, wrong-mode, and crash-leftover entries are not repaired automatically', async (t) => {
  await t.test('record symlink', (t) => {
    const f = fixture(t);
    const head = evidenceHead(f.sources.evidence, 0);
    const published = f.anchor.publish(trustAnchorGenesisTip(f.epochId), evidenceInput(head));
    const path = recordPath(f, published.record, published.recordDigest);
    const target = join(f.base, 'attacker-record.json');
    cpSync(path, target);
    unlinkSync(path);
    symlinkSync(target, path);
    assert.throws(() => restart(f, published.recordDigest), /symlink|regular file/);
    assert.equal(lstatSync(path).isSymbolicLink(), true);
  });
  await t.test('wrong mode', (t) => {
    const f = fixture(t);
    const head = evidenceHead(f.sources.evidence, 0);
    const published = f.anchor.publish(trustAnchorGenesisTip(f.epochId), evidenceInput(head));
    const path = recordPath(f, published.record, published.recordDigest);
    chmodSync(path, 0o644);
    assert.throws(() => restart(f, published.recordDigest), /mode|unsafe/);
    assert.equal(mode(path), 0o644);
  });
  await t.test('nonregular record', (t) => {
    const f = fixture(t);
    const head = evidenceHead(f.sources.evidence, 0);
    const published = f.anchor.publish(trustAnchorGenesisTip(f.epochId), evidenceInput(head));
    const path = recordPath(f, published.record, published.recordDigest);
    unlinkSync(path);
    mkdirSync(path);
    assert.throws(() => restart(f, published.recordDigest), /regular file|unsafe/);
    assert.equal(lstatSync(path).isDirectory(), true);
  });
  await t.test('crash temporary is preserved', (t) => {
    const f = fixture(t);
    const temporary = join(f.recordsPath, '.crash-leftover.tmp');
    writeFileSync(temporary, 'partial', { mode: 0o600 });
    assert.throws(() => restart(f, trustAnchorGenesisTip(f.epochId)), /unexpected/);
    assert.equal(readFileSync(temporary, 'utf8'), 'partial');
  });
});

interface ChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runPublisher(config: unknown): Promise<ChildResult> {
  const moduleUrl = pathToFileURL(resolve('src/security/blackbox/trustAnchor.ts')).href;
  const script = `
    const config = JSON.parse(process.argv.at(-1));
    if (config.crashAfterLink) {
      const fs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const originalLink = fs.linkSync;
      fs.linkSync = (...args) => { originalLink(...args); process.exit(23); };
      syncBuiltinESMExports();
    }
    const { ExternalTrustAnchor, recoverTrustAnchor } = await import(config.moduleUrl);
    try {
      if (config.recovery) {
        recoverTrustAnchor({ ...config.recovery, now: () => ${NOW} });
        console.log(JSON.stringify({ ok: true, recovered: true }));
      } else {
        const anchor = new ExternalTrustAnchor({ ...config.options, now: () => ${NOW} });
        const published = anchor.publish(config.expectedTip, config.input);
        console.log(JSON.stringify({ ok: true, tip: published.recordDigest }));
      }
    } catch (error) {
      console.log(JSON.stringify({ ok: false, error: String(error) }));
      process.exitCode = 2;
    }
  `;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [
      '--import', 'tsx/esm', '--input-type=module', '-e', script,
      JSON.stringify({ ...config as object, moduleUrl }),
    ], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

test('separate concurrent publishers have exactly one compare-and-append winner', async (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const configFor = (nonce: string) => ({
    options: f.options(genesis),
    expectedTip: genesis,
    input: evidenceInput(evidenceHead(f.sources.evidence, 0, { nonce })),
  });
  const results = await Promise.all([runPublisher(configFor('child-a')), runPublisher(configFor('child-b'))]);
  const winners = results.filter((result) => result.status === 0);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.status !== 0).length, 1, JSON.stringify(results));
  const chain = records(f);
  assert.equal(chain.length, 1);
  assert.equal(chain[0]!.sequence, 0);
  const winnerTip = JSON.parse(winners[0]!.stdout).tip as string;
  assert.equal(digestAnchorRecord(chain[0]), winnerTip);
  assert.equal(restart(f, winnerTip).current()?.recordDigest, winnerTip);
});

test('real crash after atomic commit fails closed on restart without rollback or cleanup', async (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const result = await runPublisher({
    options: f.options(genesis),
    expectedTip: genesis,
    input: evidenceInput(evidenceHead(f.sources.evidence, 0, { nonce: 'crash-after-link' })),
    crashAfterLink: true,
  });
  assert.equal(result.status, 23, JSON.stringify(result));
  const names = readdirSync(f.recordsPath);
  const finalName = names.find((name) => /^\d{20}-[a-f0-9]{64}\.json$/.test(name));
  const temporaryName = names.find((name) => name.startsWith('.') && name.endsWith('.tmp'));
  assert.ok(finalName);
  assert.ok(temporaryName);
  const path = join(f.recordsPath, finalName);
  const temporaryPath = join(f.recordsPath, temporaryName);
  const lock = join(f.trustRoot, 'anchor.lock');
  const before = readFileSync(path);
  const committed = readJson(path) as TrustAnchorRecord;
  const committedDigest = digestAnchorRecord(committed);
  assert.equal(lstatSync(path).nlink, 2);
  assert.equal(lstatSync(temporaryPath).ino, lstatSync(path).ino);
  assert.throws(() => restart(f, committedDigest), /lock exists|operator recovery/);
  assert.throws(() => f.anchor.current(), /lock exists|operator recovery/);
  assert.equal(readFileSync(path).equals(before), true);
  assert.equal(readFileSync(temporaryPath).equals(before), true);
  assert.equal(lstatSync(lock).isFile(), true);
  assert.deepEqual(readdirSync(f.recordsPath).sort(), names.sort());
});

function recoveryFixture(t: TestContext) {
  const f = fixture(t);
  const head = evidenceHead(f.sources.evidence, 0);
  const published = f.anchor.publish(trustAnchorGenesisTip(f.epochId), evidenceInput(head));
  const recoveryKey = pair();
  const newAnchorKey = pair();
  const newTrustRoot = join(f.base, 'recovered-trust');
  const newKeyRoot = join(f.base, 'recovered-key-custody');
  mkdirSync(newKeyRoot, { mode: 0o700 });
  chmodSync(newKeyRoot, 0o700);
  writeFileSync(join(newKeyRoot, 'trust-anchor-private.pem'), privatePem(newAnchorKey.privateKey), { mode: 0o600 });
  const newEpochId = sha256('authorized-recovery-epoch');
  const unsigned: UnsignedRecoveryTicket = {
    version: TRUST_ANCHOR_VERSION,
    action: 'new-epoch',
    workspaceRoot: f.workspaceRoot,
    operatorRoot: f.operatorRoot,
    previousTrustRoot: f.trustRoot,
    previousEpochId: f.epochId,
    previousTipDigest: published.recordDigest,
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
    nonce: sha256('recovery-nonce'),
    issuedAt: NOW,
    expiresAt: NOW + 1000,
  };
  const ticket: RecoveryTicket = {
    ...unsigned,
    signature: sign(recoveryTicketSigningPayload(unsigned), recoveryKey.privateKey),
  };
  const options = {
    workspaceRoot: f.workspaceRoot,
    operatorRoot: f.operatorRoot,
    trustRoot: newTrustRoot,
    keyRoot: newKeyRoot,
    previousTrustRoot: f.trustRoot,
    previousEpochId: f.epochId,
    previousTipDigest: published.recordDigest,
    previousAnchorPublicKeyPem: f.pinnedPublicKeyPem,
    recoveryPublicKeyPem: publicPem(recoveryKey.publicKey),
    pinnedPublicKeyPem: publicPem(newAnchorKey.publicKey),
    sourcePublicKeys: f.sourcePublicKeys,
    ticket,
    now: () => NOW,
  };
  return { f, published, recoveryKey, newAnchorKey, newTrustRoot, newKeyRoot, newEpochId, unsigned, ticket, options };
}

test('recovery requires a separate signed authorization, valid scope/time, and is not replayable', (t) => {
  const r = recoveryFixture(t);
  assert.throws(() => verifyRecoveryTicket(r.ticket, publicPem(pair().publicKey)), /signature/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    previousTipDigest: '0'.repeat(64),
  }), /binding mismatch/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    recoveryPublicKeyPem: r.f.pinnedPublicKeyPem,
    pinnedPublicKeyPem: r.f.pinnedPublicKeyPem,
    ticket: {
      ...r.ticket,
      newAnchorPublicKeyId: trustAnchorKeyId(r.f.pinnedPublicKeyPem),
      signature: sign(recoveryTicketSigningPayload({
        ...r.unsigned,
        newAnchorPublicKeyId: trustAnchorKeyId(r.f.pinnedPublicKeyPem),
      }), r.f.anchorKey.privateKey),
    },
  }), /separate|signature|binding/);

  const expiredUnsigned = { ...r.unsigned, expiresAt: NOW - 1 };
  const expiredTicket = {
    ...expiredUnsigned,
    signature: sign(recoveryTicketSigningPayload(expiredUnsigned), r.recoveryKey.privateKey),
  };
  assert.throws(() => recoverTrustAnchor({ ...r.options, ticket: expiredTicket }), /expired/);

  const lock = join(r.f.trustRoot, 'anchor.lock');
  writeFileSync(lock, 'preserve-old-crash-state', { mode: 0o600 });
  const oldRecordPath = recordPath(r.f, r.published.record, r.published.recordDigest);
  const oldBytes = readFileSync(oldRecordPath);
  const recovered = recoverTrustAnchor(r.options);
  assert.equal(recovered.current(), null);
  assert.equal(readFileSync(oldRecordPath).equals(oldBytes), true);
  assert.equal(readFileSync(lock, 'utf8'), 'preserve-old-crash-state');
  assert.throws(() => recoverTrustAnchor(r.options), /target exists|replay/);
});

test('concurrent use of one recovery ticket has exactly one atomic target winner', async (t) => {
  const r = recoveryFixture(t);
  const results = await Promise.all([
    runPublisher({ recovery: r.options }),
    runPublisher({ recovery: r.options }),
  ]);
  assert.equal(results.filter((result) => result.status === 0).length, 1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.status !== 0).length, 1, JSON.stringify(results));
  assert.match(results.find((result) => result.status !== 0)!.stdout, /target exists|replay|EEXIST/);
  assert.equal(readdirSync(r.newTrustRoot).includes('records'), true);
});

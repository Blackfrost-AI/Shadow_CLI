import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  sha256,
  type SignedEvidenceHead,
} from '../src/security/blackbox/contract.js';
import {
  DurableTipPinHandoffError,
  ExternalTrustAnchor,
  TRUST_ANCHOR_VERSION,
  attachRecoveryTicket,
  digestExactHead,
  recoverTrustAnchor,
  recoveryTicketSigningPayload,
  trustAnchorGenesisTip,
  trustAnchorKeyId,
  verifyAnchorChain,
  type AnchorStreamHeadInput,
  type AttachRecoveryTicketOptions,
  type DurableExternalTipPin,
  type ExternalTrustAnchorOptions,
  type RecoveryTicket,
  type UnsignedRecoveryTicket,
} from '../src/security/blackbox/trustAnchor.js';

const NOW = 1_700_000_000_000;
const RUN_ID = `run_${'1'.repeat(32)}`;
const OTHER_RUN_ID = `run_${'2'.repeat(32)}`;
const OLD_RUN_ID = `run_${'3'.repeat(32)}`;
const ENGAGEMENT_ID = 'engagement_recovery_restart_test';
const POLICY_DIGEST = 'a'.repeat(64);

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

function evidenceHead(source: Pair, runId: string, nonce: string): SignedEvidenceHead {
  const unsigned = {
    version: BLACKBOX_VERSION,
    runId,
    policyGeneration: 0,
    policyDigest: POLICY_DIGEST,
    sequence: 0,
    headHash: sha256(canonicalJson({ domain: 'recovery-restart-test', runId, nonce })),
    receiptCount: 1,
    createdAt: NOW + 1,
    publicKeyId: trustAnchorKeyId(publicPem(source.publicKey)),
  };
  return { ...unsigned, signature: sign(canonicalJson(unsigned), source.privateKey) };
}

function evidenceInput(head: SignedEvidenceHead): AnchorStreamHeadInput {
  return {
    kind: 'evidence',
    runId: head.runId,
    engagementId: ENGAGEMENT_ID,
    policyGeneration: head.policyGeneration,
    policyDigest: head.policyDigest,
    headHash: head.headHash,
    headSequence: head.sequence,
    head,
  };
}

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-trust-recovery-restart-test-')));
  writeFileSync(join(base, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key-custody');
  for (const root of [workspaceRoot, operatorRoot, keyRoot]) mkdirSync(root, { mode: 0o700 });
  chmodSync(keyRoot, 0o700);
  const anchorKey = pair();
  const sources = { policy: pair(), evidence: pair(), claim: pair() };
  writeFileSync(join(keyRoot, 'trust-anchor-private.pem'), privatePem(anchorKey.privateKey), { mode: 0o600 });
  chmodSync(join(keyRoot, 'trust-anchor-private.pem'), 0o600);
  const epochId = sha256(canonicalJson({ recoveryRestartEpoch: base }));
  const pinnedPublicKeyPem = publicPem(anchorKey.publicKey);
  const sourcePublicKeys = {
    policy: publicPem(sources.policy.publicKey),
    evidence: publicPem(sources.evidence.publicKey),
    claim: publicPem(sources.claim.publicKey),
  };
  const options = (
    pinnedTipDigest = trustAnchorGenesisTip(epochId),
    overrides: Partial<ExternalTrustAnchorOptions> = {},
  ) => ({
    workspaceRoot,
    operatorRoot,
    trustRoot,
    keyRoot,
    epochId,
    pinnedPublicKeyPem,
    pinnedTipDigest,
    sourcePublicKeys,
    now: () => NOW,
    ...overrides,
  });
  const anchor = new ExternalTrustAnchor(options());
  return {
    base, workspaceRoot, operatorRoot, trustRoot, keyRoot, anchorKey, sources, epochId,
    pinnedPublicKeyPem, sourcePublicKeys, options, anchor,
    recordsPath: join(trustRoot, 'records'),
  };
}

function recoveryFixture(t: TestContext) {
  const f = fixture(t);
  const heads = [
    evidenceHead(f.sources.evidence, RUN_ID, 'authorized-a'),
    evidenceHead(f.sources.evidence, OTHER_RUN_ID, 'authorized-b'),
  ];
  const inputs = heads.map(evidenceInput);
  const unauthorizedInput = evidenceInput(evidenceHead(f.sources.evidence, OLD_RUN_ID, 'unauthorized'));
  const oldPublished = f.anchor.publishStreamHead(evidenceInput(
    evidenceHead(f.sources.evidence, OLD_RUN_ID, 'old-epoch'),
  ));
  const recoveryKey = pair();
  const newAnchorKey = pair();
  const newTrustRoot = join(f.base, 'recovered-trust');
  const newKeyRoot = join(f.base, 'recovered-key-custody');
  mkdirSync(newKeyRoot, { mode: 0o700 });
  chmodSync(newKeyRoot, 0o700);
  const newPrivateKeyPath = join(newKeyRoot, 'trust-anchor-private.pem');
  writeFileSync(newPrivateKeyPath, privatePem(newAnchorKey.privateKey), { mode: 0o600 });
  chmodSync(newPrivateKeyPath, 0o600);
  const newEpochId = sha256(canonicalJson({ recoveredEpoch: f.base }));
  const newAnchorPublicKeyPem = publicPem(newAnchorKey.publicKey);
  const recoveryPublicKeyPem = publicPem(recoveryKey.publicKey);
  const unsigned: UnsignedRecoveryTicket = {
    version: TRUST_ANCHOR_VERSION,
    action: 'new-epoch',
    workspaceRoot: f.workspaceRoot,
    operatorRoot: f.operatorRoot,
    previousTrustRoot: f.trustRoot,
    previousEpochId: f.epochId,
    previousTipDigest: oldPublished.recordDigest,
    previousAnchorPublicKeyId: trustAnchorKeyId(f.pinnedPublicKeyPem),
    newTrustRoot,
    newKeyRoot,
    newEpochId,
    newAnchorPublicKeyId: trustAnchorKeyId(newAnchorPublicKeyPem),
    recoveryPublicKeyId: trustAnchorKeyId(recoveryPublicKeyPem),
    sourcePublicKeyIds: {
      policy: trustAnchorKeyId(f.sourcePublicKeys.policy),
      evidence: trustAnchorKeyId(f.sourcePublicKeys.evidence),
      claim: trustAnchorKeyId(f.sourcePublicKeys.claim),
    },
    recoveredHeads: heads.map((head) => ({
      kind: 'evidence',
      runId: head.runId,
      engagementId: ENGAGEMENT_ID,
      exactHeadDigest: digestExactHead('evidence', head),
    })),
    nonce: sha256(canonicalJson({ recoveryNonce: f.base })),
    issuedAt: NOW,
    expiresAt: NOW + 60_000,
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
    previousTipDigest: oldPublished.recordDigest,
    previousAnchorPublicKeyPem: f.pinnedPublicKeyPem,
    recoveryPublicKeyPem,
    pinnedPublicKeyPem: newAnchorPublicKeyPem,
    sourcePublicKeys: f.sourcePublicKeys,
    ticket,
    now: () => NOW,
  };
  const attachOptions = (targetPinnedTipDigest: string): AttachRecoveryTicketOptions => ({
    ...options,
    targetPinnedTipDigest,
  });
  return {
    f, heads, inputs, unauthorizedInput, oldPublished, recoveryKey, newAnchorKey,
    newTrustRoot, newKeyRoot, newEpochId, newAnchorPublicKeyPem, recoveryPublicKeyPem,
    unsigned, ticket, options, attachOptions,
  };
}

function recordValues(trustRoot: string): unknown[] {
  const recordsPath = join(trustRoot, 'records');
  if (!existsSync(recordsPath)) return [];
  return readdirSync(recordsPath).sort().map((name) => JSON.parse(readFileSync(join(recordsPath, name), 'utf8')));
}

interface ChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runModuleChild(config: unknown): Promise<ChildResult> {
  const moduleUrl = pathToFileURL(resolve('src/security/blackbox/trustAnchor.ts')).href;
  const script = `
    const config = JSON.parse(process.argv.at(-1));
    const fs = await import('node:fs');
    const {
      ExternalTrustAnchor,
      attachRecoveryTicket,
    } = await import(config.moduleUrl);
    try {
      if (config.mode === 'recovery') {
        const anchor = attachRecoveryTicket({ ...config.options, now: () => ${NOW} });
        const published = anchor.publishRecoveredStreamHead(config.input);
        console.log(JSON.stringify({ ok: true, tip: published.recordDigest }));
      } else if (config.mode === 'durable-release-error') {
        const anchor = new ExternalTrustAnchor({ ...config.options, now: () => ${NOW} });
        const defaultFs = fs.default;
        const originalUnlink = defaultFs.unlinkSync;
        defaultFs.unlinkSync = (path) => {
          if (String(path).endsWith('anchor.lock')) throw new Error('injected lock release failure');
          return originalUnlink(path);
        };
        const { syncBuiltinESMExports } = await import('node:module');
        syncBuiltinESMExports();
        const tipPin = {
          current: () => fs.readFileSync(config.tipPath, 'utf8'),
          compareAndSet: (expected, next) => {
            fs.writeFileSync(config.tipPath, next);
            return { expectedGlobalOldTip: expected, newRecordDigest: next };
          },
        };
        let handoff = null;
        let handoffError;
        try {
          anchor.publishStreamHeadDurably(config.input, tipPin);
        } catch (error) {
          handoffError = error;
          handoff = {
            name: error.constructor.name,
            oldTipDigest: error.oldTipDigest,
            newRecordDigest: error.newRecordDigest,
            anchorCommitted: error.anchorCommitted,
            externalPinOutcome: error.externalPinOutcome,
          };
        }
        let halted = false;
        try { anchor.current(); } catch (error) { halted = error === handoffError; }
        console.log(JSON.stringify({ handoff, halted, hostTip: fs.readFileSync(config.tipPath, 'utf8') }));
      } else if (config.mode === 'durable-crash') {
        if (config.postLinkError) {
          const defaultFs = fs.default;
          const originalLink = defaultFs.linkSync;
          const originalFsync = defaultFs.fsyncSync;
          let linked = false;
          let injected = false;
          defaultFs.linkSync = (...args) => {
            const result = originalLink(...args);
            linked = true;
            return result;
          };
          defaultFs.fsyncSync = (fd) => {
            if (linked && !injected) {
              injected = true;
              throw new Error('injected post-link fsync failure');
            }
            return originalFsync(fd);
          };
          const { syncBuiltinESMExports } = await import('node:module');
          syncBuiltinESMExports();
        }
        const anchor = new ExternalTrustAnchor({ ...config.options, now: () => ${NOW} });
        const tipPin = {
          current: () => fs.readFileSync(config.tipPath, 'utf8'),
          compareAndSet: () => {
            if (config.postLinkError) throw new Error('host CAS must not be reached');
            return process.exit(23);
          },
        };
        anchor.publishStreamHeadDurably(config.input, tipPin);
        throw new Error('crash child returned from durable handoff');
      } else if (config.mode === 'durable-publish') {
        const anchor = new ExternalTrustAnchor({ ...config.options, now: () => ${NOW} });
        const tipPin = {
          current: () => fs.readFileSync(config.tipPath, 'utf8'),
          compareAndSet: (expected, next) => {
            if (fs.readFileSync(config.tipPath, 'utf8') !== expected) {
              throw new Error('host compare-and-set expected tip mismatch');
            }
            fs.writeFileSync(config.tipPath, next, { mode: 0o600 });
            return { expectedGlobalOldTip: expected, newRecordDigest: next };
          },
        };
        const published = anchor.publishStreamHeadDurably(config.input, tipPin);
        console.log(JSON.stringify({ ok: true, tip: published.recordDigest }));
      } else {
        throw new Error('unknown child mode');
      }
    } catch (error) {
      console.log(JSON.stringify({
        ok: false,
        error: String(error),
        cause: error instanceof Error ? String(error.cause) : undefined,
      }));
      process.exitCode = 2;
    }
  `;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [
      '--import', 'tsx/esm', '--input-type=module', '-e', script,
      JSON.stringify({ ...(config as object), moduleUrl }),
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

test('signed recovery attaches without publishing and resumes partial heads in a fresh process', async (t) => {
  const r = recoveryFixture(t);
  const oldLock = join(r.f.trustRoot, 'anchor.lock');
  writeFileSync(oldLock, 'preserve-old-crash-state', { mode: 0o600 });
  const oldRecordNames = readdirSync(r.f.recordsPath).sort();
  const oldBytes = oldRecordNames.map((name) => readFileSync(join(r.f.recordsPath, name)));
  const genesis = trustAnchorGenesisTip(r.newEpochId);

  const recovered = recoverTrustAnchor(r.options);
  assert.equal(recovered.current(), null);
  assert.throws(() => attachRecoveryTicket(r.options as AttachRecoveryTicketOptions));
  assert.throws(
    () => attachRecoveryTicket(r.attachOptions(r.oldPublished.recordDigest)),
    /tip mismatch/,
  );
  const attached = attachRecoveryTicket(r.attachOptions(genesis));
  assert.equal(attached.current(), null);
  assert.deepEqual(recordValues(r.newTrustRoot), []);

  const first = attached.publishRecoveredStreamHead(r.inputs[0]!);
  assert.throws(() => attachRecoveryTicket(r.attachOptions(genesis)), /tip mismatch/);
  assert.equal(attached.streamTip('evidence', RUN_ID, ENGAGEMENT_ID)?.recordDigest, first.recordDigest);
  assert.equal(attached.streamTip('evidence', OTHER_RUN_ID, ENGAGEMENT_ID), null);

  const child = await runModuleChild({
    mode: 'recovery',
    options: r.attachOptions(first.recordDigest),
    input: r.inputs[1],
  });
  assert.equal(child.status, 0, JSON.stringify(child));
  const childResult = JSON.parse(child.stdout) as { tip: string };
  const resumed = attachRecoveryTicket(r.attachOptions(childResult.tip));
  assert.equal(resumed.current()?.recordDigest, childResult.tip);
  assert.equal(resumed.streamTip('evidence', RUN_ID, ENGAGEMENT_ID)?.recordDigest, first.recordDigest);
  assert.equal(resumed.streamTip('evidence', OTHER_RUN_ID, ENGAGEMENT_ID)?.recordDigest, childResult.tip);
  assert.throws(() => resumed.publishStreamHead(r.inputs[0]!), /target stream is not empty/);
  assert.equal(recordValues(r.newTrustRoot).length, 2);
  assert.equal(readFileSync(oldLock, 'utf8'), 'preserve-old-crash-state');
  assert.deepEqual(readdirSync(r.f.recordsPath).sort(), oldRecordNames);
  assert.deepEqual(oldRecordNames.map((name) => readFileSync(join(r.f.recordsPath, name))), oldBytes);
});

test('wrong keys, roots, tickets, and unauthorized or non-genesis recovery fail closed', (t) => {
  const r = recoveryFixture(t);
  const genesis = trustAnchorGenesisTip(r.newEpochId);
  assert.throws(() => attachRecoveryTicket(r.attachOptions(genesis)), /target is absent/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    recoveryPublicKeyPem: publicPem(pair().publicKey),
  }), /signature/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    pinnedPublicKeyPem: publicPem(pair().publicKey),
  }), /binding mismatch/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    previousTipDigest: '0'.repeat(64),
  }), /binding mismatch/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    workspaceRoot: join(r.f.base, 'wrong-workspace'),
  }), /binding mismatch/);
  assert.throws(() => recoverTrustAnchor({
    ...r.options,
    ticket: { ...r.ticket, recoveredHeads: [] },
  }), /signature/);
  const duplicateUnsigned = {
    ...r.unsigned,
    recoveredHeads: [...r.unsigned.recoveredHeads!, r.unsigned.recoveredHeads![0]!],
  };
  const duplicateTicket = {
    ...duplicateUnsigned,
    signature: sign(recoveryTicketSigningPayload(duplicateUnsigned), r.recoveryKey.privateKey),
  };
  assert.throws(() => recoverTrustAnchor({ ...r.options, ticket: duplicateTicket }), /duplicate stream/);
  assert.equal(existsSync(r.newTrustRoot), false);

  const recovered = recoverTrustAnchor(r.options);
  const ordinary = new ExternalTrustAnchor({
    workspaceRoot: r.f.workspaceRoot,
    operatorRoot: r.f.operatorRoot,
    trustRoot: r.newTrustRoot,
    keyRoot: r.newKeyRoot,
    epochId: r.newEpochId,
    pinnedPublicKeyPem: r.newAnchorPublicKeyPem,
    pinnedTipDigest: genesis,
    sourcePublicKeys: r.f.sourcePublicKeys,
    now: () => NOW,
  });
  assert.throws(() => ordinary.publishRecoveredStreamHead(r.inputs[0]!), /recovered or attached/);
  assert.throws(() => recovered.publishRecoveredStreamHead(r.unauthorizedInput), /does not authorize/);
  assert.throws(() => recovered.publishStreamHead(r.unauthorizedInput), /does not authorize/);
  assert.throws(() => recovered.publish(
    genesis,
    { ...r.unauthorizedInput, previousSourceHeadDigest: null },
  ), /does not authorize/);
  assert.equal(recovered.current(), null);
  assert.throws(() => attachRecoveryTicket({
    ...r.attachOptions(genesis),
    recoveryPublicKeyPem: publicPem(pair().publicKey),
  }), /signature/);

  const first = recovered.publishRecoveredStreamHead(r.inputs[0]!);
  assert.throws(() => recovered.publishRecoveredStreamHead(r.inputs[0]!), /target stream is not empty/);
  assert.equal(recordValues(r.newTrustRoot).length, 1);
  assert.equal(recovered.current()?.recordDigest, first.recordDigest);

  const other = recoveryFixture(t);
  recoverTrustAnchor(other.options);
  const otherOrdinary = new ExternalTrustAnchor({
    workspaceRoot: other.f.workspaceRoot,
    operatorRoot: other.f.operatorRoot,
    trustRoot: other.newTrustRoot,
    keyRoot: other.newKeyRoot,
    epochId: other.newEpochId,
    pinnedPublicKeyPem: other.newAnchorPublicKeyPem,
    pinnedTipDigest: trustAnchorGenesisTip(other.newEpochId),
    sourcePublicKeys: other.f.sourcePublicKeys,
    now: () => NOW,
  });
  const rogue = otherOrdinary.publishStreamHead(other.unauthorizedInput);
  assert.throws(
    () => attachRecoveryTicket(other.attachOptions(rogue.recordDigest)),
    /unauthorized or non-genesis/,
  );
  assert.equal(recordValues(other.newTrustRoot).length, 1);
});

test('configuration rejects every pairwise source, anchor, and recovery key reuse', (t) => {
  const f = fixture(t);
  const reusedSource = (kind: 'policy' | 'evidence' | 'claim', pem: string) => ({
    ...f.sourcePublicKeys,
    [kind]: pem,
  });
  assert.throws(() => new ExternalTrustAnchor(f.options(undefined, {
    sourcePublicKeys: reusedSource('evidence', f.sourcePublicKeys.policy),
  })), /separate keys|pairwise key reuse/);
  assert.throws(() => new ExternalTrustAnchor(f.options(undefined, {
    sourcePublicKeys: reusedSource('claim', f.sourcePublicKeys.policy),
  })), /separate keys|pairwise key reuse/);
  assert.throws(() => new ExternalTrustAnchor(f.options(undefined, {
    sourcePublicKeys: reusedSource('claim', f.sourcePublicKeys.evidence),
  })), /separate keys|pairwise key reuse/);
  for (const kind of ['policy', 'evidence', 'claim'] as const) {
    assert.throws(() => new ExternalTrustAnchor(f.options(undefined, {
      pinnedPublicKeyPem: f.sourcePublicKeys[kind],
    })), /separate keys|pairwise key reuse/);
  }

  const r = recoveryFixture(t);
  const materials = {
    policy: { pem: r.f.sourcePublicKeys.policy, privateKey: r.f.sources.policy.privateKey },
    evidence: { pem: r.f.sourcePublicKeys.evidence, privateKey: r.f.sources.evidence.privateKey },
    claim: { pem: r.f.sourcePublicKeys.claim, privateKey: r.f.sources.claim.privateKey },
    newAnchor: { pem: r.newAnchorPublicKeyPem, privateKey: r.newAnchorKey.privateKey },
    previousAnchor: { pem: r.f.pinnedPublicKeyPem, privateKey: r.f.anchorKey.privateKey },
    recovery: { pem: r.recoveryPublicKeyPem, privateKey: r.recoveryKey.privateKey },
  };
  type Role = keyof typeof materials;
  const roles: Record<Role, {
    setOption: (options: any, material: { pem: string }) => void;
    setTicket: (ticket: any, keyId: string) => void;
  }> = {
    policy: {
      setOption: (options, material) => { options.sourcePublicKeys.policy = material.pem; },
      setTicket: (ticket, keyId) => { ticket.sourcePublicKeyIds.policy = keyId; },
    },
    evidence: {
      setOption: (options, material) => { options.sourcePublicKeys.evidence = material.pem; },
      setTicket: (ticket, keyId) => { ticket.sourcePublicKeyIds.evidence = keyId; },
    },
    claim: {
      setOption: (options, material) => { options.sourcePublicKeys.claim = material.pem; },
      setTicket: (ticket, keyId) => { ticket.sourcePublicKeyIds.claim = keyId; },
    },
    newAnchor: {
      setOption: (options, material) => { options.pinnedPublicKeyPem = material.pem; },
      setTicket: (ticket, keyId) => { ticket.newAnchorPublicKeyId = keyId; },
    },
    previousAnchor: {
      setOption: (options, material) => { options.previousAnchorPublicKeyPem = material.pem; },
      setTicket: (ticket, keyId) => { ticket.previousAnchorPublicKeyId = keyId; },
    },
    recovery: {
      setOption: (options, material) => { options.recoveryPublicKeyPem = material.pem; },
      setTicket: (ticket, keyId) => { ticket.recoveryPublicKeyId = keyId; },
    },
  };
  const roleNames = Object.keys(materials) as Role[];
  const privateByPem = new Map(Object.values(materials).map((material) => [material.pem, material.privateKey]));
  for (let left = 0; left < roleNames.length; left++) {
    for (let right = left + 1; right < roleNames.length; right++) {
      const leftRole = roleNames[left]!;
      const rightRole = roleNames[right]!;
      const material = materials[leftRole];
      const options: any = { ...r.options, sourcePublicKeys: { ...r.f.sourcePublicKeys } };
      const unsigned: any = { ...r.unsigned, sourcePublicKeyIds: { ...r.unsigned.sourcePublicKeyIds } };
      roles[rightRole]!.setOption(options, material);
      roles[rightRole]!.setTicket(unsigned, trustAnchorKeyId(material.pem));
      const recoveryPrivate = privateByPem.get(options.recoveryPublicKeyPem)!;
      options.ticket = {
        ...unsigned,
        signature: sign(recoveryTicketSigningPayload(unsigned), recoveryPrivate),
      };
      assert.throws(() => recoverTrustAnchor(options), /separate keys|pairwise key reuse/,
        `${leftRole}/${rightRole} reuse was accepted`);

      // Attach must enforce the same pairwise matrix without creating or
      // mutating an existing target. Reset to an empty target for each case.
      mkdirSync(r.newTrustRoot, { recursive: true, mode: 0o700 });
      mkdirSync(join(r.newTrustRoot, 'records'), { mode: 0o700 });
      const attachOptions = {
        ...options,
        targetPinnedTipDigest: trustAnchorGenesisTip(r.newEpochId),
      };
      assert.throws(() => attachRecoveryTicket(attachOptions), /separate keys|pairwise key reuse/,
        `${leftRole}/${rightRole} attach reuse was accepted`);
      assert.deepEqual(readdirSync(join(r.newTrustRoot, 'records')), []);
      assert.equal(existsSync(join(r.newTrustRoot, 'anchor.lock')), false);
      rmSync(r.newTrustRoot, { recursive: true, force: true });
    }
  }
  assert.equal(existsSync(r.newTrustRoot), false);
});

test('recovery validates and mutates the same normalized symlink-plus-dotdot paths', (t) => {
  const r = recoveryFixture(t);
  const nested = join(r.f.base, 'actual', 'nested');
  mkdirSync(nested, { recursive: true, mode: 0o700 });
  const alias = join(r.f.base, 'alias');
  symlinkSync(nested, alias);
  const rawTrustRoot = join(alias, '..', 'normalized-trust');
  const rawKeyRoot = join(alias, '..', 'normalized-keys');
  const normalizedTrustRoot = resolve(rawTrustRoot);
  const normalizedKeyRoot = resolve(rawKeyRoot);
  mkdirSync(normalizedKeyRoot, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(normalizedKeyRoot, 'trust-anchor-private.pem'),
    privatePem(r.newAnchorKey.privateKey),
    { mode: 0o600 },
  );
  const unsigned = {
    ...r.unsigned,
    newTrustRoot: rawTrustRoot,
    newKeyRoot: rawKeyRoot,
  };
  const options = {
    ...r.options,
    trustRoot: rawTrustRoot,
    keyRoot: rawKeyRoot,
    ticket: {
      ...unsigned,
      signature: sign(recoveryTicketSigningPayload(unsigned), r.recoveryKey.privateKey),
    },
  };
  recoverTrustAnchor(options);
  assert.equal(existsSync(normalizedTrustRoot), true);
  assert.equal(existsSync(join(r.f.base, 'actual', 'normalized-trust')), false,
    'kernel resolution must not mutate a different directory than validation');
});

test('attach cannot recreate a target removed after its existence check', (t) => {
  const r = recoveryFixture(t);
  mkdirSync(r.newTrustRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(r.newTrustRoot, 'records'), { mode: 0o700 });
  const sourcePublicKeys = { ...r.options.sourcePublicKeys };
  let evidenceReads = 0;
  Object.defineProperty(sourcePublicKeys, 'evidence', {
    enumerable: true,
    get: () => {
      evidenceReads++;
      // Validation reads the key twice; the constructor's configuration check
      // reads it after attach's pathExists check. Remove the target there.
      if (evidenceReads === 3) rmSync(r.newTrustRoot, { recursive: true, force: true });
      return r.options.sourcePublicKeys.evidence;
    },
  });
  assert.throws(
    () => attachRecoveryTicket({
      ...r.attachOptions(trustAnchorGenesisTip(r.newEpochId)),
      sourcePublicKeys,
    }),
    /target is absent|records directory is absent/,
  );
  assert.equal(existsSync(r.newTrustRoot), false, 'attach must not recreate an absent target');
});

test('release-only failure after durable CAS returns the dedicated error and halts the instance', async (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const tipPath = join(f.base, 'host-tip-pin');
  writeFileSync(tipPath, genesis, { mode: 0o600 });
  const input = evidenceInput(evidenceHead(f.sources.evidence, RUN_ID, 'release-only'));
  const child = await runModuleChild({
    mode: 'durable-release-error',
    options: f.options(genesis),
    input,
    tipPath,
  });
  assert.equal(child.status, 0, JSON.stringify(child));
  const outcome = JSON.parse(child.stdout.trim());
  assert.equal(outcome.handoff.name, 'DurableTipPinHandoffError');
  assert.equal(outcome.handoff.oldTipDigest, genesis);
  assert.match(outcome.handoff.newRecordDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(outcome.handoff.newRecordDigest, genesis);
  assert.equal(outcome.handoff.anchorCommitted, true);
  assert.equal(outcome.handoff.externalPinOutcome, 'unknown');
  assert.equal(outcome.halted, true);
  assert.equal(outcome.hostTip, outcome.handoff.newRecordDigest);
  assert.equal(recordValues(f.trustRoot).length, 1);
  assert.throws(() => new ExternalTrustAnchor(f.options(genesis)), /lock exists|operator recovery/);
});

test('durable tip handoff rejects stale pins and enforces current-pin use across instances', (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const firstInput = evidenceInput(evidenceHead(f.sources.evidence, RUN_ID, 'durable-a'));
  const secondInput = evidenceInput(evidenceHead(f.sources.evidence, OTHER_RUN_ID, 'durable-b'));
  let hostTip = genesis;
  let handoffs = 0;
  const hostPin: DurableExternalTipPin = {
    current: () => hostTip,
    compareAndSet: (expected, next) => {
      assert.equal(hostTip, expected);
      hostTip = next;
      handoffs += 1;
      return { expectedGlobalOldTip: expected, newRecordDigest: next };
    },
  };
  const stalePin: DurableExternalTipPin = {
    current: () => '0'.repeat(64),
    compareAndSet: () => { throw new Error('stale pin must not reach handoff'); },
  };
  assert.throws(() => f.anchor.publishStreamHeadDurably(firstInput, stalePin), /stale/);
  assert.equal(recordValues(f.trustRoot).length, 0);

  const staleInstance = new ExternalTrustAnchor(f.options());
  const first = f.anchor.publishStreamHeadDurably(firstInput, hostPin);
  assert.equal(hostTip, first.recordDigest);
  assert.equal(handoffs, 1);
  assert.throws(() => staleInstance.publishStreamHeadDurably(secondInput, hostPin), /tip mismatch|stale/);
  assert.equal(recordValues(f.trustRoot).length, 1);
  assert.throws(() => new ExternalTrustAnchor(f.options(genesis)), /tip mismatch/);

  const currentInstance = new ExternalTrustAnchor(f.options(first.recordDigest));
  const second = currentInstance.publishStreamHeadDurably(secondInput, hostPin);
  assert.equal(hostTip, second.recordDigest);
  assert.equal(handoffs, 2);
  assert.equal(recordValues(f.trustRoot).length, 2);
  assert.equal(currentInstance.verifyStreamHead(firstInput).recordDigest, first.recordDigest);
});

test('separate process durable publishers have one winner and one matching host pin', async (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const tipPath = join(f.base, 'concurrent-host-tip-pin');
  writeFileSync(tipPath, genesis, { mode: 0o600 });
  const configFor = (runId: string, nonce: string) => ({
    mode: 'durable-publish',
    options: f.options(genesis),
    input: evidenceInput(evidenceHead(f.sources.evidence, runId, nonce)),
    tipPath,
  });
  const results = await Promise.all([
    runModuleChild(configFor(RUN_ID, 'process-a')),
    runModuleChild(configFor(OTHER_RUN_ID, 'process-b')),
  ]);
  const winners = results.filter((result) => result.status === 0);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.status !== 0).length, 1, JSON.stringify(results));
  const winner = JSON.parse(winners[0]!.stdout) as { tip: string };
  assert.equal(readFileSync(tipPath, 'utf8'), winner.tip);
  assert.equal(recordValues(f.trustRoot).length, 1);
  const verified = verifyAnchorChain(recordValues(f.trustRoot), {
    pinnedPublicKeyPem: f.pinnedPublicKeyPem,
    epochId: f.epochId,
    pinnedTipDigest: winner.tip,
  });
  assert.equal(verified.tipDigest, winner.tip);
});

test('durable handoff errors expose the committed digest and never roll back or retry on a stale pin', (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const firstInput = evidenceInput(evidenceHead(f.sources.evidence, RUN_ID, 'handoff-error-a'));
  const secondInput = evidenceInput(evidenceHead(f.sources.evidence, OTHER_RUN_ID, 'handoff-error-b'));
  let hostTip = genesis;
  const hostPin: DurableExternalTipPin = {
    current: () => hostTip,
    compareAndSet: () => { throw new Error('host storage unavailable'); },
  };
  let handoffError: unknown;
  try {
    f.anchor.publishStreamHeadDurably(firstInput, hostPin);
  } catch (error) {
    handoffError = error;
  }
  assert.ok(handoffError instanceof DurableTipPinHandoffError);
  assert.equal(handoffError.anchorCommitted, true);
  assert.equal(handoffError.externalPinOutcome, 'unknown');
  assert.match(handoffError.newRecordDigest, /^[a-f0-9]{64}$/);
  assert.equal(handoffError.oldTipDigest, genesis);
  assert.equal(hostTip, genesis);
  assert.equal(recordValues(f.trustRoot).length, 1);
  assert.throws(() => f.anchor.current(), (error) => error === handoffError);
  assert.throws(
    () => f.anchor.publishStreamHeadDurably(secondInput, hostPin),
    (error) => error === handoffError,
  );
  assert.equal(recordValues(f.trustRoot).length, 1);
  assert.throws(() => new ExternalTrustAnchor(f.options(genesis)), /tip mismatch/);
  const restarted = new ExternalTrustAnchor(f.options(handoffError.newRecordDigest));
  assert.equal(restarted.verifyStreamHead(firstInput).recordDigest, handoffError.newRecordDigest);
  assert.throws(() => restarted.publishStreamHeadDurably(secondInput, hostPin), /stale/);
  assert.equal(recordValues(f.trustRoot).length, 1);

  hostTip = handoffError.newRecordDigest;
  const invalidReceiptPin: DurableExternalTipPin = {
    current: () => hostTip,
    compareAndSet: (expected, next) => {
      hostTip = next;
      return { expectedGlobalOldTip: expected, newRecordDigest: '0'.repeat(64) };
    },
  };
  let invalidReceiptError: unknown;
  try {
    restarted.publishStreamHeadDurably(secondInput, invalidReceiptPin);
  } catch (error) {
    invalidReceiptError = error;
  }
  assert.ok(invalidReceiptError instanceof DurableTipPinHandoffError);
  assert.equal(invalidReceiptError.oldTipDigest, handoffError.newRecordDigest);
  assert.equal(hostTip, invalidReceiptError.newRecordDigest);
  assert.equal(recordValues(f.trustRoot).length, 2);
  assert.throws(() => restarted.current(), (error) => error === invalidReceiptError);
});

test('post-link filesystem failure preserves its dedicated error and all commit artifacts', async (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const tipPath = join(f.base, 'post-link-host-tip-pin');
  writeFileSync(tipPath, genesis, { mode: 0o600 });
  const input = evidenceInput(evidenceHead(f.sources.evidence, RUN_ID, 'post-link-error'));
  const child = await runModuleChild({
    mode: 'durable-crash',
    postLinkError: true,
    options: f.options(genesis),
    input,
    tipPath,
  });
  assert.equal(child.status, 2, JSON.stringify(child));
  assert.match(child.stdout, /DurableTipPinHandoffError/);
  assert.match(child.stdout, /injected post-link fsync failure/);
  assert.equal(readFileSync(tipPath, 'utf8'), genesis);
  const names = readdirSync(f.recordsPath).sort();
  const finalNames = names.filter((name) => /^\d{20}-[a-f0-9]{64}\.json$/.test(name));
  assert.equal(finalNames.length, 1, JSON.stringify(names));
  assert.equal(names.some((name) => name.startsWith('.') && name.endsWith('.tmp')), true);
  const committedDigest = basename(finalNames[0]!, '.json').slice(21);
  assert.match(child.stdout, new RegExp(committedDigest));
  assert.throws(() => new ExternalTrustAnchor(f.options(genesis)), /unexpected|tip mismatch/);
  assert.equal(readFileSync(tipPath, 'utf8'), genesis);
  assert.deepEqual(readdirSync(f.recordsPath).sort(), names);
});

test('dedicated handoff error survives a simultaneous lock-release failure', (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const lockPath = join(f.trustRoot, 'anchor.lock');
  const input = evidenceInput(evidenceHead(f.sources.evidence, RUN_ID, 'dual-failure'));
  const hostPin: DurableExternalTipPin = {
    current: () => genesis,
    compareAndSet: () => {
      rmSync(lockPath, { force: true });
      writeFileSync(lockPath, 'replacement-lock', { mode: 0o600 });
      throw new Error('host and lock release both fail');
    },
  };
  let handoffError: unknown;
  try {
    f.anchor.publishStreamHeadDurably(input, hostPin);
  } catch (error) {
    handoffError = error;
  }
  assert.ok(handoffError instanceof DurableTipPinHandoffError);
  assert.equal(handoffError.oldTipDigest, genesis);
  assert.match(handoffError.newRecordDigest, /^[a-f0-9]{64}$/);
  assert.ok(handoffError.lockReleaseError instanceof Error);
  assert.equal(readFileSync(lockPath, 'utf8'), 'replacement-lock');
  assert.equal(recordValues(f.trustRoot).length, 1);
  assert.throws(() => f.anchor.current(), (error) => error === handoffError);
  assert.equal(readFileSync(lockPath, 'utf8'), 'replacement-lock');
});

test('real crash before external pin persistence preserves the record and lock without cleanup', async (t) => {
  const f = fixture(t);
  const genesis = trustAnchorGenesisTip(f.epochId);
  const tipPath = join(f.base, 'host-tip-pin');
  writeFileSync(tipPath, genesis, { mode: 0o600 });
  const input = evidenceInput(evidenceHead(f.sources.evidence, RUN_ID, 'real-crash'));
  const child = await runModuleChild({
    mode: 'durable-crash',
    options: f.options(genesis),
    input,
    tipPath,
  });
  assert.equal(child.status, 23, JSON.stringify(child));
  assert.equal(readFileSync(tipPath, 'utf8'), genesis);
  const names = readdirSync(f.recordsPath).sort();
  assert.equal(names.length, 1);
  const recordPath = join(f.recordsPath, names[0]!);
  const recordBytes = readFileSync(recordPath);
  const committedDigest = basename(names[0]!, '.json').slice(21);
  const verified = verifyAnchorChain(recordValues(f.trustRoot), {
    pinnedPublicKeyPem: f.pinnedPublicKeyPem,
    epochId: f.epochId,
    pinnedTipDigest: committedDigest,
  });
  assert.equal(verified.tipDigest, committedDigest);
  const lockPath = join(f.trustRoot, 'anchor.lock');
  const lockBytes = readFileSync(lockPath);
  assert.throws(() => new ExternalTrustAnchor(f.options(genesis)), /lock exists|operator recovery/);
  assert.throws(() => new ExternalTrustAnchor(f.options(committedDigest)), /lock exists|operator recovery/);
  assert.equal(readFileSync(lockPath).equals(lockBytes), true);
  assert.equal(readFileSync(recordPath).equals(recordBytes), true);
  assert.equal(readFileSync(tipPath, 'utf8'), genesis);
});

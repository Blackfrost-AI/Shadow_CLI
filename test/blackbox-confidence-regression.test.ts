import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BlackboxRunResources,
  ResourceConflictError,
  zeroUsage,
  type ResourceUsage,
  type SettlementInput,
} from '../src/security/blackbox/resources.js';
import {
  CustodyError,
  provisionSecretStore,
  type SignatureContext,
} from '../src/security/blackbox/secretStore.js';

const digest = (character: string): string => character.repeat(64);

function usage(overrides: Partial<ResourceUsage> = {}): ResourceUsage {
  return { ...zeroUsage(), requests: 1n, bytes: 7n, ...overrides };
}

test('unknown abort confidence survives settlement, replay, and restart without changing the retry key', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-confidence-')));
  const path = join(base, 'resources.sqlite');
  let store = new BlackboxRunResources(path, { ownerId: 'owner-confidence' });
  try {
    const root = store.createRoot({
      runId: 'run_confidence',
      maxDepth: 0,
      allowDelegation: false,
      limits: {
        inputTokens: 100n,
        outputTokens: 100n,
        costMicros: 1_000_000n,
        requests: 10n,
        bytes: 1_000n,
      },
    });
    const lease = store.issueOperation(root);
    store.reserve(lease, {
      role: 'worker', depth: 0, kind: 'http',
      estimate: usage({ bytes: 10n }),
      requestHash: digest('a'),
    });
    store.cancel(lease, {
      observed: usage({ bytes: 5n, costConfidence: 'unknown', byteConfidence: 'unknown' }),
      evidenceHash: digest('b'),
      remoteOutcome: 'aborted',
    });
    assert.equal(store.snapshot(root).quarantineReason, 'actual_bytes_unknown');

    // The caller supplies a larger numeric lower bound marked known. The
    // durable actual must remain conservative because the abort was unknown.
    const input: SettlementInput = {
      actual: usage({ byteConfidence: 'known' }),
      evidenceHash: digest('c'),
      remoteOutcome: 'unknown',
    };
    const first = store.settle(lease, input);
    assert.equal(first.actual.costConfidence, 'unknown');
    assert.equal(first.actual.byteConfidence, 'unknown');
    assert.equal(first.withinCeilings, false);
    assert.equal(store.settle(lease, input).settlementId, first.settlementId);
    assert.throws(
      () => store.settle(lease, { ...input, actual: usage({ bytes: 8n, byteConfidence: 'known' }) }),
      ResourceConflictError,
    );
    store.close();

    store = new BlackboxRunResources(path, { ownerId: 'owner-confidence-restart' });
    const replayed = store.settle(lease, input);
    assert.equal(replayed.settlementId, first.settlementId);
    assert.equal(replayed.actual.costConfidence, 'unknown');
    assert.equal(replayed.actual.byteConfidence, 'unknown');
    const snapshot = store.snapshot(root);
    assert.equal(snapshot.settled.costConfidence, 'unknown');
    assert.equal(snapshot.settled.byteConfidence, 'unknown');
    assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
    assert.equal(snapshot.withinCeilings, false);
  } finally {
    try { store.close(); } catch { /* preserve the original assertion */ }
    rmSync(base, { recursive: true, force: true });
  }
});

test('template-qualified signatures are template-bound and explicit undefined remains legacy-compatible', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-template-signature-')));
  const store = provisionSecretStore({
    operatorRoot: join(base, 'operator'),
    workerRoots: [join(base, 'worker')],
  });
  try {
    const legacy: SignatureContext = {
      runId: 'run-A',
      policyGeneration: 1,
      policyDigest: digest('1'),
      role: 'worker',
      identity: 'user-A',
      origin: 'https://target.test',
      method: 'POST',
      bodySha256: digest('2'),
      recordType: 'observation',
      sequence: 0,
      previousSha256: digest('0'),
    };
    const bytes = Buffer.from('signed-template-regression');
    const legacySignature = store.signEvidence(bytes, legacy);
    assert.equal(store.verifyEvidenceSignature(bytes, legacy, legacySignature), true);
    assert.equal(
      store.verifyEvidenceSignature(bytes, { ...legacy, templateId: undefined }, legacySignature),
      true,
      'an explicitly undefined optional field has the legacy meaning and bytes',
    );

    const first = { ...legacy, templateId: 'first' };
    const signature = store.signEvidence(bytes, first);
    assert.equal(store.verifyEvidenceSignature(bytes, first, signature), true);
    assert.throws(
      () => store.verifyEvidenceSignature(bytes, { ...first, templateId: 'second' }, signature),
      CustodyError,
    );
    assert.throws(() => store.verifyEvidenceSignature(bytes, legacy, signature), CustodyError);
  } finally {
    try { store.destroy(); } catch { /* preserve the original assertion */ }
    rmSync(base, { recursive: true, force: true });
  }
});

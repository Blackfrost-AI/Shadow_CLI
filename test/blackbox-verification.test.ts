import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateComparator, evaluateHostComparator, aggregateVerification } from '../src/security/blackbox/verification.js';
import type { EngagementSpec, EvidenceReceipt, RunCapability, SignedEvidenceHead } from '../src/security/blackbox/contract.js';
import type { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import type { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';

const now = 1_800_000_000_000;
const spec = {
  version: 'blackbox-v1', engagementId: 'engagement_test', operatorRoot: '/operator', policyGeneration: 2,
  policyDigest: 'a'.repeat(64), targets: [{ origin: 'https://example.test', pathPrefix: '/' }], excludedTargets: [],
  allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false, allowRequestOverrides: false,
  maxRedirects: 0, maxRequests: 10, maxBytes: 10000, maxRounds: 1, maxDepth: 0, maxWallClockSec: 60,
  maxTokens: 1000, providerProfiles: ['trusted'], identities: [], requestTemplates: [], trustedEvidenceHeadPath: '/anchor/head.json',
  comparators: [{
    id: 'idor', description: 'A/B object authorization', baselineTemplateId: 'baseline', testTemplateId: 'test',
    baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_b', expect: 'status_differential',
    expectedBaselineStatus: 200, expectedTestStatus: 403, impact: 'authorization_bypass',
  }],
} as EngagementSpec;

function receipt(overrides: Partial<EvidenceReceipt> = {}): EvidenceReceipt {
  return {
    version: 'blackbox-v1', receiptId: `receipt_${'1'.repeat(32)}`, runId: `run_${'2'.repeat(32)}`,
    engagementId: spec.engagementId, policyGeneration: 2, policyDigest: spec.policyDigest, kind: 'observation',
    identityHandle: 'identity_a', templateId: 'baseline', requestedAt: now - 1000, completedAt: now - 500,
    method: 'GET', url: 'https://example.test/object', status: 200, headers: {}, bodySha256: 'b'.repeat(64),
    bodyBytes: 10, truncated: false, elapsedMs: 1, parentReceiptIds: [], previousHead: null, sequence: 0,
    headHash: 'c'.repeat(64), signature: 'aa', ...overrides,
  };
}

function input(overrides: Partial<Parameters<typeof evaluateComparator>[0]> = {}) {
  return {
    spec, comparatorId: 'idor', baseline: receipt(),
    test: receipt({ receiptId: `receipt_${'3'.repeat(32)}`, identityHandle: 'identity_b', templateId: 'test', status: 403, completedAt: now - 100, sequence: 1 }),
    evidenceValid: true, now, ...overrides,
  };
}

test('a differential alone is observation_reproduced, not security impact', () => {
  const result = evaluateComparator(input());
  assert.equal(result.status, 'observation_reproduced');
  assert.equal(result.observationReproduced, true);
  assert.equal(result.impactVerified, false);
});

test('only explicit operator impact confirmation advances a verified impact', () => {
  const result = evaluateComparator(input({ operatorImpactConfirmed: true }));
  assert.equal(result.status, 'security_impact_verified');
  assert.equal(result.impactVerified, true);
});

test('invalid evidence, wrong bindings, stale retests, and denied receipts fail closed', () => {
  const invalid = evaluateComparator(input({ evidenceValid: false, evidenceReason: 'https://user:secret@target.test/private?token=canary' }));
  assert.equal(invalid.status, 'denied');
  assert.equal(JSON.stringify(invalid).includes('canary'), false);
  assert.equal(evaluateComparator(input({ evidenceValid: false })).status, 'denied');
  assert.equal(evaluateComparator(input({ baseline: receipt({ policyGeneration: 1 }) })).status, 'stale');
  assert.equal(evaluateComparator(input({ test: receipt({ receiptId: `receipt_${'3'.repeat(32)}`, identityHandle: 'identity_b', templateId: 'test', status: 403, completedAt: now - 100, sequence: 1, denialCode: 'target_denied' }) })).status, 'inconclusive');
  assert.equal(evaluateComparator(input({ test: receipt({ receiptId: `receipt_${'3'.repeat(32)}`, identityHandle: 'identity_b', templateId: 'test', status: 403, completedAt: now - 100_000, sequence: 1 }) })).status, 'stale');
  assert.equal(evaluateComparator(input({ comparatorId: 'missing' })).status, 'denied');
});

test('wrong expected status or relation is refuted, never silently passed', () => {
  const wrong = evaluateComparator(input({ test: receipt({ receiptId: `receipt_${'3'.repeat(32)}`, identityHandle: 'identity_b', templateId: 'test', status: 200, completedAt: now - 100, sequence: 1 }) }));
  assert.equal(wrong.status, 'refuted');
  const aggregate = aggregateVerification([wrong, evaluateComparator(input())]);
  assert.equal(aggregate, 'refuted');
});

const capability: RunCapability = {
  version: 'blackbox-v1', runId: `run_${'2'.repeat(32)}`, engagementId: spec.engagementId,
  policyGeneration: 2, policyDigest: spec.policyDigest, nonce: 'd'.repeat(64),
  issuedAt: now - 1000, expiresAt: now + 100000, maxDepth: 0,
  publicKeyId: 'host-key', signature: 'aa',
};
const head: SignedEvidenceHead = {
  version: 'blackbox-v1', runId: capability.runId, policyGeneration: 2, policyDigest: spec.policyDigest,
  sequence: 1, headHash: 'e'.repeat(64), receiptCount: 2, createdAt: now,
  publicKeyId: 'host-key', signature: 'bb',
};

function hostFixture(overrides: { receipts?: EvidenceReceipt[]; valid?: boolean; head?: SignedEvidenceHead } = {}) {
  const receipts = overrides.receipts ?? [receipt(), receipt({
    receiptId: `receipt_${'3'.repeat(32)}`, identityHandle: 'identity_b', templateId: 'test',
    status: 403, completedAt: now - 100, sequence: 1, previousHead: 'c'.repeat(64),
  })];
  let reads = 0;
  const evidence = {
    runId: capability.runId, engagementId: spec.engagementId,
    policyGeneration: 2, policyDigest: spec.policyDigest,
    readReceipts: () => { reads++; return receipts; },
    verifySnapshot: () => {
      if (overrides.valid === false) throw new Error('fixture evidence is invalid');
      return { receipts, head: overrides.head ?? head };
    },
    verify: () => ({ valid: overrides.valid ?? true, receiptCount: receipts.length, head: overrides.head ?? head }),
  } as unknown as BlackboxEvidenceStore;
  const policyStore = { authorize: () => spec } as unknown as BlackboxPolicyStore;
  return { evidence, policyStore, receipts, reads: () => reads };
}

function hostInput(fixture: ReturnType<typeof hostFixture>, overrides: Record<string, unknown> = {}) {
  return {
    policyStore: fixture.policyStore, evidence: fixture.evidence, capability,
    comparatorId: 'idor', baselineReceiptId: fixture.receipts[0]!.receiptId,
    testReceiptId: fixture.receipts[1]!.receiptId, now, ...overrides,
  };
}

test('host comparator selects receipts only from the authenticated snapshot', () => {
  const fixture = hostFixture();
  const result = evaluateHostComparator(hostInput(fixture));
  assert.equal(result.status, 'observation_reproduced');
  assert.equal(result.impactVerified, false);
  const impact = evaluateHostComparator(hostInput(fixture, { operatorImpactConfirmed: true }));
  assert.equal(impact.status, 'security_impact_verified');
});

test('host comparator rejects forged receipt IDs, invalid evidence, and binding mismatches', () => {
  const fixture = hostFixture();
  assert.equal(evaluateHostComparator(hostInput(fixture, { baselineReceiptId: `receipt_${'f'.repeat(32)}` })).status, 'denied');
  assert.equal(evaluateHostComparator(hostInput(hostFixture({ valid: false }))).status, 'denied');
  const wrongHead = hostFixture({ head: { ...head, runId: `run_${'f'.repeat(32)}` } });
  assert.equal(evaluateHostComparator(hostInput(wrongHead)).status, 'denied');
  const wrongPolicy = hostFixture();
  const wrongCapability = { ...capability, policyGeneration: 99 };
  assert.equal(evaluateHostComparator(hostInput(wrongPolicy, { capability: wrongCapability })).status, 'denied');
});

test('host comparator rejects a same-length alternating A/B snapshot that was not authenticated', () => {
  const first = receipt();
  const second = receipt({ receiptId: `receipt_${'3'.repeat(32)}`, identityHandle: 'identity_b', templateId: 'test', status: 403, completedAt: now - 100, sequence: 1 });
  const fixture = hostFixture();
  // Model the oldsplit-read failure: external reads alternate A/B while the
  // verifier internally authenticates A. The atomic API must return A itself,
  // never whichever array a later external read happens to return.
  const evidence = {
    ...fixture.evidence,
    readReceipts: () => [second, first],
    verifySnapshot: () => ({ receipts: fixture.receipts, head }),
  } as unknown as BlackboxEvidenceStore;
  const result = evaluateHostComparator({
    policyStore: fixture.policyStore, evidence, capability, comparatorId: 'idor',
    baselineReceiptId: first.receiptId, testReceiptId: second.receiptId, now,
  });
  assert.equal(result.status, 'observation_reproduced');
  assert.equal(result.observationReproduced, true);
});

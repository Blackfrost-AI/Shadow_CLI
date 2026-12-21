import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  BlackboxEvidenceReferences,
  receiptReferenceContext,
} from '../src/security/blackbox/references.js';
import { BlackboxClaimStore } from '../src/security/blackbox/claims.js';
import {
  makeProjectedBlackboxHttpTool,
  makeBlackboxEvidenceTool,
} from '../src/security/blackbox/modelTools.js';
import type { BlackboxHttpBroker, BrokerRequestResult } from '../src/security/blackbox/httpBroker.js';
import type { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import type { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import type { EngagementSpec, EvidenceReceipt, RunCapability } from '../src/security/blackbox/contract.js';
import { sha256 } from '../src/security/blackbox/contract.js';
import type { ToolContext } from '../src/tools/types.js';

const now = 1_800_000_000_000;
const capability: RunCapability = {
  version: 'blackbox-v1', runId: `run_${'a'.repeat(32)}`, engagementId: 'engagement_test',
  policyGeneration: 4, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
  issuedAt: now - 1000, expiresAt: now + 100000, maxDepth: 0,
  publicKeyId: 'host-key', signature: 'aa',
};
const otherCapability = { ...capability, runId: `run_${'d'.repeat(32)}`, nonce: 'e'.repeat(64) };
const receipt: EvidenceReceipt = {
  version: 'blackbox-v1', receiptId: `receipt_${'1'.repeat(32)}`, runId: capability.runId,
  engagementId: capability.engagementId, policyGeneration: 4, policyDigest: capability.policyDigest,
  kind: 'observation', identityHandle: 'identity_a', templateId: 'template', requestedAt: now - 10,
  completedAt: now - 5, method: 'GET', url: 'https://target.test/private?token=raw-query-canary',
  status: 200, headers: { 'content-type': 'application/json', 'x-secret': 'raw-header-canary' },
  bodySha256: sha256('raw-body-canary'), bodyPreview: 'raw-body-canary', bodyBytes: 15,
  truncated: false, elapsedMs: 5, parentReceiptIds: [], previousHead: null, sequence: 0,
  headHash: 'f'.repeat(64), signature: 'bb',
};
const spec = {
  version: 'blackbox-v1', engagementId: capability.engagementId, operatorRoot: '/operator',
  policyGeneration: 4, policyDigest: capability.policyDigest,
  targets: [{ origin: 'https://target.test', pathPrefix: '/' }], excludedTargets: [],
  allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false,
  allowRequestOverrides: false, maxRedirects: 0, maxRequests: 10, maxBytes: 10000,
  maxRounds: 1, maxDepth: 0, maxWallClockSec: 60, maxTokens: 1000,
  providerProfiles: ['trusted'], identities: [], requestTemplates: [], comparators: [],
  trustedEvidenceHeadPath: '/anchor/head.json',
} as EngagementSpec;
const ctx = { workspaceRoot: '/unused', signal: new AbortController().signal, dryRun: false, log: () => {} } as ToolContext;

function brokerResult(): BrokerRequestResult {
  return {
    receipts: [receipt], finalStatus: 200, finalUrl: receipt.url, finalMethod: 'GET',
    bodyPreview: receipt.bodyPreview!, bodyBytes: receipt.bodyBytes, totalBodyBytes: receipt.bodyBytes,
    truncated: false, survivingSideEffects: [], socketAttempted: true,
  };
}

const signedHead = {
  version: 'blackbox-v1', runId: capability.runId, policyGeneration: capability.policyGeneration,
  policyDigest: capability.policyDigest, sequence: 0, headHash: receipt.headHash,
  receiptCount: 1, createdAt: now, publicKeyId: 'host-key', signature: 'cc',
} as const;

function fakeEvidence() {
  return {
    runId: capability.runId, engagementId: capability.engagementId,
    policyGeneration: capability.policyGeneration, policyDigest: capability.policyDigest,
    verifySnapshot: () => ({ receipts: [receipt], head: signedHead }),
    verify: () => ({ valid: true, receiptCount: 1, head: signedHead }),
    readReceipts: () => [receipt],
  } as unknown as BlackboxEvidenceStore;
}

function fakePolicy() {
  return {
    authorize: () => spec,
    authorizeSnapshot: () => spec,
  } as unknown as BlackboxPolicyStore;
}

test('opaque evidence references are bound to the complete capability', () => {
  const references = new BlackboxEvidenceReferences(capability);
  const workerContext = receiptReferenceContext('worker', receipt);
  const reference = references.issue(receipt, workerContext);
  assert.match(reference, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(references.resolve(reference, capability, workerContext), receipt.receiptId);
  assert.throws(() => references.resolve(reference, otherCapability, workerContext), /capability binding mismatch/);
  assert.throws(() => references.resolve(reference, capability, receiptReferenceContext('verifier', receipt)), /role binding mismatch/);
  assert.throws(() => references.resolve(reference, capability, { ...workerContext, identityHandle: 'identity_b' }), /binding mismatch/);
  assert.throws(() => references.resolve(reference, capability, { ...workerContext, origin: 'https://other.test' }), /binding mismatch/);
  assert.throws(() => references.issue({ ...receipt, bodyPreview: 'altered' }, workerContext), /content mismatch/);
  assert.throws(() => references.issue({ ...receipt, policyGeneration: 99 }, workerContext), /receipt binding mismatch/);
});

test('projected HTTP tool returns no raw receipt data, URL secrets, body, or receipt IDs', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const broker = { request: async () => ({ result: {}, data: brokerResult() }) } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: fakePolicy(), evidence: fakeEvidence(),
  });
  const result = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.data, undefined);
  assert.equal(result.summaryOnly, true);
  const serialized = JSON.stringify(result);
  assert.match(result.summary, /UNTRUSTED CONTENT/);
  for (const forbidden of [receipt.receiptId, 'raw-query-canary', 'raw-header-canary', 'raw-body-canary', '/private']) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test('evidence reader verifies the chain and exposes only fixed projections and opaque refs', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const reference = references.issue(receipt, receiptReferenceContext('verifier', receipt));
  const tool = makeBlackboxEvidenceTool({
    policyStore: fakePolicy(), evidence: fakeEvidence(), references, capability,
    role: 'verifier', toolName: 'blackbox_evidence_read',
  });
  const result = await tool.run({ capability, role: 'verifier', evidenceRefs: [reference], maxReceipts: 20 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.data, undefined);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(receipt.receiptId), false);
  assert.equal(serialized.includes('raw-body-canary'), false);
  assert.equal(serialized.includes('raw-query-canary'), false);
  assert.match(result.summary, /blackbox.provider-response.v1/);
});

test('claim store mints IDs, validates references, and records opinions as assertions', () => {
  const root = mkdtempSync(join(process.cwd(), '.shadow', 'blackbox-claims-test-'));
  try {
    const references = new BlackboxEvidenceReferences(capability);
    const reference = references.issue(receipt, receiptReferenceContext('worker', receipt));
    const claims = new BlackboxClaimStore({
      operatorRoot: root, capability, policyStore: fakePolicy(), evidence: fakeEvidence(), references, now: () => now,
    });
    const claim = claims.submit({
      capability, role: 'worker', kind: 'finding_claim', title: 'Possible IDOR',
      description: 'model assertion, not an observation', evidenceRefs: [reference],
    });
    assert.match(claim.claimId, /^claim_[a-f0-9]{32}$/);
    assert.match(claim.findingId, /^finding_[a-f0-9]{32}$/);
    assert.equal(claim.authenticity, 'model_assertion_not_observation');
    assert.deepEqual(claim.receiptIds, [receipt.receiptId]);
    const opinion = claims.recordOpinion({
      capability, role: 'verifier', kind: 'verifier_opinion', title: 'Opinion',
      description: 'retest recommended', evidenceRefs: [reference], parentClaimId: claim.claimId,
    });
    assert.equal(opinion.findingId, claim.findingId);
    assert.equal(opinion.parentClaimId, claim.claimId);
    assert.throws(() => claims.submit({
      capability: otherCapability, role: 'worker', kind: 'finding_claim', title: 'Bad',
      description: 'bad', evidenceRefs: [reference],
    }), /capability binding mismatch/);
    const persisted = readFileSync(claims.path, 'utf8');
    assert.equal(persisted.includes('raw-body-canary'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('projection fails closed when the evidence chain is invalid', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const evidence = fakeEvidence();
  (evidence as unknown as { verifySnapshot: () => never }).verifySnapshot = () => { throw new Error('tampered'); };
  const tool = makeBlackboxEvidenceTool({
    policyStore: fakePolicy(), evidence, references, capability,
    role: 'verifier', toolName: 'blackbox_evidence_read',
  });
  const result = await tool.run({ capability, role: 'verifier', maxReceipts: 20 }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.data, undefined);
});

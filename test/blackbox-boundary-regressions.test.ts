import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { makeConductorDispatcher } from '../src/agent/conductorDispatcher.js';
import { BlackboxEvidenceReferences, receiptReferenceContext } from '../src/security/blackbox/references.js';
import { makeProjectedBlackboxHttpTool, makeBlackboxClaimTool } from '../src/security/blackbox/modelTools.js';
import { BlackboxClaimStore } from '../src/security/blackbox/claims.js';
import type { BlackboxHttpBroker, BrokerRequestResult } from '../src/security/blackbox/httpBroker.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import { BlackboxPolicyStore, type PolicyInput } from '../src/security/blackbox/policyStore.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import type { EngagementSpec, EvidenceReceipt, RunCapability } from '../src/security/blackbox/contract.js';
import { sha256 } from '../src/security/blackbox/contract.js';
import type { Tool, ToolContext } from '../src/tools/types.js';
import { ok } from '../src/tools/types.js';

const now = 1_800_000_000_000;
const capability: RunCapability = {
  version: 'blackbox-v1', runId: `run_${'a'.repeat(32)}`, engagementId: 'engagement_test',
  policyGeneration: 1, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
  issuedAt: now - 1000, expiresAt: now + 100000, maxDepth: 0, publicKeyId: 'key', signature: 'aa',
};
const receipt: EvidenceReceipt = {
  version: 'blackbox-v1', receiptId: `receipt_${'1'.repeat(32)}`, runId: capability.runId,
  engagementId: capability.engagementId, policyGeneration: 1, policyDigest: capability.policyDigest,
  kind: 'observation', identityHandle: 'identity_a', templateId: 'template', requestedAt: now - 10,
  completedAt: now - 5, method: 'GET', url: 'https://target.test/private?secret=query-canary',
  status: 200, headers: { 'content-type': 'text/plain' }, bodySha256: sha256('body-canary'),
  bodyPreview: 'body-canary', bodyBytes: 11, truncated: false, elapsedMs: 5,
  parentReceiptIds: [], previousHead: null, sequence: 0, headHash: 'd'.repeat(64), signature: 'bb',
};
const spec = {
  version: 'blackbox-v1', engagementId: capability.engagementId, operatorRoot: '/operator',
  policyGeneration: 1, policyDigest: capability.policyDigest,
  targets: [{ origin: 'https://target.test', pathPrefix: '/' }], excludedTargets: [],
  allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false,
  allowRequestOverrides: false, maxRedirects: 0, maxRequests: 10, maxBytes: 10000,
  maxRounds: 1, maxDepth: 0, maxWallClockSec: 60, maxTokens: 1000,
  providerProfiles: ['trusted'], identities: [], requestTemplates: [], comparators: [],
  trustedEvidenceHeadPath: '/anchor/head.json',
} as EngagementSpec;
const ctx = { workspaceRoot: '/unused', signal: new AbortController().signal, dryRun: false, log: () => {} } as ToolContext;

function result(data: Partial<BrokerRequestResult> = {}): BrokerRequestResult {
  return {
    receipts: [receipt], finalStatus: 200, finalUrl: receipt.url, finalMethod: 'GET',
    bodyPreview: receipt.bodyPreview!, bodyBytes: receipt.bodyBytes, totalBodyBytes: receipt.bodyBytes,
    truncated: false, survivingSideEffects: [], socketAttempted: true, ...data,
  };
}
const signedHead = {
  version: 'blackbox-v1', runId: capability.runId, policyGeneration: 1,
  policyDigest: capability.policyDigest, sequence: 0, headHash: receipt.headHash,
  receiptCount: 1, createdAt: now, publicKeyId: 'key', signature: 'cc',
} as const;

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    runId: capability.runId, engagementId: capability.engagementId,
    policyGeneration: 1, policyDigest: capability.policyDigest,
    verifySnapshot: () => ({ receipts: [receipt], head: signedHead }),
    verify: () => ({ valid: true, receiptCount: 1, head: signedHead }),
    readReceipts: () => [receipt], ...overrides,
  } as unknown as BlackboxEvidenceStore;
}
const policy = {
  authorize: () => spec,
  authorizeSnapshot: () => spec,
} as unknown as BlackboxPolicyStore;

function legacy() {
  const calls: ConductorInput[] = [];
  const tool = {
    name: 'conductor', description: 'legacy', risk: 'read', inputSchema: z.any(),
    run: async (input: ConductorInput) => { calls.push(input); return ok('conductor', 'read', 0, 'legacy', {} as ConductorResult); },
  } as Tool<ConductorInput, ConductorResult>;
  return { tool, calls };
}

test('forged broker receipt cannot borrow a verified receipt identity or mint a reference', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const forged = { ...receipt, bodyPreview: 'forged-body', bodySha256: sha256('forged-body') };
  const broker = { request: async () => ({ result: {}, data: result({ receipts: [forged] }) }) } as unknown as BlackboxHttpBroker;
  let hostCallbacks = 0;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy, evidence: evidence(),
    onHostResult: () => { hostCallbacks++; },
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(hostCallbacks, 0, 'host callback must not run after failed verification');
  assert.throws(
    () => references.resolve('A'.repeat(43), capability, receiptReferenceContext('worker', receipt)),
    /unknown|expired/,
  );
});

test('broker denial is a failed ToolResult and still has no structured raw data', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const deniedReceipt = { ...receipt, kind: 'denial' as const, status: 0, denialCode: 'target_denied' };
  const data = result({ receipts: [deniedReceipt], finalStatus: 0, denial: { code: 'target_denied', reason: 'secret target reason' } });
  const broker = { request: async () => ({ result: {}, data }) } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy,
    evidence: evidence({ readReceipts: () => [deniedReceipt], verifySnapshot: () => ({ receipts: [deniedReceipt], head: signedHead }) }),
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'target_denied');
  assert.equal(response.data, undefined);
  assert.equal(JSON.stringify(response).includes('secret target reason'), false);
  assert.equal(response.meta?.risk, 'network');
});

test('dry-run denies before broker invocation and preserves network metadata', async () => {
  let calls = 0;
  const broker = { request: async () => { calls++; return { result: {}, data: result() }; } } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references: new BlackboxEvidenceReferences(capability), capability, role: 'worker',
    policyStore: policy, evidence: evidence(),
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, { ...ctx, dryRun: true });
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'dry_run_denied');
  assert.equal(response.meta?.risk, 'network');
  assert.equal(calls, 0);
});

test('hardened dispatcher errors do not echo adapter secrets or invoke legacy', async () => {
  const { tool: legacyTool, calls } = legacy();
  const dispatcher = makeConductorDispatcher({
    legacy: legacyTool,
    blackbox: async () => { throw new Error('https://user:password@target.test/private?token=secret-canary'); },
  });
  const response = await dispatcher.run({ version: 'blackbox-v1', capability, task: 'task', comparatorIds: ['cmp'] }, ctx);
  assert.equal(response.ok, false);
  assert.equal(JSON.stringify(response).includes('secret-canary'), false);
  assert.equal(JSON.stringify(response).includes('password'), false);
  assert.equal(calls.length, 0);
});

test('a present undefined version is ambiguous and never invokes legacy', async () => {
  const { tool: legacyTool, calls } = legacy();
  const dispatcher = makeConductorDispatcher({ legacy: legacyTool });
  const response = await dispatcher.run({ version: undefined, prompt: 'task' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'ambiguous_version');
  assert.equal(calls.length, 0);
});

test('denial codes and side-effect strings are restricted to fixed public values', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const deniedReceipt = {
    ...receipt, kind: 'denial' as const, status: 0,
    denialCode: 'secret-denial-canary',
  };
  const data = result({
    receipts: [deniedReceipt], finalStatus: 0,
    denial: { code: 'secret-denial-canary', reason: 'secret-reason-canary' },
    survivingSideEffects: ['secret-side-effect-canary'],
  });
  const broker = { request: async () => ({ result: {}, data }) } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy,
    evidence: evidence({ readReceipts: () => [deniedReceipt], verifySnapshot: () => ({ receipts: [deniedReceipt], head: signedHead }) }),
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'denied');
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes('secret-denial-canary'), false);
  assert.equal(serialized.includes('secret-side-effect-canary'), false);
  assert.equal(serialized.includes('secret-reason-canary'), false);
  assert.match(response.summary, /unknown_remote_effects/);
});

test('a received response retains both response and unknown-side-effect warnings', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const responseText = 'A remote response was received; remote side effects cannot be excluded.';
  const data = result({ survivingSideEffects: [responseText] });
  const broker = { request: async () => ({ result: {}, data }) } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy, evidence: evidence(),
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, true);
  assert.match(response.summary, /response_received/);
  assert.match(response.summary, /unknown_remote_effects/);
});

test('post-broker projection failure reports ambiguous remote effects and preserves host outcome', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  let hostCallbacks = 0;
  const broker = { request: async () => ({ result: {}, data: result() }) } as unknown as BlackboxHttpBroker;
  const invalidEvidence = evidence({ verifySnapshot: () => { throw new Error('tampered after send'); } });
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy, evidence: invalidEvidence,
    onHostResult: () => { hostCallbacks++; },
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'ambiguous_remote_effects');
  assert.equal(response.meta?.tool, 'blackbox_http_post_request');
  assert.match(response.summary, /unknown_remote_effects/);
  assert.equal(hostCallbacks, 0, 'unverified receipts must not reach host provenance callbacks');
});

test('authenticated host provenance survives projection failure while references stay unpublished', async () => {
  const broker = { request: async () => ({ result: {}, data: result() }) } as unknown as BlackboxHttpBroker;
  const measurement = makeProjectedBlackboxHttpTool({
    broker, references: new BlackboxEvidenceReferences(capability), capability, role: 'worker',
    policyStore: policy, evidence: evidence(),
  });
  const measured = await measurement.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(measured.ok, true);
  const handoffBytes = Buffer.byteLength(measured.summary, 'utf8');

  const references = new BlackboxEvidenceReferences(capability);
  const prepare = references.prepare.bind(references);
  let pendingReference = '';
  references.prepare = (receipt, context) => {
    const pending = prepare(receipt, context);
    pendingReference = pending.reference;
    return pending;
  };
  let hostCallbacks = 0;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy, evidence: evidence(),
    // The fixed projection fits, but adding the opaque reference and final
    // envelope crosses this exact boundary after prepare() has run.
    maxBytes: handoffBytes - 1, onHostResult: () => { hostCallbacks++; },
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'ambiguous_remote_effects');
  assert.equal(hostCallbacks, 1, 'authenticated host provenance must survive handoff failure');
  assert.notEqual(pendingReference, '');
  assert.throws(
    () => references.resolveHost(pendingReference, capability, 'worker'),
    /unknown or expired evidence reference/,
  );
});

test('claim projection failure has a distinct committed outcome with host-minted IDs', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-claim-outcome-')));
  const operatorRoot = join(base, 'operator');
  const trustedEvidenceHeadPath = join(base, 'trusted', 'evidence-head.json');
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const policySpec = policyStore.create({
    version: 'blackbox-v1', engagementId: 'engagement_claim_outcome', operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }], allowedMethods: ['GET'],
    maxRequests: 20, maxBytes: 100_000, maxWallClockSec: 60, maxTokens: 10_000,
    providerProfiles: ['host-only'],
    identities: [{ handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['template'] }],
    requestTemplates: [{ id: 'template', method: 'GET', url: receipt.url, headers: {}, replayable: true }],
    comparators: [], trustedEvidenceHeadPath,
  } as unknown as PolicyInput);
  const claimCapability = policyStore.issueCapability({
    engagementId: policySpec.engagementId, maxDepth: 0, ttlMs: 60_000, now: now - 1000,
  });
  const references = new BlackboxEvidenceReferences(claimCapability);
  const genuineEvidence = new BlackboxEvidenceStore({
    operatorRoot, runId: claimCapability.runId, engagementId: claimCapability.engagementId,
    policyGeneration: claimCapability.policyGeneration, policyDigest: claimCapability.policyDigest,
    trustedHeadPath: trustedEvidenceHeadPath, now: () => now,
  });
  genuineEvidence.provisionKeys();
  const authenticReceipt = genuineEvidence.appendObservation({
    kind: 'observation', identityHandle: 'identity_a', templateId: 'template',
    method: 'GET', url: receipt.url, status: 200, headers: {}, bodySha256: receipt.bodySha256,
    bodyBytes: receipt.bodyBytes, truncated: false, elapsedMs: 1, parentReceiptIds: [],
    requestedAt: now - 10, completedAt: now - 5,
  });
  const reference = references.issue(authenticReceipt, receiptReferenceContext('worker', authenticReceipt));
  const claims = new BlackboxClaimStore({
    operatorRoot, capability: claimCapability, policyStore, evidence: genuineEvidence, references,
    trustedClaimHeadPath: join(base, 'trusted', 'claim-head.json'), now: () => now,
  });
  claims.provisionKeys();
  try {
    const tool = makeBlackboxClaimTool({ claims, capability: claimCapability, maxBytes: 1 });
    const response = await tool.run({
      capability: claimCapability, role: 'worker', kind: 'finding_claim', title: 'Claim',
      description: 'A host assertion requiring evidence', evidenceRefs: [reference],
    }, ctx);
    assert.equal(response.ok, false);
    assert.equal(response.error?.code, 'claim_committed_projection_failed');
    assert.match(response.summary, /committed/);
    const persisted = readFileSync(claims.path, 'utf8').trim().split('\n');
    assert.equal(persisted.length, 1);
    const stored = JSON.parse(persisted[0]!) as { claimId: string; findingId: string };
    assert.match(response.summary, new RegExp(stored.claimId));
    assert.match(response.summary, new RegExp(stored.findingId));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('denial data that disagrees with its signed receipt fails before host callback', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const deniedReceipt = { ...receipt, kind: 'denial' as const, status: 0, denialCode: 'target_denied' };
  const data = result({
    receipts: [deniedReceipt], finalStatus: 0,
    denial: { code: 'method_denied', reason: 'mismatch' },
  });
  const broker = { request: async () => ({ result: {}, data }) } as unknown as BlackboxHttpBroker;
  let hostCallbacks = 0;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy,
    evidence: evidence({ readReceipts: () => [deniedReceipt], verifySnapshot: () => ({ receipts: [deniedReceipt], head: signedHead }) }),
    onHostResult: () => { hostCallbacks++; },
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'ambiguous_remote_effects');
  assert.equal(hostCallbacks, 0);
});

test('host callback mutation after authentication fails closed before projection', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const broker = { request: async () => ({ result: {}, data: result() }) } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy, evidence: evidence(),
    onHostResult: (data) => { data.finalUrl = 'https://attacker.test/mutated?secret=canary'; },
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'ambiguous_remote_effects');
  assert.equal(JSON.stringify(response).includes('attacker.test'), false);
  assert.equal(JSON.stringify(response).includes('canary'), false);
});

test('pre-socket projection failure is not mislabeled as ambiguous remote effects', async () => {
  const references = new BlackboxEvidenceReferences(capability);
  const deniedReceipt = { ...receipt, kind: 'denial' as const, status: 0, denialCode: 'target_denied' };
  const data = result({
    receipts: [deniedReceipt], finalStatus: 0, socketAttempted: false,
    denial: { code: 'target_denied', reason: 'denied before transport' },
  });
  const broker = { request: async () => ({ result: {}, data }) } as unknown as BlackboxHttpBroker;
  const tool = makeProjectedBlackboxHttpTool({
    broker, references, capability, role: 'worker', policyStore: policy,
    evidence: evidence({
      readReceipts: () => [deniedReceipt],
      verifySnapshot: () => { throw new Error('evidence unavailable before socket'); },
    }),
  });
  const response = await tool.run({ capability, role: 'worker', identityHandle: 'identity_a', templateId: 'template' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'projection_failed');
  assert.notEqual(response.error?.code, 'ambiguous_remote_effects');
  assert.equal(response.meta?.tool, 'blackbox_http');
});

test('unknown version error is fixed public text rather than echoing the supplied value', async () => {
  const { tool: legacyTool, calls } = legacy();
  const dispatcher = makeConductorDispatcher({ legacy: legacyTool });
  const response = await dispatcher.run({ version: 'secret-version-canary', prompt: 'task' }, ctx);
  assert.equal(response.ok, false);
  assert.equal(JSON.stringify(response).includes('secret-version-canary'), false);
  assert.equal(calls.length, 0);
});

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  blackboxResultSchema,
  canonicalJson,
  resolveBlackboxClaimHeadPath,
  resolveBlackboxEvidenceHeadPath,
  type BlackboxResult,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import type { BlackboxClaim } from '../src/security/blackbox/claims.js';
import type { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import { BlackboxEvidenceReferences } from '../src/security/blackbox/references.js';
import { BlackboxRunResources } from '../src/security/blackbox/resources.js';
import type { BlackboxRole } from '../src/security/blackbox/roles.js';
import type { ToolResult } from '../src/tools/types.js';
import type { CompletionRequest } from '../src/provider/provider.js';
import {
  E2E_CANARIES,
  E2E_COMPARATOR,
  E2E_ROLE_PROFILES,
  E2E_TASK,
  makeProductionE2eFixture,
  type ProductionE2eFixture,
} from './helpers/blackboxProductionE2e.js';

interface RegistryRow {
  state: string;
  result_json: string | null;
  root_id: string | null;
  root_secret: string | null;
}

function registryRow(f: ProductionE2eFixture): RegistryRow {
  const db = new DatabaseSync(join(f.base, 'durable', 'run-registry.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT state, result_json, root_id, root_secret FROM runs WHERE run_id = ?')
      .get(f.capability.runId) as unknown as RegistryRow;
  } finally {
    db.close();
  }
}

function signedStores(f: ProductionE2eFixture): {
  valid: boolean;
  evidence: ReturnType<BlackboxEvidenceStore['verifySnapshot']>;
  claims: BlackboxClaim[];
} {
  const evidenceStore = f.productionTrust.createEvidenceStore({
    operatorRoot: f.operatorRoot,
    runId: f.capability.runId,
    engagementId: f.spec.engagementId,
    policyGeneration: f.spec.policyGeneration,
    policyDigest: f.spec.policyDigest,
    trustedHeadPath: resolveBlackboxEvidenceHeadPath(f.spec, f.capability.runId, true),
  });
  const valid = evidenceStore.verify(Date.now()).valid;
  const evidence = evidenceStore.verifySnapshot(Date.now());
  const claimStore = f.productionTrust.createClaimStore({
    operatorRoot: f.operatorRoot,
    capability: f.capability,
    policyStore: f.policyStore,
    evidence: evidenceStore,
    references: new BlackboxEvidenceReferences(f.capability),
    trustedClaimHeadPath: resolveBlackboxClaimHeadPath(f.spec, f.capability.runId, true),
  });
  return { valid, evidence, claims: claimStore.readClaims() };
}

function parsedResult(result: ToolResult): BlackboxResult {
  assert.equal(result.ok, true, JSON.stringify(result));
  return blackboxResultSchema.parse(result.data);
}

function providerCalls(f: ProductionE2eFixture): number {
  return (Object.values(f.providers) as Array<{ calls: CompletionRequest[] }>)
    .reduce((count, provider) => count + provider.calls.length, 0);
}

function toolUses(f: ProductionE2eFixture): Array<{ id: string; name: string; input: unknown }> {
  const uses = new Map<string, { id: string; name: string; input: unknown }>();
  for (const provider of Object.values(f.providers)) {
    for (const request of provider.calls) {
      for (const message of request.messages) {
        for (const block of message.content) {
          if (block.type === 'tool_use') uses.set(block.id, { id: block.id, name: block.name, input: block.input });
        }
      }
    }
  }
  return [...uses.values()];
}

function assertCanariesAbsent(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const canary of Object.values(E2E_CANARIES)) {
    assert.equal(serialized.includes(canary), false, `model/public surface exposed ${canary}`);
  }
}

function assertNoNewSideEffects(f: ProductionE2eFixture, before: {
  providers: number;
  fetches: number;
  credentials: number;
  closes: number;
  resolutions: number;
  targets: number;
}): void {
  assert.equal(providerCalls(f), before.providers, 'replay/conflict dispatched another provider runtime');
  assert.equal(f.fetches(), before.fetches, 'replay/conflict dispatched another target request');
  assert.equal(f.credentialInputs.length, before.credentials, 'replay/conflict provisioned credentials again');
  assert.equal(f.credentialCloses(), before.closes, 'replay/conflict cleaned credentials again');
  assert.equal(f.profileResolutions(), before.resolutions, 'replay/conflict resolved role profiles again');
  assert.equal(f.targetRequests.length, before.targets, 'replay/conflict reached the loopback target again');
}

function sideEffectCounts(f: ProductionE2eFixture) {
  return {
    providers: providerCalls(f),
    fetches: f.fetches(),
    credentials: f.credentialInputs.length,
    closes: f.credentialCloses(),
    resolutions: f.profileResolutions(),
    targets: f.targetRequests.length,
  };
}

function assertCapability(input: unknown, capability: RunCapability): asserts input is Record<string, unknown> {
  assert(input && typeof input === 'object' && !Array.isArray(input));
  assert.deepEqual((input as Record<string, unknown>).capability, capability);
}

test('real terminal production composition executes signed IDOR E2E, durably replays, conflicts, and cleans up', async (t) => {
  const f = await makeProductionE2eFixture(t);
  const first = await f.run();

  // Inspect real side effects before asserting finalization so a host failure has precise evidence.
  assert.equal(f.targetRequests.length, 3, JSON.stringify(first));
  assert.deepEqual(f.targetRequests.map((request) => request.authorization ?? null), [
    `Bearer ${E2E_CANARIES.userA}`,
    null,
    `Bearer ${E2E_CANARIES.userB}`,
  ]);
  assert.deepEqual(f.targetRequests.map((request) => request.url), [
    '/records/user-a', '/records/user-a', '/records/user-a',
  ]);
  assert.equal(f.fetches(), 3);
  assert.equal(f.credentialInputs.length, 1);
  const provisioned = f.credentialInputs[0]!;
  assert.equal(provisioned.task, E2E_TASK);
  assert.deepEqual(provisioned.capability, f.capability);
  assert.deepEqual(provisioned.spec, f.spec);
  assert.deepEqual(provisioned.comparatorIds, [E2E_COMPARATOR]);
  assert.deepEqual(provisioned.request, { task: E2E_TASK, comparatorIds: [E2E_COMPARATOR] });
  assert.equal(provisioned.ctx.rootBudget, f.rootBudget, 'production substituted the host root budget');

  const uses = toolUses(f);
  const httpUses = uses.filter((use) => use.name === 'blackbox_http');
  assert.equal(httpUses.length, 3, JSON.stringify(uses));
  assert.deepEqual(httpUses.map((use) => {
    const input = use.input as Record<string, unknown>;
    return [input.role, input.identityHandle, input.templateId];
  }), [
    ['worker', 'identity_a', 'baseline'],
    ['worker', 'identity_anonymous', 'anonymous'],
    ['verifier', 'identity_b', 'test'],
  ]);
  for (const use of uses) assertCapability(use.input, f.capability);
  const claimUses = uses.filter((use) => use.name === 'blackbox_claim_submit');
  assert.equal(claimUses.length, 1);
  const claimInput = claimUses[0]!.input as Record<string, unknown>;
  assert.equal(claimInput.role, 'worker');
  assert.equal(claimInput.kind, 'finding_claim');
  assert.equal((claimInput.evidenceRefs as string[]).length, 2);
  assert.equal(JSON.stringify(f.providers.thinker.calls[0]).includes(E2E_TASK), true);
  assert.equal(JSON.stringify(f.providers.thinker.calls[0]).includes(f.capability.runId), true);

  const signed = signedStores(f);
  assert.equal(signed.valid, true);
  assert.equal(signed.evidence.receipts.length, 3);
  assert.deepEqual(signed.evidence.receipts.map((receipt) => receipt.status), [200, 401, 200]);
  assert.deepEqual(signed.evidence.receipts.map((receipt) => receipt.identityHandle), [
    'identity_a', 'identity_anonymous', 'identity_b',
  ]);
  assert.deepEqual(signed.evidence.receipts.map((receipt) => receipt.templateId), [
    'baseline', 'anonymous', 'test',
  ]);
  assert.equal(signed.claims.length, 2);
  assert.deepEqual(signed.claims.map((claim) => [claim.role, claim.kind]), [
    ['worker', 'finding_claim'],
    ['verifier', 'verifier_opinion'],
  ]);
  assert.equal(signed.claims[0]!.receiptIds.length, 2);
  assert.equal(signed.claims[1]!.parentClaimId, signed.claims[0]!.claimId);
  assert.deepEqual(signed.claims[1]!.receiptIds, [
    signed.evidence.receipts[0]!.receiptId,
    signed.evidence.receipts[2]!.receiptId,
  ]);
  assert.equal(signed.claims.every((claim) => claim.authenticity === 'model_assertion_not_observation'), true);

  assertCanariesAbsent(Object.values(f.providers).map((provider) => provider.calls));
  assertCanariesAbsent(first);
  assert.equal(JSON.stringify(signed.evidence).includes(E2E_CANARIES.userA), false);
  assert.equal(JSON.stringify(signed.evidence).includes(E2E_CANARIES.userB), false);
  assert.equal(JSON.stringify(signed.claims).includes(E2E_CANARIES.response), false);

  // Keep this as a success assertion: current production must not redefine finalization failure as passing.
  assert.equal(first.ok, true, JSON.stringify({ result: first, durableRegistry: registryRow(f) }));
  const firstResult = parsedResult(first);
  assert.equal(firstResult.executionStatus, 'completed');
  assert.equal(firstResult.verificationStatus, 'observation_reproduced');
  assert.notEqual(firstResult.verificationStatus, 'security_impact_verified');
  assert.equal(firstResult.runId, f.capability.runId);
  assert.deepEqual(firstResult.receiptIds, signed.evidence.receipts.map((receipt) => receipt.receiptId));
  assert.deepEqual(firstResult.claimIds, signed.claims.map((claim) => claim.claimId));
  assert.deepEqual(firstResult.findingIds, [signed.claims[0]!.findingId]);
  assert.deepEqual(firstResult.roster.map((entry) => [entry.role, entry.providerProfile]), [
    ['thinker', E2E_ROLE_PROFILES.thinker],
    ['worker', E2E_ROLE_PROFILES.worker],
    ['verifier', E2E_ROLE_PROFILES.verifier],
  ] satisfies Array<[BlackboxRole, string]>);
  assert.equal(firstResult.resourceUsage.costConfidence, 'known');
  assert.equal(firstResult.resourceUsage.requests, 10, 'seven provider calls plus three HTTP requests');

  const beforeReplay = sideEffectCounts(f);
  assert.equal(beforeReplay.providers, 7);
  assert.equal(beforeReplay.closes, 1);
  assert.equal(registryRow(f).state, 'completed');
  await f.recompose();
  const replay = await f.run();
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.deepEqual(parsedResult(replay), firstResult);
  assert.match(replay.summary, /replay/);
  assertNoNewSideEffects(f, beforeReplay);

  const conflict = await f.run(`${E2E_TASK} Changed without a new capability.`);
  assert.equal(conflict.ok, false);
  // The registry rejects the changed request fingerprint before provisioning. The current
  // public host projects that registry conflict as blackbox_failed; no legacy fallback is allowed.
  assert.equal(conflict.error?.code, 'blackbox_failed');
  assertNoNewSideEffects(f, beforeReplay);

  const durable = registryRow(f);
  assert.equal(durable.state, 'completed');
  assert.equal(durable.result_json, canonicalJson(firstResult));
  assert.equal(f.credentialCloses(), 1, 'credential custody cleanup must be exactly once');
  assert(durable.root_id && durable.root_secret);
  const resources = new BlackboxRunResources(join(f.base, 'durable', 'resources', `${f.capability.runId}.sqlite`));
  try {
    const snapshot = resources.snapshot({
      rootId: durable.root_id,
      rootSecret: durable.root_secret,
      runId: f.capability.runId,
    });
    assert.notEqual(snapshot.cancellation, null, 'successful cleanup did not cancel the durable root');
    assert.equal(snapshot.operations.some((operation) =>
      ['issued', 'reserved', 'abort_requested', 'interrupted'].includes(operation.state)), false);
  } finally {
    resources.close();
  }

  // A conflict must not poison the process-local handler or the durable completed request.
  const replayAfterConflict = await f.run();
  assert.equal(replayAfterConflict.ok, true, JSON.stringify({ result: replayAfterConflict, durableRegistry: registryRow(f) }));
  assert.deepEqual(parsedResult(replayAfterConflict), firstResult);
  assertNoNewSideEffects(f, beforeReplay);
});

test('real cleanup failure leaves durable run noncompleted and fresh-handler replay cannot succeed', async (t) => {
  const f = await makeProductionE2eFixture(t, { failCredentialCleanup: true });
  const result = await f.run();
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error?.code, 'blackbox_failed');
  assert.equal(f.targetRequests.length, 3, 'the real runtime and HTTP operations completed before cleanup failed');
  assert.equal(providerCalls(f), 7);
  assert.equal(f.credentialCloses(), 1);
  const durable = registryRow(f);
  assert(['failed', 'uncertain'].includes(durable.state), JSON.stringify(durable));
  assert.equal(durable.result_json, null, 'cleanup failure must not durably complete the validated result');

  const beforeReplay = sideEffectCounts(f);
  await f.recompose();
  const replay = await f.run();
  assert.equal(replay.ok, false, JSON.stringify(replay));
  // The current host projects the durable noncompleted-request conflict as blackbox_failed.
  // The required invariant is that it cannot replay as success or repeat side effects.
  assert.equal(replay.error?.code, 'blackbox_failed');
  assertNoNewSideEffects(f, beforeReplay);
  assert.equal(registryRow(f).state, durable.state);
});

test('signed kill switch denies an earlier capability before replay, runtime, credentials, or target traffic', async (t) => {
  const f = await makeProductionE2eFixture(t);
  f.policyStore.killSwitch('production E2E terminal revocation', Date.now());
  const before = sideEffectCounts(f);
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'capability_denied');
  assertNoNewSideEffects(f, before);
  assert.equal(existsSync(join(f.base, 'durable', 'run-registry.sqlite')), false);
});

test('zero-comparator policy executes observation-only thinker and worker with authenticated final heads', async (t) => {
  const f = await makeProductionE2eFixture(t, { observationOnly: true });
  assert.deepEqual(f.spec.comparators, []);
  const result = await f.run(E2E_TASK, []);
  assert.equal(result.ok, true, JSON.stringify(result));
  const parsed = parsedResult(result);
  assert.equal(parsed.executionStatus, 'completed');
  assert.equal(parsed.verificationStatus, 'not_requested');
  assert.deepEqual(parsed.receiptIds, []);
  assert.deepEqual(parsed.claimIds, []);
  assert.deepEqual(parsed.findingIds, []);
  assert.equal(f.providers.thinker.calls.length, 1);
  assert.equal(f.providers.worker.calls.length, 1);
  assert.equal(f.providers.verifier.calls.length, 0, 'observation-only run executed the verifier');
  assert.equal(f.targetRequests.length, 0, 'observation-only run performed comparator HTTP');
  assert.equal(f.fetches(), 0);
  assert.equal(parsed.resourceUsage.requests, 2, 'only thinker and worker provider calls were dispatched');
  const signed = signedStores(f);
  assert.equal(signed.valid, true);
  assert.deepEqual(signed.evidence.receipts, []);
  assert.deepEqual(signed.claims, []);
  assert.equal(f.productionTrust.assertDurablyCurrent(), f.productionTrust.tipPin.current());
});

test('empty comparator selection still denies a policy that defines comparators before side effects', async (t) => {
  const f = await makeProductionE2eFixture(t);
  assert.equal(f.spec.comparators.length, 1);
  const before = sideEffectCounts(f);
  const result = await f.run(E2E_TASK, []);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error?.code, 'comparator_denied');
  assertNoNewSideEffects(f, before);
  assert.equal(existsSync(join(f.base, 'durable', 'run-registry.sqlite')), false);
});

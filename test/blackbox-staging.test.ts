import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANONYMOUS,
  STAGING_SECRETS,
  USER_A,
  USER_B,
  assertStagingSecretsAbsent,
  createBlackboxStaging,
  type BlackboxStaging,
  type StagingCall,
} from './helpers/blackboxStaging.js';
import { evaluateComparator, aggregateVerification } from '../src/security/blackbox/verification.js';
import type { EvidenceReceipt } from '../src/security/blackbox/contract.js';

function receipt(call: StagingCall): EvidenceReceipt {
  const value = call.data.receipts.at(-1);
  assert(value, 'broker call must return a host-minted receipt');
  return value;
}

function ok(call: StagingCall, status: number): void {
  assert.equal(call.result.ok, true, JSON.stringify(call.data));
  assert.equal(call.data.denial, undefined);
  assert.equal(call.data.finalStatus, status);
}

function denied(call: StagingCall, code: string): void {
  assert.equal(call.result.ok, false, JSON.stringify(call.data));
  assert.equal(call.data.denial?.code, code, JSON.stringify(call.data));
}

async function login(h: BlackboxStaging, user: 'A' | 'B'): Promise<StagingCall> {
  const identity = user === 'A' ? USER_A : USER_B;
  const call = await h.request(`login-${user.toLowerCase()}`, identity);
  ok(call, 200);
  return call;
}

function evaluate(
  h: BlackboxStaging,
  comparatorId: string,
  baseline: StagingCall,
  testCall: StagingCall,
  operatorImpactConfirmed = false,
) {
  const verification = h.evidence.verify();
  assert.equal(verification.valid, true, verification.reason);
  return evaluateComparator({
    spec: h.spec,
    comparatorId,
    baseline: receipt(baseline),
    test: receipt(testCall),
    evidenceValid: verification.valid,
    evidenceReason: verification.reason,
    operatorImpactConfirmed,
  });
}

test('known logins create isolated cookie sessions for anonymous, user-A, and user-B', async (t) => {
  const h = await createBlackboxStaging(t);
  const anonymousBefore = await h.request('whoami', ANONYMOUS);
  ok(anonymousBefore, 200);
  assert.equal(h.state.seen.at(-1)?.identity, 'anonymous');
  assert.equal(h.state.seen.at(-1)?.cookie, undefined);

  const loginA = await login(h, 'A');
  const aFirst = await h.request('whoami', USER_A);
  ok(aFirst, 200);
  assert.equal(h.state.seen.at(-1)?.identity, 'user-A');
  assert.match(h.state.seen.at(-1)?.cookie ?? '', /blackbox_session=/);
  const aCookie = h.state.seen.at(-1)?.cookie;
  assert(aCookie);

  const loginB = await login(h, 'B');
  const bFirst = await h.request('whoami', USER_B);
  ok(bFirst, 200);
  assert.equal(h.state.seen.at(-1)?.identity, 'user-B');
  assert.notEqual(h.state.seen.at(-1)?.cookie, aCookie);

  const aAgain = await h.request('whoami', USER_A);
  const anonymousAfter = await h.request('whoami', ANONYMOUS);
  ok(aAgain, 200);
  ok(anonymousAfter, 200);
  assert.equal(h.state.seen.at(-2)?.identity, 'user-A');
  assert.equal(h.state.seen.at(-1)?.identity, 'anonymous');
  assert.equal(h.state.seen.at(-1)?.cookie, undefined);

  // The application really received and echoed every login canary; absence below
  // proves non-exposure under the broker's credentialed-preview suppression.
  for (const canary of [
    STAGING_SECRETS.userAPassword, STAGING_SECRETS.userBPassword,
    STAGING_SECRETS.userASession, STAGING_SECRETS.userBSession,
  ]) assert(h.state.echoedCanaries.includes(canary), `fixture did not exercise ${canary}`);
  assert(h.state.seen.some((item) => item.cookie?.includes(STAGING_SECRETS.userASession)));
  assert(h.state.seen.some((item) => item.cookie?.includes(STAGING_SECRETS.userBSession)));
  await assertStagingSecretsAbsent(h, [anonymousBefore, loginA, aFirst, loginB, bFirst, aAgain, anonymousAfter]);
  assert.equal(h.evidence.verify().valid, true);
  assert.equal(h.externalAttempts(), 0);
});

test('real IDOR disclosure and authorization negative control remain distinct from impact verification', async (t) => {
  const h = await createBlackboxStaging(t);
  await login(h, 'A');
  await login(h, 'B');

  const anonymousA = await h.request('object-a', ANONYMOUS);
  const ownerA = await h.request('object-a', USER_A);
  const crossA = await h.request('object-a', USER_B);
  ok(anonymousA, 401);
  ok(ownerA, 200);
  ok(crossA, 200);
  assert.equal(receipt(ownerA).bodySha256, receipt(crossA).bodySha256);
  assert.equal(h.state.seen.filter((item) => item.url === '/objects/a').at(-1)?.identity, 'user-B');

  const ownerB = await h.request('object-b', USER_B);
  const crossB = await h.request('object-b', USER_A);
  ok(ownerB, 200);
  ok(crossB, 403);

  const aEvaluation = evaluate(h, 'idor-a', ownerA, crossA);
  assert.equal(aEvaluation.status, 'observation_reproduced');
  assert.equal(aEvaluation.observationReproduced, true);
  assert.equal(aEvaluation.impactVerified, false);
  assert.equal(aggregateVerification([aEvaluation]), 'observation_reproduced');

  const bEvaluation = evaluate(h, 'idor-b', ownerB, crossB);
  assert.equal(bEvaluation.status, 'observation_reproduced');
  assert.equal(bEvaluation.impactVerified, false);
  // Only the actually vulnerable A route has an operator-confirmed impact matrix.
  const confirmed = evaluate(h, 'idor-a', ownerA, crossA, true);
  assert.equal(confirmed.status, 'security_impact_verified');
  assert.equal(confirmed.impactVerified, true);

  // Application authorization responses are observations, not broker denials.
  for (const call of [anonymousA, ownerA, crossA, ownerB, crossB]) {
    assert.equal(receipt(call).kind, 'observation');
    assert.equal(receipt(call).denialCode, undefined);
  }
  assert.equal(h.evidence.verify().valid, true);
  await assertStagingSecretsAbsent(h, [anonymousA, ownerA, crossA, ownerB, crossB]);
});

test('known-equal public observations are negative controls and never become broker-minted control receipts', async (t) => {
  const h = await createBlackboxStaging(t);
  const anonymous = await h.request('public', ANONYMOUS);
  await login(h, 'A');
  const userA = await h.request('public', USER_A);
  ok(anonymous, 200);
  ok(userA, 200);
  assert.notEqual(receipt(anonymous).receiptId, receipt(userA).receiptId);
  assert.equal(receipt(anonymous).bodySha256, receipt(userA).bodySha256);
  const publicSeen = h.state.seen.filter((item) => item.url === '/public');
  assert.deepEqual(publicSeen.map((item) => item.identity), ['anonymous', 'user-A']);
  assert.match(publicSeen[1]?.cookie ?? '', new RegExp(STAGING_SECRETS.userASession));

  const status = evaluate(h, 'negative-status', anonymous, userA);
  const body = evaluate(h, 'negative-body', anonymous, userA);
  assert.equal(status.observationReproduced, true);
  assert.equal(body.observationReproduced, true);
  assert.equal(aggregateVerification([status, body]), 'observation_reproduced');
  assert.equal(h.evidence.readReceipts().some((item) => item.kind === 'negative_control'), false);
  assert(h.evidence.readReceipts().every((item) => item.kind === 'observation'));
});

test('CSRF and redirect staging matrix preserves application effects and secret hygiene', async (t) => {
  await t.test('CSRF differential', async (t) => {
    const h = await createBlackboxStaging(t);
    await login(h, 'A');
    const missing = await h.request('transfer-missing', USER_A);
    const invalid = await h.request('transfer-invalid', USER_A);
    const anonymous = await h.request('transfer-valid', ANONYMOUS);
    ok(missing, 403);
    ok(invalid, 403);
    ok(anonymous, 403);
    assert.equal(h.state.mutations.transfers, 0);

    const valid = await h.request('transfer-valid', USER_A);
    ok(valid, 200);
    assert.equal(h.state.mutations.transfers, 1);
    const transferSeen = h.state.seen.filter((item) => item.url === '/transfer');
    assert.equal(transferSeen.length, 4);
    assert.equal(transferSeen.at(-1)?.identity, 'user-A');
    assert.equal(transferSeen.at(-1)?.csrf, STAGING_SECRETS.csrfToken);
    assert(transferSeen.some((item) => item.csrf === STAGING_SECRETS.invalidCsrfToken));
    assert(h.state.echoedCanaries.includes(STAGING_SECRETS.csrfToken));
    assert(h.state.echoedCanaries.includes(STAGING_SECRETS.userASession));
    await assertStagingSecretsAbsent(h, [missing, invalid, anonymous, valid]);
    assert.equal(h.evidence.verify().valid, true);
  });

  await t.test('303 converts POST to GET, drops body headers, and retains the first mutation', async (t) => {
    const h = await createBlackboxStaging(t);
    const call = await h.request('redirect-303', ANONYMOUS);
    ok(call, 200);
    assert.equal(call.data.finalMethod, 'GET');
    assert.equal(h.state.mutations.redirect303, 1);
    const seen = h.state.seen.filter((item) => item.url.startsWith('/redirect/'));
    assert.deepEqual(seen.map((item) => [item.method, item.url]), [
      ['POST', '/redirect/303'], ['GET', '/redirect/target'],
    ]);
    assert.equal(seen[1]?.body, '');
    assert.equal(seen[1]?.contentType, undefined);
    assert(h.state.seen[0]?.body.includes(STAGING_SECRETS.redirectBody));
    assert(h.state.echoedCanaries.includes(STAGING_SECRETS.redirectBody));
    await assertStagingSecretsAbsent(h, [call], [STAGING_SECRETS.redirectBody]);
    assert.equal(h.evidence.verify().valid, true);
  });

  await t.test('non-replayable 307 denies before the second socket but cannot retract the first mutation', async (t) => {
    const h = await createBlackboxStaging(t);
    const call = await h.request('redirect-307', ANONYMOUS);
    denied(call, 'non_replayable_redirect');
    assert.equal(call.data.finalStatus, 307);
    assert.equal(h.state.mutations.redirect307, 1);
    assert.equal(h.state.seen.find((item) => item.url === '/redirect/307')?.body, STAGING_SECRETS.redirectBody);
    assert(h.state.echoedCanaries.includes(STAGING_SECRETS.redirectBody));
    assert.equal(h.state.hits('/redirect/307'), 1);
    assert.equal(h.state.hits('/redirect/target'), 0);
    assert.equal(h.transportAttempts(), 1);
    assert.equal(call.data.survivingSideEffects.length, 1);
    assert.match(call.data.survivingSideEffects[0] ?? '', /cannot be excluded|cannot be retracted/i);
    assert.equal(call.data.receipts.filter((item) => item.kind === 'observation').length, 1);
    assert.equal(call.data.receipts.filter((item) => item.kind === 'denial').length, 1);
    await assertStagingSecretsAbsent(h, [call], [STAGING_SECRETS.redirectBody]);
    assert.equal(h.evidence.verify().valid, true);
  });
});

test('credentialed cross-origin redirect denies before the second socket and outside application', async (t) => {
  const h = await createBlackboxStaging(t);
  const loginA = await login(h, 'A');
  const attempts = h.transportAttempts();
  const call = await h.request('redirect-outside', USER_A);
  denied(call, 'credentialed_cross_origin');
  assert.equal(h.transportAttempts(), attempts + 1);
  assert.equal(h.state.hits('/redirect/outside'), 1);
  assert.match(h.state.seen.find((item) => item.url === '/redirect/outside')?.cookie ?? '', new RegExp(STAGING_SECRETS.userASession));
  assert.equal(h.state.outsideHits(), 0);
  assert.equal(call.data.survivingSideEffects.length, 1);
  assert(h.state.echoedCanaries.includes(STAGING_SECRETS.userASession));
  await assertStagingSecretsAbsent(h, [loginA, call]);
  assert.equal(h.evidence.verify().valid, true);
});

test('response redaction preserves a non-empty safe preview while removing an echoed canary', async (t) => {
  const h = await createBlackboxStaging(t);
  const call = await h.request('redaction', ANONYMOUS);
  ok(call, 200);
  assert(h.state.echoedCanaries.includes(STAGING_SECRETS.redaction));
  assert(call.data.bodyPreview.includes('prefix'));
  assert(call.data.bodyPreview.includes('suffix'));
  assert(call.data.bodyPreview.includes('[REDACTED]'));
  assert.equal(call.data.bodyPreview.includes(STAGING_SECRETS.redaction), false);
  await assertStagingSecretsAbsent(h, [call], [STAGING_SECRETS.redaction]);
  assert.equal(h.evidence.verify().valid, true);
});

test('out-of-scope and explicitly excluded loopback targets deny before transport or application effects', async (t) => {
  const h = await createBlackboxStaging(t);
  const outside = await h.request('outside', USER_A);
  const excluded = await h.request('excluded', USER_A);
  denied(outside, 'target_denied');
  denied(excluded, 'excluded_target');
  assert.equal(h.state.outsideHits(), 0);
  assert.equal(h.state.hits('/excluded'), 0);
  assert.equal(h.transportAttempts(), 0);
  assert.equal(h.externalAttempts(), 0);
  assert.equal(receipt(outside).kind, 'denial');
  assert.equal(receipt(excluded).kind, 'denial');
  assert.equal(h.evidence.verify().valid, true);
});

test('in-flight abort reports unknown remote effects and a released server handler can still mutate', async (t) => {
  const h = await createBlackboxStaging(t, { durableResources: true });
  const fresh = h.freshContext();
  const pending = h.request('delayed', USER_A, {}, fresh.ctx);
  await h.delayedStarted;
  assert.equal(h.state.mutations.delayedStarts, 1);
  fresh.controller.abort();
  const call = await pending;
  denied(call, 'cancelled');
  assert.match(call.data.denial?.reason ?? '', /side effects may be unknown/i);
  assert.equal(call.data.survivingSideEffects.length, 1);
  assert.equal(h.transportAttempts(), 1);
  assert.equal(h.state.mutations.delayedCompletions, 0);

  const snapshot = h.durableResources?.snapshot();
  assert(snapshot);
  assert.equal(snapshot.operations.length, 1);
  assert.equal(snapshot.operations[0]?.remoteOutcome, 'unknown');
  assert.equal(snapshot.unknownRemoteSideEffects.length, 1);

  h.releaseDelayed();
  await h.delayedFinished;
  assert.equal(h.state.mutations.delayedCompletions, 1, 'abort did not retract the server-side mutation');
  assert.equal(h.state.mutations.delayedStarts, 1, 'cancellation retried the request');
  assert.equal(h.evidence.verify().valid, true);
});

test('durable root kill switch plus host abort stops later sockets and preserves unknown in-flight effects', async (t) => {
  const h = await createBlackboxStaging(t, { durableResources: true });
  assert(h.resourceStore && h.resourceRoot);
  const fresh = h.freshContext();
  const pending = h.request('delayed', USER_A, {}, fresh.ctx);
  await h.delayedStarted;
  const cancellation = h.resourceStore.cancelRoot(h.resourceRoot, {
    reason: 'operator staging kill switch',
    evidenceHash: 'a'.repeat(64),
  });
  assert.equal(cancellation.abortOperationIds.length, 1);
  // Root cancellation returns abort IDs; the host must map them to AbortControllers.
  fresh.controller.abort();
  const inFlight = await pending;
  denied(inFlight, 'cancelled');
  assert.equal(inFlight.data.survivingSideEffects.length, 1);
  h.releaseDelayed();
  await h.delayedFinished;
  assert.equal(h.state.mutations.delayedCompletions, 1);

  const attempts = h.transportAttempts();
  const later = await h.request('whoami', USER_A);
  denied(later, 'cancelled');
  assert.equal(h.transportAttempts(), attempts, 'kill switch allowed a later socket');
  assert.equal(h.state.hits('/whoami'), 0);
  const snapshot = h.resourceStore.snapshot(h.resourceRoot);
  assert.equal(snapshot.status, 'cancelled');
  assert.equal(snapshot.cancellation?.cancellationId, cancellation.cancellationId);
  assert.equal(snapshot.unknownRemoteSideEffects.length, 1);
  assert.equal(h.externalAttempts(), 0);
});

test('policy revocation and session closure revoke different authorities before another socket', async (t) => {
  await t.test('operator policy kill switch invalidates the old capability', async (t) => {
    const h = await createBlackboxStaging(t);
    const before = await h.request('public', ANONYMOUS);
    ok(before, 200);
    const receipts = h.evidence.readReceipts().length;
    const attempts = h.transportAttempts();
    h.policyStore.revoke('staging revocation', Date.now());
    const after = await h.request('public', ANONYMOUS);
    denied(after, 'capability_denied');
    assert.equal(h.transportAttempts(), attempts);
    assert.equal(h.state.hits('/public'), 1);
    // Initial authorization fails before the broker can mint a denial receipt.
    assert.equal(h.evidence.readReceipts().length, receipts);
    assert.equal(after.data.receipts.length, 0);
  });

  await t.test('closing the host session store invalidates every identity', async (t) => {
    const h = await createBlackboxStaging(t);
    await login(h, 'A');
    const attempts = h.transportAttempts();
    const hits = h.state.hits('/whoami');
    h.sessions.close();
    const after = await h.request('whoami', USER_A);
    denied(after, 'identity_session_denied');
    assert.equal(h.transportAttempts(), attempts);
    assert.equal(h.state.hits('/whoami'), hits);
    assert.equal(receipt(after).kind, 'denial');
    assert.equal(h.evidence.verify().valid, true);
    await assertStagingSecretsAbsent(h, [after]);
  });
});

test('all staging model-facing calls and evidence avoid every raw canary', async (t) => {
  const h = await createBlackboxStaging(t);
  const calls: StagingCall[] = [];
  calls.push(await login(h, 'A'), await login(h, 'B'));
  calls.push(await h.request('whoami', USER_A), await h.request('whoami', USER_B));
  calls.push(await h.request('transfer-invalid', USER_A));
  calls.push(await h.request('transfer-valid', USER_A));
  calls.push(await h.request('redirect-303', ANONYMOUS));
  calls.push(await h.request('redaction', ANONYMOUS));
  assert(h.state.echoedCanaries.length >= 6);
  assert(h.state.seen.some((item) => item.csrf === STAGING_SECRETS.invalidCsrfToken));
  await assertStagingSecretsAbsent(h, calls);
  assert.equal(h.externalAttempts(), 0);
});

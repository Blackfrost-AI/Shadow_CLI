import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  denialProjectionSchema,
  projectBlackboxDenial,
  publicDenialCode,
  publicSideEffects,
} from '../src/security/blackbox/denialProjection.js';
import { serializeModelProjection } from '../src/security/blackbox/projection.js';
import type { EvidenceReceipt } from '../src/security/blackbox/contract.js';

const receipt: EvidenceReceipt = {
  version: 'blackbox-v1', receiptId: `receipt_${'1'.repeat(32)}`, runId: `run_${'2'.repeat(32)}`,
  engagementId: 'engagement_test', policyGeneration: 1, policyDigest: 'a'.repeat(64), kind: 'denial',
  identityHandle: 'identity_a', templateId: 'template', requestedAt: 1, completedAt: 2,
  method: 'POST', url: 'https://target.test/private?token=query-canary', status: 0, headers: {},
  bodySha256: 'b'.repeat(64), bodyBytes: 0, truncated: false, elapsedMs: 1, parentReceiptIds: [],
  denialCode: 'target_denied', previousHead: null, sequence: 0, headHash: 'c'.repeat(64), signature: 'aa',
};

test('status-zero denial uses the fixed denial schema, never a provider response', () => {
  const projected = projectBlackboxDenial({
    receipt,
    finalUrl: receipt.url,
    finalMethod: 'POST',
    denial: { code: 'target_denied', reason: 'secret-reason-canary' },
    survivingSideEffects: [],
  });
  assert.equal(projected.schema, 'blackbox.denial.v1');
  assert.equal(projected.code, 'target_denied');
  assert.equal(projected.method, 'POST');
  assert.equal(projected.origin, 'https://target.test');
  assert.equal('status' in projected, false);
  assert.equal(JSON.stringify(projected).includes('query-canary'), false);
  assert.equal(JSON.stringify(projected).includes('secret-reason-canary'), false);
  assert.doesNotThrow(() => denialProjectionSchema.parse(projected));
});

test('unknown codes, reasons, and side-effect strings never leak into projections', () => {
  const projected = projectBlackboxDenial({
    receipt: { ...receipt, denialCode: 'secret-code-canary' },
    finalUrl: receipt.url,
    finalMethod: 'POST',
    denial: { code: 'secret-code-canary', reason: 'secret-reason-canary' },
    survivingSideEffects: ['secret-side-effect-canary'],
  });
  assert.equal(projected.code, 'denied');
  assert.deepEqual(projected.survivingSideEffects, ['unknown_remote_effects']);
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes('secret-code-canary'), false);
  assert.equal(serialized.includes('secret-side-effect-canary'), false);
});

test('a received response retains both delivery and unknown-side-effect warnings', () => {
  assert.deepEqual(
    publicSideEffects(['A remote response was received; remote side effects cannot be excluded.']),
    ['response_received', 'unknown_remote_effects'],
  );
  assert.equal(publicDenialCode('not-a-real-code'), 'denied');
});

test('userinfo and non-denial receipts fail closed', () => {
  assert.throws(() => projectBlackboxDenial({
    receipt: { ...receipt, url: 'https://user:password@target.test/private' },
    finalUrl: 'https://user:password@target.test/private', finalMethod: 'POST', survivingSideEffects: [],
  }), /userinfo/);
  assert.throws(() => projectBlackboxDenial({
    receipt: { ...receipt, kind: 'observation', status: 200 },
    finalUrl: receipt.url, finalMethod: 'POST', survivingSideEffects: [],
  }), /denial receipt/);
});

test('denial projection remains distinct from the fixed provider-response schema', () => {
  const projected = projectBlackboxDenial({ receipt, finalUrl: receipt.url, finalMethod: 'POST', survivingSideEffects: [] });
  // Intentional wrong-schema call: denial projections must never be accepted as
  // provider request/response projections. `never` documents that type boundary.
  assert.throws(() => serializeModelProjection(projected as never, { maxBytes: 16_000, provenance: 'host-evidence-projection' }), /projection/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseRoutePolicy, formatRouteDisclosure, createRouteDisclosureReceipt,
  createExplicitRouteRequest, fingerprintRoutePolicy,
} from '../src/agent/routePolicy.js';

const policyInput = {
  taskCategory: 'review', coupling: 'loosely-coupled', acceptanceRisk: 'medium',
  provider: 'local', model: 'model-a', fingerprint: 'profile-v1:abc',
  endpointTrust: 'local', workspaceSensitivity: 'sensitive', priceConfidence: 'known',
  execution: 'explicit-only', classification: 'local-metadata-only',
} as const;

test('route policy is strict metadata and disclosure contains no task content or raw endpoint', () => {
  const policy = parseRoutePolicy(policyInput);
  assert.equal(policy.execution, 'explicit-only');
  assert.throws(() => parseRoutePolicy({ ...policyInput, prompt: 'CANARY_PROMPT' }), /unrecognized|Invalid/);
  assert.throws(() => parseRoutePolicy({ ...policyInput, baseUrl: 'https://secret.example/token' }), /unrecognized|Invalid/);
  assert.throws(() => parseRoutePolicy({ ...policyInput, endpointTrust: 'cloud' }), /Invalid/);
  const disclosure = formatRouteDisclosure(policy);
  assert.match(disclosure, /local\/model-a/);
  assert.match(disclosure, /No route has been executed/);
  assert.match(disclosure, /No task content was sent/);
  assert.doesNotMatch(disclosure, /CANARY|secret\.example/);
});

test('a policy cannot self-certify disclosure and explicit requests need a matching UI receipt', () => {
  const policy = parseRoutePolicy(policyInput);
  assert.throws(() => parseRoutePolicy({ ...policyInput, disclosure: { shownAt: 'now' } }), /unrecognized|Invalid/);
  const receipt = createRouteDisclosureReceipt(policy, 'tui', '2026-01-01T00:00:00.000Z');
  assert.equal(receipt.policyFingerprint, fingerprintRoutePolicy(policy));
  assert.equal(receipt.surface, 'tui');
  const request = createExplicitRouteRequest(policy, receipt, true);
  assert.equal(request.operatorConfirmed, true);
  const other = parseRoutePolicy({ ...policyInput, model: 'model-b' });
  assert.throws(() => createExplicitRouteRequest(other, receipt, true), /does not match/);
  assert.throws(() => createExplicitRouteRequest(policy, { ...receipt, disclosureHash: 'corrupted' }, true), /disclosure hash/);
  assert.throws(() => createExplicitRouteRequest(policy, { ...receipt, shownAt: 'not-a-date' }, true), /datetime|Invalid/);
  assert.throws(() => createExplicitRouteRequest(policy, receipt, false), /confirmation/);
  assert.throws(() => createExplicitRouteRequest(policy, undefined, true), /receipt/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlackboxIdentitySessions, type CredentialBinding } from '../src/security/blackbox/httpSession.js';
import type { EngagementSpec, RunCapability } from '../src/security/blackbox/contract.js';

const capability = {
  version: 'blackbox-v1', runId: `run_${'a'.repeat(32)}`, engagementId: 'engagement_test',
  policyGeneration: 3, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
  issuedAt: 1, expiresAt: 9_999_999_999_999, maxDepth: 0, publicKeyId: 'key', signature: 'aa',
} as RunCapability;

const spec = {
  version: 'blackbox-v1', engagementId: 'engagement_test', operatorRoot: '/operator', policyGeneration: 3,
  policyDigest: capability.policyDigest, targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
  excludedTargets: [], allowedMethods: ['GET', 'POST'], followRedirects: false,
  allowStateChangingRedirects: false, allowRequestOverrides: false, maxRedirects: 0,
  maxRequests: 10, maxBytes: 10000, maxRounds: 1, maxDepth: 0, maxWallClockSec: 60,
  maxTokens: 1000, providerProfiles: ['trusted'], identities: [
    { handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['template'] },
    { handle: 'identity_b', label: 'B', origins: ['https://target.test'], requestTemplateIds: ['template'] },
  ], requestTemplates: [{ id: 'template', method: 'GET', url: 'https://target.test/', headers: {}, replayable: true }],
  comparators: [], trustedEvidenceHeadPath: '/anchor/head.json',
} as EngagementSpec;

const binding = {
  runId: capability.runId, policyGeneration: 3, policyDigest: capability.policyDigest,
  role: 'worker', origin: 'https://target.test', method: 'GET', bodySha256: 'd'.repeat(64), purpose: 'request-header',
} satisfies Omit<CredentialBinding, 'identityHandle'>;

test('credentials are provisioned per identity and never inherited by another identity', async () => {
  const sessions = new BlackboxIdentitySessions(capability, {
    credentialHandles: { identity_a: { 'header:Authorization': `cred_${'1'.repeat(32)}` } },
    credentialResolver: { resolve: async () => Buffer.from('secret') },
  });
  sessions.provision(spec);
  assert.equal(sessions.get('identity_a').credentials.size, 1);
  assert.equal(sessions.get('identity_b').credentials.size, 0);
  await assert.rejects(sessions.credential('identity_b', 'header:Authorization', binding), /no approved credential/);
  sessions.close();
});

test('session capability comparison rejects substituted run, policy, nonce, and expiry', () => {
  const sessions = new BlackboxIdentitySessions(capability);
  sessions.provision(spec);
  for (const change of [
    { runId: `run_${'f'.repeat(32)}` },
    { policyGeneration: 4 },
    { policyDigest: 'e'.repeat(64) },
    { nonce: 'f'.repeat(64) },
    { expiresAt: capability.expiresAt + 1 },
  ]) {
    assert.throws(() => sessions.assertCapability({ ...capability, ...change }), /capability binding mismatch/);
  }
  sessions.assertCapability(capability);
  sessions.close();
  assert.throws(() => sessions.assertCapability(capability), /closed/);
});

test('cookie jars are isolated by identity and close invalidates all handles', async () => {
  const sessions = new BlackboxIdentitySessions(capability);
  sessions.provision(spec);
  await sessions.setCookie('identity_a', 'session=A; Path=/', 'https://target.test/');
  assert.equal(await sessions.cookieHeader('identity_a', 'https://target.test/'), 'session=A');
  assert.equal(await sessions.cookieHeader('identity_b', 'https://target.test/'), '');
  sessions.close();
  await assert.rejects(sessions.cookieHeader('identity_a', 'https://target.test/'), /closed/);
});

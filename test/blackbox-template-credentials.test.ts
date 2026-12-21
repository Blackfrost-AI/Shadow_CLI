import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLACKBOX_VERSION,
  sha256,
  type BlackboxHttpInput,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import { BlackboxHttpBroker } from '../src/security/blackbox/httpBroker.js';
import {
  BlackboxIdentitySessions,
  type CredentialBinding,
} from '../src/security/blackbox/httpSession.js';
import { SecretStoreCredentialResolver } from '../src/security/blackbox/integration.js';
import { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import {
  provisionSecretStore,
  type BlackboxSecretStore,
  type SecretBinding,
} from '../src/security/blackbox/secretStore.js';
import type { ToolContext } from '../src/tools/types.js';

const ORIGIN = 'http://target.test';
const TEMPLATE_IDS = ['first', 'second'] as const;

type TemplateId = typeof TEMPLATE_IDS[number];

interface Fixture {
  base: string;
  capability: RunCapability;
  store: BlackboxSecretStore;
  resolver: SecretStoreCredentialResolver;
  handles: Record<TemplateId, string>;
  broker: BlackboxHttpBroker;
  authorizationHeaders: string[];
  ctx: ToolContext;
  input(templateId: TemplateId): BlackboxHttpInput;
  binding(templateId: TemplateId): CredentialBinding;
}

function makeFixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-template-credentials-')));
  const operatorRoot = join(base, 'operator');
  const custodyRoot = join(base, 'custody');
  const workerRoot = join(base, 'worker');
  const trustedEvidenceHeadPath = join(base, 'trusted', 'evidence-head.json');
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const spec = policyStore.create({
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_template_credentials_regression',
    policyGeneration: 1,
    operatorRoot,
    targets: [{ origin: ORIGIN, pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 10,
    maxBytes: 1_000_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 60,
    maxTokens: 1000,
    providerProfiles: ['host-only'],
    identities: [{
      handle: 'identity_a', label: 'Identity A', origins: [ORIGIN], requestTemplateIds: [...TEMPLATE_IDS],
    }],
    requestTemplates: TEMPLATE_IDS.map((id) => ({
      id, method: 'GET', url: `${ORIGIN}/${id}`, headers: {}, replayable: true,
    })),
    comparators: [],
    trustedEvidenceHeadPath,
  });
  const capability = policyStore.issueCapability({
    engagementId: spec.engagementId, maxDepth: 0, ttlMs: 60_000, now: Date.now(),
  });
  const store = provisionSecretStore({ operatorRoot: custodyRoot, workerRoots: [workerRoot] });
  t.after(() => {
    try { store.destroy(); } catch { /* preserve the test result */ }
    rmSync(base, { recursive: true, force: true });
  });

  const secretBinding = (templateId: TemplateId): SecretBinding => ({
    runId: capability.runId,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    role: 'worker',
    identity: 'identity_a',
    origin: ORIGIN,
    method: 'GET',
    bodySha256: sha256(''),
    templateId,
  });
  const handles = {
    first: store.sealCredential('Bearer FIRST_TEMPLATE_CANARY', secretBinding('first')),
    second: store.sealCredential('Bearer SECOND_TEMPLATE_CANARY', secretBinding('second')),
  } as Record<TemplateId, string>;
  const resolver = new SecretStoreCredentialResolver(store);
  const sessions = new BlackboxIdentitySessions(capability, { credentialResolver: resolver });
  sessions.provision(spec, {
    identity_a: {
      'header-template:first:Authorization': handles.first,
      'header-template:second:Authorization': handles.second,
    },
  });
  const evidence = new BlackboxEvidenceStore({
    operatorRoot,
    runId: capability.runId,
    engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    trustedHeadPath: trustedEvidenceHeadPath,
  });
  evidence.provisionKeys();
  const authorizationHeaders: string[] = [];
  const broker = new BlackboxHttpBroker({
    policyStore,
    sessions,
    evidence,
    fetch: async (_url, init) => {
      authorizationHeaders.push(new Headers(init.headers).get('authorization') ?? '');
      return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    },
    hostBinding: { runId: capability.runId, role: 'worker', assertSessionsBound(): void {} },
  });
  const controller = new AbortController();
  const ctx = { workspaceRoot: workerRoot, signal: controller.signal, dryRun: false, log(): void {} } as ToolContext;
  const binding = (templateId: TemplateId): CredentialBinding => ({
    runId: capability.runId,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    role: 'worker',
    identityHandle: 'identity_a',
    origin: ORIGIN,
    method: 'GET',
    bodySha256: sha256(''),
    templateId,
    purpose: 'request-header',
  });
  return {
    base,
    capability,
    store,
    resolver,
    handles,
    broker,
    authorizationHeaders,
    ctx,
    binding,
    input: (templateId) => ({ capability, role: 'worker', identityHandle: 'identity_a', templateId }),
  };
}

test('same identity and header use only the sealed credential for the selected template', async (t) => {
  const f = makeFixture(t);
  const first = await f.broker.request(f.input('first'), f.ctx);
  const second = await f.broker.request(f.input('second'), f.ctx);
  assert.equal(first.result.ok, true, JSON.stringify(first.data));
  assert.equal(second.result.ok, true, JSON.stringify(second.data));
  assert.deepEqual(f.authorizationHeaders, [
    'Bearer FIRST_TEMPLATE_CANARY',
    'Bearer SECOND_TEMPLATE_CANARY',
  ]);

  // The real custody resolver authenticates templateId in AAD. If the broker
  // selects the wrong handle or omits the template binding, these calls fail.
  assert.deepEqual(await f.resolver.resolve(f.handles.first, f.binding('first')), Buffer.from('Bearer FIRST_TEMPLATE_CANARY'));
  assert.deepEqual(await f.resolver.resolve(f.handles.second, f.binding('second')), Buffer.from('Bearer SECOND_TEMPLATE_CANARY'));
  await assert.rejects(f.resolver.resolve(f.handles.first, f.binding('second')), /binding_mismatch|denied/i);
  await assert.rejects(f.resolver.resolve(f.handles.second, f.binding('first')), /binding_mismatch|denied/i);
});


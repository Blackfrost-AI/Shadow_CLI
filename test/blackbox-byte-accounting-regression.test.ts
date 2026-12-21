import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLACKBOX_VERSION,
  type BlackboxHttpInput,
  type EngagementSpec,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import { BlackboxHttpBroker, type BrokerDependencies } from '../src/security/blackbox/httpBroker.js';
import { BlackboxIdentitySessions } from '../src/security/blackbox/httpSession.js';
import { DurableBrokerResources } from '../src/security/blackbox/integration.js';
import { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import { BlackboxRunResources, type RootHandle } from '../src/security/blackbox/resources.js';
import type { ToolContext } from '../src/tools/types.js';

interface Fixture {
  base: string;
  broker: BlackboxHttpBroker;
  capability: RunCapability;
  spec: EngagementSpec;
  input: BlackboxHttpInput;
  ctx: ToolContext;
  resources: BlackboxRunResources;
  root: RootHandle;
}

function makeFixture(
  t: TestContext,
  fetchImpl: NonNullable<BrokerDependencies['fetch']>,
  maxBytes = 10_000_000,
): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-byte-accounting-')));
  const operatorRoot = join(base, 'operator');
  const trustedEvidenceHeadPath = join(base, 'trusted', 'evidence-head.json');
  const origin = 'http://target.test';
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const spec = policyStore.create({
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_byte_accounting_regression',
    operatorRoot,
    targets: [{ origin, pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 10,
    maxBytes,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 60,
    maxTokens: 1000,
    providerProfiles: ['host-only'],
    identities: [{
      handle: 'identity_a', label: 'Identity A', origins: [origin], requestTemplateIds: ['get'],
    }],
    requestTemplates: [{ id: 'get', method: 'GET', url: `${origin}/record`, headers: {}, replayable: true }],
    comparators: [],
    trustedEvidenceHeadPath,
  });
  const capability = policyStore.issueCapability({
    engagementId: spec.engagementId, maxDepth: 0, ttlMs: 60_000, now: Date.now(),
  });
  const sessions = new BlackboxIdentitySessions(capability);
  sessions.provision(spec, {});
  const evidence = new BlackboxEvidenceStore({
    operatorRoot,
    runId: capability.runId,
    engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    trustedHeadPath: trustedEvidenceHeadPath,
  });
  evidence.provisionKeys();
  const resources = new BlackboxRunResources(join(base, 'resources.sqlite'));
  t.after(() => {
    resources.close();
    rmSync(base, { recursive: true, force: true });
  });
  const root = resources.createRoot({
    runId: capability.runId,
    maxDepth: 0,
    allowDelegation: false,
    limits: {
      inputTokens: 1_000_000n,
      outputTokens: 1_000_000n,
      costMicros: 1_000_000_000n,
      requests: 10n,
      bytes: BigInt(maxBytes),
    },
  });
  const durable = new DurableBrokerResources(resources, root, { role: 'worker' });
  const broker = new BlackboxHttpBroker({
    policyStore,
    sessions,
    evidence,
    resources: durable,
    fetch: fetchImpl,
    hostBinding: { runId: capability.runId, role: 'worker', assertSessionsBound(): void {} },
  });
  const controller = new AbortController();
  const ctx = { workspaceRoot: base, signal: controller.signal, dryRun: false, log(): void {} } as ToolContext;
  return {
    base,
    broker,
    capability,
    spec,
    input: { capability, role: 'worker', identityHandle: 'identity_a', templateId: 'get' },
    ctx,
    resources,
    root,
  };
}

test('oversized streamed chunks settle complete received bytes as unknown and quarantine the root', async (t) => {
  const chunkBytes = 2 * 1024 * 1024 + 100;
  const f = makeFixture(t, async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(chunkBytes).fill(65));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/plain', 'X-Accounting': 'header-bytes' } }));

  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'byte_limit');
  assert.equal(call.data.truncated, true);
  assert.ok(call.data.bodyBytes <= 2 * 1024 * 1024, 'the public preview remains bounded');

  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.ok(snapshot.settled.bytes >= BigInt(chunkBytes), 'the discarded chunk suffix is still accounted');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
  assert.equal(snapshot.withinCeilings, false);
  assert.equal(snapshot.operations[0]?.state, 'settled');
});

test('a socket failure without response telemetry cannot settle as known zero-byte usage', async (t) => {
  const f = makeFixture(t, async () => { throw new Error('transport unavailable'); });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'transport_failed');

  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.requests, 1n);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
  assert.equal(snapshot.withinCeilings, false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlackboxRunResources } from '../src/security/blackbox/resources.js';
import { provisionSecretStore } from '../src/security/blackbox/secretStore.js';
import { DurableBrokerResources, SecretStoreCredentialResolver } from '../src/security/blackbox/integration.js';
import type { ToolContext } from '../src/tools/types.js';

const ctx = { workspaceRoot: '/unused', signal: new AbortController().signal, dryRun: false, log: () => {} } as ToolContext;
const digest = (char: string) => char.repeat(64);

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-integration-')));
  const resources = new BlackboxRunResources(join(base, 'resources.db'));
  const root = resources.createRoot({
    runId: 'run_integration', maxDepth: 0, allowDelegation: false,
    limits: { inputTokens: 1000n, outputTokens: 1000n, costMicros: 1000000n, requests: 10n, bytes: 100000n },
  });
  return { base, resources, root };
}

test('durable broker adapter reserves before dispatch and settles idempotently', async () => {
  const { base, resources, root } = fixture();
  try {
    const adapter = new DurableBrokerResources(resources, root);
    const reserved = await adapter.reserve(ctx, { kind: 'http-request', bytes: 12, templateId: 'template', identityHandle: 'identity_a' });
    assert.match(reserved.operationId, /^op_[a-f0-9]{32}$/);
    assert.equal(reserved.usage.requests, 1);
    await adapter.settle(reserved.operationId, { bytes: 12, status: 'completed', socketAttempted: true, byteConfidence: 'known' });
    await adapter.settle(reserved.operationId, { bytes: 12, status: 'completed', socketAttempted: true, byteConfidence: 'known' });
    const snapshot = adapter.snapshot();
    assert.equal(snapshot.settled.requests, 1n);
    assert.equal(snapshot.settled.bytes, 12n);
    assert.equal(snapshot.operations.length, 1);
    assert.equal(snapshot.operations[0]!.state, 'settled');
  } finally {
    resources.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('durable broker adapter denies operation after root cancellation', async () => {
  const { base, resources, root } = fixture();
  try {
    const adapter = new DurableBrokerResources(resources, root);
    resources.cancelRoot(root, { reason: 'test cancellation', evidenceHash: digest('a') });
    await assert.rejects(
      adapter.reserve(ctx, { kind: 'http-request', bytes: 1, templateId: 'template', identityHandle: 'identity_a' }),
      /cancelled|linearization|quarantined/i,
    );
    assert.equal(adapter.cancellationLinearizationPoint !== undefined, true);
  } finally {
    resources.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('settlement counts post-socket denials but not pre-socket denials', async () => {
  const { base, resources, root } = fixture();
  try {
    const adapter = new DurableBrokerResources(resources, root);
    const afterSocket = await adapter.reserve(ctx, { kind: 'http-request', bytes: 1, templateId: 'template', identityHandle: 'identity_a' });
    await adapter.settle(afterSocket.operationId, { bytes: 0, status: 'denied', socketAttempted: true, byteConfidence: 'known' });
    const beforeSocket = await adapter.reserve(ctx, { kind: 'http-request', bytes: 1, templateId: 'template', identityHandle: 'identity_a' });
    await adapter.settle(beforeSocket.operationId, { bytes: 0, status: 'denied', socketAttempted: false, byteConfidence: 'known' });
    const snapshot = adapter.snapshot();
    assert.equal(snapshot.settled.requests, 1n, 'a denied response after send must consume request budget');
    assert.equal(snapshot.operations.find((operation) => operation.operationId === afterSocket.operationId)?.remoteOutcome, 'unknown');
    assert.equal(snapshot.operations.find((operation) => operation.operationId === beforeSocket.operationId)?.remoteOutcome, 'none');
  } finally {
    resources.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('sealed credential resolver requires exact method/body and rejects replay', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-custody-integration-')));
  const operatorRoot = join(base, 'operator');
  const workerRoot = join(base, 'worker');
  const store = provisionSecretStore({ operatorRoot, workerRoots: [workerRoot] });
  const binding = {
    runId: 'run-A', policyGeneration: 7, policyDigest: digest('1'), role: 'worker', identity: 'user-A',
    origin: 'https://target.test', method: 'POST', bodySha256: digest('2'),
  };
  try {
    const handle = store.sealCredential('opaque-secret-canary', binding);
    const resolver = new SecretStoreCredentialResolver(store);
    const resolved = await resolver.resolve(handle, {
      runId: binding.runId, policyGeneration: binding.policyGeneration, policyDigest: binding.policyDigest,
      role: binding.role, identityHandle: binding.identity, origin: binding.origin,
      method: binding.method, bodySha256: binding.bodySha256, purpose: 'request-header',
    });
    assert.equal(resolved.toString('utf8'), 'opaque-secret-canary');
    await assert.rejects(resolver.resolve(handle, {
      runId: binding.runId, policyGeneration: binding.policyGeneration, policyDigest: binding.policyDigest,
      role: binding.role, identityHandle: binding.identity, origin: binding.origin,
      method: 'GET', bodySha256: binding.bodySha256, purpose: 'request-header',
    }));
    await assert.rejects(resolver.resolve(handle, {
      runId: binding.runId, policyGeneration: binding.policyGeneration, policyDigest: binding.policyDigest,
      role: binding.role, identityHandle: binding.identity, origin: binding.origin,
      purpose: 'request-header',
    }), /method and bodySha256/);
  } finally {
    store.destroy();
    rmSync(base, { recursive: true, force: true });
  }
});

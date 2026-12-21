import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provisionSecretStore, type SecretBinding } from '../src/security/blackbox/secretStore.js';
import type { RunCapability } from '../src/security/blackbox/contract.js';

const capability: RunCapability = {
  version: 'blackbox-v1', runId: `run_${'a'.repeat(32)}`, engagementId: 'engagement_cleanup',
  policyGeneration: 1, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
  issuedAt: 1, expiresAt: 9_999_999_999_999, maxDepth: 0,
  publicKeyId: 'host-key', signature: 'aa',
};
const binding: SecretBinding = {
  runId: capability.runId, policyGeneration: 1, policyDigest: capability.policyDigest,
  role: 'worker', identity: 'identity_a', origin: 'https://target.test',
  method: 'POST', bodySha256: 'd'.repeat(64),
};

test('durable cleanup remains retryable after a filesystem failure', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-cleanup-retry-')));
  const operatorRoot = join(base, 'operator');
  const workerRoot = join(base, 'worker');
  const store = provisionSecretStore({ operatorRoot, workerRoots: [workerRoot] });
  const runs = join(operatorRoot, 'runs');
  const backup = join(base, 'runs-backup');
  try {
    const handle = store.sealCredential('cleanup-canary', binding);
    const resolver = store.createBrokerResolver();
    assert.equal(resolver.resolveForAuthorizedSend(handle, binding).toString(), 'cleanup-canary');

    // Replace the runs directory with a regular file so durable cleanup fails.
    // The in-memory credential must be revoked immediately even when this fails.
    renameSync(runs, backup);
    writeFileSync(runs, 'not-a-directory\n', { mode: 0o600 });
    assert.throws(() => store.cleanup());
    assert.throws(() => resolver.resolveForAuthorizedSend(handle, binding), /revoked_run|unknown_handle/);

    // Restore the directory and prove the same operation can be retried rather
    // than being skipped because runActive was cleared during the first attempt.
    rmSync(runs, { force: true });
    renameSync(backup, runs);
    assert.equal(existsSync(runs), true);
    assert.doesNotThrow(() => store.cleanup());
    assert.throws(() => resolver.resolveForAuthorizedSend(handle, binding), /revoked_run|unknown_handle/);
    assert.doesNotThrow(() => store.cleanup(), 'completed cleanup is idempotent');
  } finally {
    try { store.destroy(); } catch { /* best-effort fixture cleanup */ }
    rmSync(base, { recursive: true, force: true });
  }
});

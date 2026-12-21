import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  BLACKBOX_VERSION,
  sha256,
  type EngagementSpec,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import {
  readBlackboxOperatorConfig,
  runBlackboxOperatorCli,
  type BlackboxOperatorCleanupStep,
  type BlackboxOperatorConfig,
} from '../src/security/blackbox/operatorCli.js';
import { BlackboxPolicyStore, type PolicyInput } from '../src/security/blackbox/policyStore.js';
import { BlackboxProductionProvisioner } from '../src/security/blackbox/provisioning.js';
import { openProductionTrust, provisionProductionTrust } from '../src/security/blackbox/productionTrust.js';
import { BlackboxRunCustody } from '../src/security/blackbox/runCustody.js';
import { zeroUsage } from '../src/security/blackbox/resources.js';
import { provisionSecretStore } from '../src/security/blackbox/secretStore.js';
import type { ToolContext } from '../src/tools/types.js';
import {
  BlackboxRunRegistry,
  blackboxRunRegistryAdminPath,
  withBlackboxRunClaimExclusion,
  withBlackboxRunCleanupExclusion,
  type BlackboxRunRecoveryAuthorization,
} from '../src/security/blackbox/runRegistry.js';

const NOW = 1_700_000_000_000;
const CLEANUP_REASON = 'local operator cleanup: revoke all outstanding delivery copies';
const ROLES = { thinker: 'thinker', worker: 'worker', verifier: 'verifier' } as const;

function workspace(t: TestContext): string {
  const parent = join(process.cwd(), '.shadow');
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, 'blackbox-operator-lifecycle-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function capability(run: string, nonce = 'a'.repeat(64)): RunCapability {
  return {
    version: BLACKBOX_VERSION,
    runId: `run_${run.repeat(32)}`,
    engagementId: 'engagement_operator_lifecycle',
    policyGeneration: 1,
    policyDigest: 'b'.repeat(64),
    nonce,
    issuedAt: 1,
    expiresAt: NOW + 60_000,
    maxDepth: 0,
    publicKeyId: 'host-key',
    signature: 'abcd',
  };
}

const request = { task: 'inspect the authorized target', comparatorIds: ['cmp'] };
const recovery: BlackboxRunRecoveryAuthorization = {
  phase: 'provisioning',
  proof: 'idempotent_provisioning',
  evidenceHash: 'c'.repeat(64),
};

function policyInput(root: string, head: string): PolicyInput {
  return {
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_operator_lifecycle',
    operatorRoot: root,
    policyGeneration: 1,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 20,
    maxBytes: 100_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 60,
    maxTokens: 10_000,
    maxCostUSD: 5,
    providerProfiles: ['host-only'],
    identities: [{
      handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['get'],
    }],
    requestTemplates: [{ id: 'get', method: 'GET', url: 'https://target.test/', headers: {}, replayable: true }],
    comparators: [],
    trustedEvidenceHeadPath: head,
  };
}

test('durable cleanup marker fails every claim spelling and survives a failed cleanup attempt', (t) => {
  const base = workspace(t);
  const registryPath = join(base, 'registry', 'runs.sqlite');
  assert.throws(() => withBlackboxRunCleanupExclusion(registryPath, CLEANUP_REASON, () => {
    throw new Error('simulated cleanup crash');
  }), /simulated cleanup crash/);
  assert.equal(blackboxRunRegistryAdminPath(registryPath), `${registryPath}.admin.sqlite`);

  const legacy = new BlackboxRunRegistry(registryPath);
  assert.throws(() => legacy.claim(capability('1'), NOW), /cleanup.*started|administrative cleanup/i);
  legacy.close();
  const outcome = new BlackboxRunRegistry(registryPath);
  assert.throws(() => outcome.claimRequest(capability('2'), request, NOW), /cleanup.*started|administrative cleanup/i);
  outcome.close();
  const resume = new BlackboxRunRegistry(registryPath);
  assert.throws(
    () => resume.resumeRequest(capability('3'), request, recovery, NOW),
    /cleanup.*started|administrative cleanup/i,
  );
  resume.close();

  assert.doesNotThrow(() => withBlackboxRunCleanupExclusion(registryPath, CLEANUP_REASON, () => undefined));
  assert.throws(
    () => withBlackboxRunCleanupExclusion(registryPath, 'a different administrative reason', () => undefined),
    /cleanup.*reason|different.*cleanup/i,
  );
  assert.throws(() => withBlackboxRunClaimExclusion(registryPath, () => undefined), /cleanup.*started/i);
});

test('legacy failed-run recovery reactivates the row inside claim exclusion before cleanup can quiesce', (t) => {
  const base = workspace(t);
  const registryPath = join(base, 'registry', 'runs.sqlite');
  const cap = capability('5');
  let registry = new BlackboxRunRegistry(registryPath);
  registry.claim(cap, NOW);
  registry.fail(cap, NOW + 1);
  registry.close();

  registry = new BlackboxRunRegistry(registryPath);
  const claimed = registry.claim(cap, NOW + 2);
  assert.equal(claimed.record.state, 'provisioning', 'legacy recovery must be visible to quiescence');
  assert.throws(() => withBlackboxRunCleanupExclusion(registryPath, CLEANUP_REASON, () => {
    const db = new DatabaseSync(registryPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT state FROM runs WHERE run_id=?').get(cap.runId) as unknown as { state: string };
      assert.equal(row.state, 'provisioning');
      throw new Error('cleanup refused active legacy recovery');
    } finally {
      db.close();
    }
  }), /cleanup refused active legacy recovery/);
  registry.close();
});

test('cleanup kill-switch retry authenticates the exact revocation and never reopens another revoked policy', (t) => {
  const base = workspace(t);
  const root = join(base, 'operator');
  const store = new BlackboxPolicyStore(root);
  const created = store.create(policyInput(root, join(base, 'trusted', 'head.json')));
  const revoked = store.killSwitchForCleanup(CLEANUP_REASON, NOW);
  assert.equal(revoked.policyGeneration, created.policyGeneration + 1);

  const reopened = new BlackboxPolicyStore(root);
  assert.deepEqual(reopened.killSwitchForCleanup(CLEANUP_REASON, NOW + 1), revoked);
  assert.throws(() => reopened.killSwitchForCleanup('another revocation', NOW + 2), /revoked|exact|reason/i);
  assert.throws(() => reopened.current(), /revoked|kill switch/i);

  const envelope = JSON.parse(readFileSync(store.policyPath, 'utf8')) as Record<string, unknown>;
  envelope.revocationReason = 'attacker-selected cleanup reason';
  writeFileSync(store.policyPath, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
  assert.throws(
    () => new BlackboxPolicyStore(root).killSwitchForCleanup(CLEANUP_REASON, NOW + 3),
    /signature|digest|revoked|unreadable/i,
  );
});

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test('a deferred cross-process claim cannot insert a run while cleanup holds exclusion', async (t) => {
  const base = workspace(t);
  const registryPath = join(base, 'registry', 'runs.sqlite');
  const ready = join(base, 'cleanup-ready');
  const started = join(base, 'claim-started');
  const moduleUrl = pathToFileURL(resolve('src/security/blackbox/runRegistry.ts')).href;
  const script = `
    import {writeFileSync} from 'node:fs';
    import {BlackboxRunRegistry} from ${JSON.stringify(moduleUrl)};
    const registry = new BlackboxRunRegistry(process.argv[1]);
    writeFileSync(process.argv[2], 'started');
    try {
      registry.claimRequest(JSON.parse(process.argv[3]), JSON.parse(process.argv[4]), ${NOW});
      console.log('UNEXPECTED_CLAIM');
    } catch (error) {
      console.log('DENIED:' + error.message);
    } finally {
      registry.close();
    }
  `;
  const child = spawn(process.execPath, [
    '--import', 'tsx/esm', '--input-type=module', '-e', script,
    registryPath, started, JSON.stringify(capability('4')), JSON.stringify(request),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += String(chunk); });
  child.stderr.on('data', (chunk) => { output += String(chunk); });
  const exited = new Promise<number | null>((done, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => done(code));
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

  // Start the child only after the marker is durable and cleanup owns the lock.
  const cleanup = withBlackboxRunCleanupExclusion(registryPath, CLEANUP_REASON, () => {
    writeFileSync(ready, 'ready');
    const deadline = Date.now() + 10_000;
    while (!existsSync(started)) {
      if (Date.now() >= deadline) throw new Error('claim child did not start');
      sleepSync(10);
    }
    // Keep exclusion held across the child's deferred claim attempt.
    sleepSync(150);
  });
  assert.equal(cleanup, undefined);
  assert.equal(existsSync(ready), true);
  assert.equal(await exited, 0, output);
  assert.match(output, /DENIED:.*cleanup.*started/i);
  assert.doesNotMatch(output, /UNEXPECTED_CLAIM/);
  const db = new DatabaseSync(registryPath, { readOnly: true });
  try {
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM runs').get() as unknown as { count: number }).count, 0);
  } finally {
    db.close();
  }
});

interface OperatorFixture {
  base: string;
  globalDir: string;
  config: BlackboxOperatorConfig;
  spec: EngagementSpec;
  policyStore: BlackboxPolicyStore;
  productionTrust: ReturnType<typeof provisionProductionTrust>;
  deliveryPath: string;
}

async function operatorFixture(t: TestContext): Promise<OperatorFixture> {
  const base = workspace(t);
  const globalDir = join(base, 'home', '.shadow');
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key');
  const pinRoot = join(base, 'pin');
  const headsRoot = join(base, 'heads');
  const templateCustodyRoot = join(base, 'template-custody');
  const runCustodyRoot = join(base, 'run-custody');
  mkdirSync(headsRoot, { recursive: true, mode: 0o700 });
  chmodSync(headsRoot, 0o700);
  const productionTrust = provisionProductionTrust({
    workspaceRoot, operatorRoot, trustRoot, keyRoot, pinRoot, epochId: sha256(base), now: () => NOW,
  });
  const policyStore = productionTrust.createPolicyStore();
  const spec = policyStore.create({
    ...policyInput(operatorRoot, join(headsRoot, 'evidence', '{runId}', 'head.json')),
    providerProfiles: Object.values(ROLES),
    trustedClaimHeadPath: join(headsRoot, 'claims', '{runId}', 'head.json'),
  });
  const templateStore = provisionSecretStore({ operatorRoot: templateCustodyRoot, workerRoots: [workspaceRoot] });
  const binding = {
    runId: 'operator_credential_template', policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest,
    role: 'worker', identity: 'identity_a', origin: 'https://target.test', method: 'GET',
    bodySha256: sha256(''), templateId: 'get',
  } as const;
  const locator = templateStore.sealEvidence(Buffer.from('operator-lifecycle-credential-canary'), binding);
  templateStore.cleanup();
  new BlackboxRunCustody({ operatorRoot: runCustodyRoot, workerRoots: [workspaceRoot] });
  const config: BlackboxOperatorConfig = {
    version: 2, operatorRoot, workspaceRoot, trustRoot, keyRoot, pinRoot, headsRoot,
    templateCustodyRoot, runCustodyRoot,
    registryPath: join(operatorRoot, '.shadow', 'blackbox', 'operator-runs.sqlite'),
    resourceDirectory: join(operatorRoot, '.shadow', 'blackbox', 'operator-resources'),
    roleProfiles: ROLES,
    credentialTemplates: [{
      locator, binding, identityHandle: 'identity_a', templateId: 'get', headerName: 'Authorization',
    }],
  };
  const operatorDirectory = join(globalDir, 'blackbox', 'operator');
  mkdirSync(operatorDirectory, { recursive: true, mode: 0o700 });
  chmodSync(join(globalDir, 'blackbox'), 0o700);
  chmodSync(operatorDirectory, 0o700);
  const configPath = join(operatorDirectory, 'config.json');
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const deliveryPath = join(operatorDirectory, 'active-capability.json');
  writeFileSync(deliveryPath, 'signed-delivery-canary\n', { mode: 0o600 });
  return { base, globalDir, config: readBlackboxOperatorConfig(globalDir), spec, policyStore, productionTrust, deliveryPath };
}

async function cleanupCli(f: OperatorFixture, beforeCleanupStep?: (step: BlackboxOperatorCleanupStep) => void) {
  let stdout = '';
  let stderr = '';
  const code = await runBlackboxOperatorCli({
    globalDir: f.globalDir,
    argv: ['cleanup'],
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    ...(beforeCleanupStep ? { beforeCleanupStep } : {}),
  });
  return { code, stdout, stderr };
}

test('all real production provisioning claim paths fail closed on a crashed cleanup marker', async (t) => {
  const f = await operatorFixture(t);
  assert.throws(() => withBlackboxRunCleanupExclusion(f.config.registryPath, CLEANUP_REASON, () => {
    throw new Error('crash after durable marker');
  }), /crash after durable marker/);
  assert.equal(f.policyStore.current().policyGeneration, f.spec.policyGeneration, 'marker crash did not revoke policy');
  const provisioner = new BlackboxProductionProvisioner({
    policyStore: f.policyStore,
    productionTrust: f.productionTrust,
    roleProfiles: ROLES,
    resolveProfile: async () => { throw new Error('claim should fail before profile resolution'); },
    accounting: { estimate: () => zeroUsage(), actual: () => zeroUsage() },
    provisionCredentials: async () => ({ close: () => {} }),
    registryPath: f.config.registryPath,
    resourceDirectory: f.config.resourceDirectory,
    workspaceRoot: f.config.workspaceRoot,
    now: () => NOW,
  });
  const cap = f.policyStore.issueCapability({
    engagementId: f.spec.engagementId, maxDepth: 0, ttlMs: 60_000, now: NOW,
  });
  const input = {
    capability: cap, spec: f.spec, comparatorIds: [], task: request.task,
    ctx: { workspaceRoot: f.config.workspaceRoot } as ToolContext, now: NOW,
  };
  await assert.rejects(provisioner.provisionRun(input), /cleanup.*started/i);
  await assert.rejects(provisioner.provisionRunOutcome(input), /cleanup.*started/i);
  await assert.rejects(provisioner.resumeRunOutcome(input, recovery), /cleanup.*started/i);
  const db = new DatabaseSync(f.config.registryPath, { readOnly: true });
  try {
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM runs').get() as unknown as { count: number }).count, 0);
  } finally {
    db.close();
  }
});

test('each post-revocation cleanup failure retries through reopen and clears config only after destruction', async (t) => {
  for (const step of ['delivery', 'template-custody', 'run-custody', 'config'] as const) {
    await t.test(step, async (t) => {
      const f = await operatorFixture(t);
      let injected = false;
      const first = await cleanupCli(f, (current) => {
        if (current !== step || injected) return;
        injected = true;
        // Simulate an ambiguous I/O result: the expected artifact may already
        // be gone even though the operation reports failure.
        if (current === 'delivery') rmSync(f.deliveryPath, { force: true });
        if (current === 'template-custody') rmSync(f.config.templateCustodyRoot, { recursive: true, force: true });
        if (current === 'run-custody') rmSync(f.config.runCustodyRoot, { recursive: true, force: true });
        throw new Error(`injected ${current} I/O failure`);
      });
      assert.equal(first.code, 1, first.stderr);
      assert.match(first.stderr, new RegExp(`injected ${step} I/O failure`));
      assert.equal(readBlackboxOperatorConfig(f.globalDir).credentialTemplates.length, 1, 'config cleared after failure');
      const envelope = JSON.parse(readFileSync(f.policyStore.policyPath, 'utf8')) as { revokedAt?: number };
      assert.equal(typeof envelope.revokedAt, 'number', 'failure happened before revocation');

      const retry = await cleanupCli(f);
      assert.equal(retry.code, 0, retry.stderr);
      assert.equal(existsSync(f.deliveryPath), false);
      assert.equal(existsSync(f.config.templateCustodyRoot), false);
      assert.equal(existsSync(f.config.runCustodyRoot), false);
      assert.equal(readBlackboxOperatorConfig(f.globalDir).credentialTemplates.length, 0);
      const reopened = openProductionTrust({ keyRoot: f.config.keyRoot, now: () => NOW }).createPolicyStore();
      assert.equal(reopened.killSwitchForCleanup(CLEANUP_REASON, NOW + 1).policyGeneration, f.spec.policyGeneration + 1);
      assert.equal((await cleanupCli(f)).code, 0, 'completed cleanup must be idempotent');
    });
  }
});

test('first-attempt and retry canaries remain non-destructive and never bypass layout checks', async (t) => {
  const f = await operatorFixture(t);
  const canary = join(f.config.templateCustodyRoot, 'durable', 'unexpected-canary');
  writeFileSync(canary, 'preserve me', { mode: 0o600 });
  const refused = await cleanupCli(f);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /unexpected entry/);
  assert.equal(readFileSync(canary, 'utf8'), 'preserve me');
  assert.equal(readBlackboxOperatorConfig(f.globalDir).credentialTemplates.length, 1);
  assert.equal((JSON.parse(readFileSync(f.policyStore.policyPath, 'utf8')) as { revokedAt?: number }).revokedAt, undefined);
  assert.equal(withBlackboxRunClaimExclusion(f.config.registryPath, () => 'claims-open'), 'claims-open');

  rmSync(canary);
  let injected = false;
  const failed = await cleanupCli(f, (step) => {
    if (step === 'delivery' && !injected) {
      injected = true;
      throw new Error('post-revocation failure');
    }
  });
  assert.equal(failed.code, 1);
  writeFileSync(canary, 'preserve retry canary', { mode: 0o600 });
  const retryRefused = await cleanupCli(f);
  assert.equal(retryRefused.code, 1);
  assert.match(retryRefused.stderr, /unexpected entry/);
  assert.equal(readFileSync(canary, 'utf8'), 'preserve retry canary');
  assert.equal(readBlackboxOperatorConfig(f.globalDir).credentialTemplates.length, 1);
  rmSync(canary);
  assert.equal((await cleanupCli(f)).code, 0);
});

test('direct credentials CLI allows distinct headers for one identity/template but rejects an exact triple duplicate', async (t) => {
  const f = await operatorFixture(t);
  const entry = {
    identityHandle: 'identity_a', templateId: 'get', role: 'worker', headerName: 'X-Api-Key',
    secretBase64url: Buffer.from('second-header-credential-canary').toString('base64url'),
  };
  const invoke = () => spawnSync(process.execPath, [
    '--import', 'tsx/esm', 'src/index.ts', 'blackbox', 'credentials',
  ], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: join(f.base, 'home'), SHADOW_GUARDRAILS: 'on' },
    encoding: 'utf8', input: JSON.stringify([entry]), timeout: 60_000,
  });
  const added = invoke();
  assert.equal(added.status, 0, JSON.stringify({ stdout: added.stdout, stderr: added.stderr }));
  const config = readBlackboxOperatorConfig(f.globalDir);
  assert.equal(config.credentialTemplates.length, 2);
  assert.equal(config.credentialTemplates.filter((item) =>
    item.identityHandle === 'identity_a' && item.templateId === 'get').length, 2);
  assert.equal(config.credentialTemplates.some((item) => item.headerName === 'X-Api-Key'), true);
  assert.equal(JSON.stringify(config).includes('second-header-credential-canary'), false);

  const duplicate = invoke();
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /identity\/template\/header bindings must be unique/);
  assert.equal(readBlackboxOperatorConfig(f.globalDir).credentialTemplates.length, 2);
});

test('cleanup verification removes a dangling delivery symlink before clearing config', async (t) => {
  const f = await operatorFixture(t);
  const first = await cleanupCli(f, (step) => {
    if (step === 'delivery') throw new Error('revoked before delivery removal');
  });
  assert.equal(first.code, 1);
  rmSync(f.deliveryPath);
  symlinkSync(join(f.base, 'missing-delivery-target'), f.deliveryPath);
  assert.equal(existsSync(f.deliveryPath), false, 'fixture confirms this is a dangling symlink');
  const retried = await cleanupCli(f);
  assert.equal(retried.code, 0, retried.stderr);
  assert.throws(() => lstatSync(f.deliveryPath), /ENOENT/, 'directory entry must actually be removed');
  assert.equal(readBlackboxOperatorConfig(f.globalDir).credentialTemplates.length, 0);
});

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

test('paused issue and credentials writers cannot recreate state after cleanup', async (t) => {
  for (const command of ['issue', 'credentials'] as const) {
    await t.test(command, async (t) => {
      const f = await operatorFixture(t);
      const ready = join(f.base, `${command}-ready`);
      const release = join(f.base, `${command}-release`);
      const taskPath = join(f.base, 'task.txt');
      writeFileSync(taskPath, request.task, { mode: 0o600 });
      const argv = command === 'issue' ? ['issue', '--task-file', taskPath] : ['credentials'];
      const moduleUrl = pathToFileURL(resolve('src/security/blackbox/operatorCli.ts')).href;
      const script = `
        import {existsSync,writeFileSync} from 'node:fs';
        import {runBlackboxOperatorCli} from ${JSON.stringify(moduleUrl)};
        const code = await runBlackboxOperatorCli({
          globalDir: process.argv[1], argv: JSON.parse(process.argv[2]),
          stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text),
          beforeAdministrativeWrite: () => {
            writeFileSync(process.argv[3], 'ready');
            while (!existsSync(process.argv[4])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          },
        });
        process.exitCode = code;
      `;
      const child = spawn(process.execPath, [
        '--import', 'tsx/esm', '--input-type=module', '-e', script,
        f.globalDir, JSON.stringify(argv), ready, release,
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk) => { output += String(chunk); });
      child.stderr.on('data', (chunk) => { output += String(chunk); });
      const exited = new Promise<number | null>((done, reject) => {
        child.on('error', reject);
        child.on('exit', (code) => done(code));
      });
      t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
      if (command === 'credentials') {
        child.stdin.end(JSON.stringify([{
          identityHandle: 'identity_a', templateId: 'get', role: 'worker', headerName: 'X-Api-Key',
          secretBase64url: Buffer.from('paused-writer-canary').toString('base64url'),
        }]));
      } else {
        child.stdin.end();
      }
      await waitForFile(ready);
      assert.equal((await cleanupCli(f)).code, 0, 'cleanup completed while writer was paused');
      writeFileSync(release, 'release');
      assert.equal(await exited, 1, output);
      assert.match(output, /cleanup.*started/i);
      assert.equal(existsSync(f.deliveryPath), false, 'paused issue did not recreate delivery');
      assert.deepEqual(readBlackboxOperatorConfig(f.globalDir).credentialTemplates, [], 'paused writer did not restore stale config');
    });
  }
});

test('cleanup winning before the resume second admin recheck prevents the recovery write', async (t) => {
  const base = workspace(t);
  const registryPath = join(base, 'registry', 'runs.sqlite');
  const cap = capability('6');
  const setup = new BlackboxRunRegistry(registryPath);
  setup.claimRequest(cap, request, NOW);
  setup.close();
  const ready = join(base, 'resume-ready');
  const release = join(base, 'resume-release');
  const moduleUrl = pathToFileURL(resolve('src/security/blackbox/runRegistry.ts')).href;
  const script = `
    import {existsSync,writeFileSync} from 'node:fs';
    import {BlackboxRunRegistry} from ${JSON.stringify(moduleUrl)};
    const registry = new BlackboxRunRegistry(process.argv[1]);
    try {
      registry.resumeRequest(JSON.parse(process.argv[2]), JSON.parse(process.argv[3]), JSON.parse(process.argv[4]), ${NOW}, undefined, () => {
        writeFileSync(process.argv[5], 'ready');
        while (!existsSync(process.argv[6])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      });
      console.log('UNEXPECTED_RESUME');
    } catch (error) {
      console.log('DENIED:' + error.message);
    } finally {
      registry.close();
    }
  `;
  const child = spawn(process.execPath, [
    '--import', 'tsx/esm', '--input-type=module', '-e', script,
    registryPath, JSON.stringify(cap), JSON.stringify(request), JSON.stringify(recovery), ready, release,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += String(chunk); });
  child.stderr.on('data', (chunk) => { output += String(chunk); });
  const exited = new Promise<number | null>((done, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => done(code));
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await waitForFile(ready);
  assert.throws(() => withBlackboxRunCleanupExclusion(registryPath, CLEANUP_REASON, () => {
    throw new Error('cleanup won the resume window');
  }), /cleanup won the resume window/);
  writeFileSync(release, 'release');
  assert.equal(await exited, 0, output);
  assert.match(output, /DENIED:.*cleanup.*started/i);
  assert.doesNotMatch(output, /UNEXPECTED_RESUME/);
  const db = new DatabaseSync(registryPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT state,recovery_json FROM runs WHERE run_id=?').get(cap.runId) as unknown as {
      state: string; recovery_json: string | null;
    };
    assert.equal(row.state, 'provisioning');
    assert.equal(row.recovery_json, null);
  } finally {
    db.close();
  }
});

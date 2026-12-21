import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  canonicalJson,
  sha256,
  type BlackboxResult,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import {
  BlackboxRunRegistry,
  BlackboxRunRegistryConflictError,
  type BlackboxRunRecoveryAuthorization,
} from '../src/security/blackbox/runRegistry.js';
import {
  BlackboxRunResources,
  ResourceConflictError,
  type ResourceLimits,
  type RootHandle,
} from '../src/security/blackbox/resources.js';

const registryModule = pathToFileURL(resolve('src/security/blackbox/runRegistry.ts')).href;
const resourcesModule = pathToFileURL(resolve('src/security/blackbox/resources.ts')).href;
const evidenceHash = (value: string): string => createHash('sha256').update(value).digest('hex');

function workspace(t: { after: (fn: () => void) => void }): string {
  const parent = join(process.cwd(), '.shadow');
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, 'blackbox-registry-recovery-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function capability(nonce = 'a'.repeat(64)): RunCapability {
  return {
    version: 'blackbox-v1',
    runId: `run_${'1'.repeat(32)}`,
    engagementId: 'engagement_recovery',
    policyGeneration: 3,
    policyDigest: 'b'.repeat(64),
    nonce,
    issuedAt: 1,
    expiresAt: 1000,
    maxDepth: 0,
    publicKeyId: 'host-key',
    signature: 'abcd',
  };
}

function request(task = 'inspect the authorized target'): { task: string; comparatorIds: string[] } {
  return { task, comparatorIds: ['cmp_baseline', 'cmp_test'] };
}

function result(cap: RunCapability, answer = 'durable answer'): BlackboxResult {
  return {
    version: 'blackbox-v1',
    runId: cap.runId,
    engagementId: cap.engagementId,
    policyGeneration: cap.policyGeneration,
    policyDigest: cap.policyDigest,
    executionStatus: 'completed',
    verificationStatus: 'observation_reproduced',
    findingIds: [],
    claimIds: [],
    receiptIds: [],
    roster: [],
    denials: [],
    resourceUsage: {
      requests: 0,
      bytes: 0,
      inputTokens: 0,
      outputTokens: 0,
      costConfidence: 'known',
      survivingSideEffects: [],
    },
    answer,
  };
}

function limits(): ResourceLimits {
  return { inputTokens: 100n, outputTokens: 100n, costMicros: 1000n, requests: 10n, bytes: 10000n };
}

function root(cap: RunCapability): RootHandle {
  return {
    rootId: `root_${'2'.repeat(32)}`,
    rootSecret: `roots_${'3'.repeat(64)}`,
    runId: cap.runId,
  };
}

function recovery(phase: BlackboxRunRecoveryAuthorization['phase'], proof: BlackboxRunRecoveryAuthorization['proof'], ownerId?: string): BlackboxRunRecoveryAuthorization {
  return {
    phase,
    proof,
    evidenceHash: evidenceHash(`${phase}:${proof}`),
    ...(ownerId ? { expectedOwnerId: ownerId } : {}),
  };
}

interface ChildResult { code: number | null; signal: NodeJS.Signals | null; output: string }
function child(script: string, args: string[] = []): Promise<ChildResult> {
  return new Promise((done, reject) => {
    const processHandle = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    processHandle.stdout.on('data', (chunk) => { output += String(chunk); });
    processHandle.stderr.on('data', (chunk) => { output += String(chunk); });
    processHandle.on('error', reject);
    processHandle.on('exit', (code, signal) => done({ code, signal, output }));
  });
}

const registryImport = `import {BlackboxRunRegistry} from ${JSON.stringify(registryModule)};`;
const resourcesImport = `import {BlackboxRunResources,newBlackboxRootHandle} from ${JSON.stringify(resourcesModule)};`;

test('completed request replay is durable and every capability/request mismatch conflicts', (t) => {
  const base = workspace(t);
  const path = join(base, 'registry', 'runs.sqlite');
  const cap = capability();
  const req = request();
  const handle = root(cap);
  const expected = result(cap);
  let registry = new BlackboxRunRegistry(path);
  assert.equal(registry.claimRequest(cap, req, 1).decision, 'provision');
  registry.stageRecoveryRoot(cap, req, handle, 'owner_recovery', 2);
  registry.completeProvisioningRequest(cap, req, handle, 'owner_recovery', 3);
  assert.deepEqual(registry.completeRequest(cap, req, expected, 4), expected);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  const replay = registry.claimRequest(cap, req, 5);
  assert.equal(replay.decision, 'replay');
  assert.deepEqual(replay.result, expected);
  assert.equal(replay.created, false);
  assert.deepEqual(registry.completeRequest(cap, req, expected, 6), expected);
  assert.throws(() => registry.completeRequest(cap, req, result(cap, 'different answer'), 6), BlackboxRunRegistryConflictError);
  assert.throws(() => registry.claimRequest(cap, request('different task'), 6), /request replay binding mismatch/);
  assert.throws(() => registry.claimRequest({ ...cap, nonce: 'f'.repeat(64) }, req, 6), /replay binding mismatch/);
  assert.throws(() => registry.claimRequest({ ...cap, engagementId: 'other' }, req, 6), /replay binding mismatch/);
  registry.close();
});

test('provisioning, ready, failed, and uncertain phases require explicit proof-based resume', (t) => {
  const base = workspace(t);
  const path = join(base, 'runs.sqlite');
  const cap = capability();
  const req = request();
  const handle = root(cap);
  let registry = new BlackboxRunRegistry(path);
  registry.claimRequest(cap, req, 1);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.claimRequest(cap, req, 2).decision, 'operator_recovery');
  registry.close();
  registry = new BlackboxRunRegistry(path);
  assert.throws(() => registry.resumeRequest(cap, req, recovery('provisioning', 'clean_failure'), 3), /proof is not valid/);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  const resumedProvisioning = registry.resumeRequest(cap, req, recovery('provisioning', 'idempotent_provisioning'), 4);
  assert.equal(resumedProvisioning.decision, 'resume');
  assert.equal(resumedProvisioning.record.state, 'provisioning');
  registry.stageRecoveryRoot(cap, req, handle, 'owner_phases', 5);
  registry.completeProvisioningRequest(cap, req, handle, 'owner_phases', 6);
  registry.failRequest(cap, req, 'uncertain', evidenceHash('ambiguous dispatch'), 7);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.claimRequest(cap, req, 8).decision, 'operator_recovery');
  registry.close();
  registry = new BlackboxRunRegistry(path);
  assert.throws(() => registry.resumeRequest(cap, req, recovery('ready', 'dead_owner_clean_root', 'owner_phases'), 9), /phase or request binding mismatch/);
  registry.close();
  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.resumeRequest(cap, req, recovery('uncertain', 'operator_confirmed'), 10).record.state, 'provisioning');
  registry.failRequest(cap, req, 'failed', evidenceHash('proven clean failure'), 11);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.resumeRequest(cap, req, recovery('failed', 'clean_failure'), 12).record.state, 'provisioning');
  registry.completeProvisioningRequest(cap, req, handle, 'owner_phases', 13);
  registry.failRequest(cap, req, 'failed', evidenceHash('clean before dispatch'), 14);
  registry.close();
  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.resumeRequest(cap, req, recovery('failed', 'clean_failure'), 15).record.state, 'provisioning');
  registry.completeProvisioningRequest(cap, req, handle, 'owner_phases', 16);
  assert.equal(registry.completeRequest(cap, req, result(cap), 17).answer, 'durable answer');
  registry.close();
});

test('existing noncompleted records cannot bypass the proof-based resume gate', (t) => {
  const base = workspace(t);
  const path = join(base, 'runs.sqlite');
  const cap = capability();
  const req = request();
  const handle = root(cap);
  let registry = new BlackboxRunRegistry(path);
  registry.claimRequest(cap, req, 1);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.claimRequest(cap, req, 2).decision, 'operator_recovery');
  assert.throws(() => registry.stageRecoveryRoot(cap, req, handle, 'owner_gate', 3), /proof-based resume/);
  assert.throws(() => registry.completeProvisioningRequest(cap, req, handle, 'owner_gate', 3), /proof-based resume/);
  assert.throws(() => registry.completeRequest(cap, req, result(cap), 3), /proof-based resume|only a ready/);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  registry.resumeRequest(cap, req, recovery('provisioning', 'idempotent_provisioning'), 4);
  registry.stageRecoveryRoot(cap, req, handle, 'owner_gate', 5);
  registry.completeProvisioningRequest(cap, req, handle, 'owner_gate', 6);
  registry.close();

  registry = new BlackboxRunRegistry(path);
  assert.equal(registry.claimRequest(cap, req, 7).decision, 'operator_recovery');
  assert.throws(() => registry.completeProvisioningRequest(cap, req, handle, 'owner_gate', 8), /proof-based resume/);
  assert.throws(() => registry.completeRequest(cap, req, result(cap), 8), /proof-based resume/);
  registry.resumeRequest(cap, req, recovery('ready', 'dead_owner_clean_root', 'owner_gate'), 9);
  assert.equal(registry.completeRequest(cap, req, result(cap), 10).answer, 'durable answer');
  registry.close();
});

test('a real crash after atomic result commit replays without provisioning again', async (t) => {
  const base = workspace(t);
  const path = join(base, 'runs.sqlite');
  const cap = capability();
  const req = request();
  const handle = root(cap);
  const script = `${registryImport}
    const registry=new BlackboxRunRegistry(process.argv[1]);
    const cap=JSON.parse(process.argv[2]);
    const req=JSON.parse(process.argv[3]);
    const handle=JSON.parse(process.argv[4]);
    const result=JSON.parse(process.argv[5]);
    registry.claimRequest(cap,req,1);
    registry.stageRecoveryRoot(cap,req,handle,'owner_crash',2);
    registry.completeProvisioningRequest(cap,req,handle,'owner_crash',3);
    registry.completeRequest(cap,req,result,4);
    process.exit(23);`;
  const crashed = await child(script, [path, JSON.stringify(cap), JSON.stringify(req), JSON.stringify(handle), JSON.stringify(result(cap))]);
  assert.equal(crashed.code, 23, crashed.output);

  const registry = new BlackboxRunRegistry(path);
  const replay = registry.claimRequest(cap, req, 5);
  assert.equal(replay.decision, 'replay');
  assert.deepEqual(replay.result, result(cap));
  registry.close();
});

test('multiprocess active contention has one lease holder and completed replay has identical winners', async (t) => {
  const base = workspace(t);
  const path = join(base, 'runs.sqlite');
  const cap = capability();
  const req = request();
  const activeScript = `${registryImport}
    const registry=new BlackboxRunRegistry(process.argv[1]);
    const cap=JSON.parse(process.argv[2]);
    const req=JSON.parse(process.argv[3]);
    try {
      const claim=registry.claimRequest(cap,req,1);
      console.log('ACQUIRED '+claim.decision);
      setInterval(()=>{},1000);
    } catch (error) {
      console.log('REJECTED '+error.message);
      registry.close();
    }`;
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, [
    '--import', 'tsx/esm', '--input-type=module', '-e', activeScript,
    path, JSON.stringify(cap), JSON.stringify(req),
  ], { stdio: ['ignore', 'pipe', 'pipe'] }));
  const firstLines = await Promise.all(children.map((processHandle) => new Promise<string>((done, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`child output timeout: ${output}`)), 10000);
    processHandle.stdout.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes('\n')) {
        clearTimeout(timer);
        done(output.split('\n')[0]!);
      }
    });
    processHandle.stderr.on('data', (chunk) => { output += String(chunk); });
    processHandle.on('error', reject);
    processHandle.on('exit', (code) => {
      clearTimeout(timer);
      done(output.trim() || `EXIT ${code}`);
    });
  })));
  await Promise.all(children.map((processHandle) => {
    if (processHandle.exitCode !== null || processHandle.signalCode !== null) return Promise.resolve();
    return new Promise((done) => {
      processHandle.once('exit', done);
      processHandle.kill('SIGKILL');
    });
  }));
  assert.equal(firstLines.filter((line) => line.startsWith('ACQUIRED')).length, 1, JSON.stringify(firstLines));
  assert.equal(firstLines.filter((line) => line.startsWith('REJECTED')).length, 3, JSON.stringify(firstLines));

  const setup = new BlackboxRunRegistry(path);
  const resumed = setup.resumeRequest(cap, req, recovery('provisioning', 'idempotent_provisioning'), 2);
  assert.equal(resumed.decision, 'resume');
  const handle = root(cap);
  setup.stageRecoveryRoot(cap, req, handle, 'owner_multiprocess', 3);
  setup.completeProvisioningRequest(cap, req, handle, 'owner_multiprocess', 4);
  setup.completeRequest(cap, req, result(cap), 5);
  setup.close();

  const replayScript = `${registryImport}
    const registry=new BlackboxRunRegistry(process.argv[1]);
    const claim=registry.claimRequest(JSON.parse(process.argv[2]),JSON.parse(process.argv[3]),6);
    console.log(claim.decision+':'+claim.result.answer);
    registry.close();`;
  const replays = await Promise.all(Array.from({ length: 4 }, () => child(replayScript, [path, JSON.stringify(cap), JSON.stringify(req)])));
  assert.ok(replays.every((entry) => entry.code === 0), JSON.stringify(replays));
  assert.deepEqual(new Set(replays.map((entry) => entry.output.trim())), new Set(['replay:durable answer']));
});

test('staged root bearer intent survives crashes and resource ensure-or-conflict never mints a second root', async (t) => {
  const base = workspace(t);
  const registryPath = join(base, 'runs.sqlite');
  const resourcePath = join(base, 'resources.sqlite');
  const cap = capability();
  const req = request();
  const crashScript = `${registryImport}\n${resourcesImport}
    const registry=new BlackboxRunRegistry(process.argv[1]);
    const cap=JSON.parse(process.argv[2]);
    const req=JSON.parse(process.argv[3]);
    const handle=newBlackboxRootHandle(cap.runId);
    registry.claimRequest(cap,req,1);
    registry.stageRecoveryRoot(cap,req,handle,'owner_root_crash',2);
    console.log(JSON.stringify(handle));
    process.exit(17);`;
  const crashed = await child(crashScript, [registryPath, JSON.stringify(cap), JSON.stringify(req)]);
  assert.equal(crashed.code, 17, crashed.output);
  const stagedHandle = JSON.parse(crashed.output.trim()) as RootHandle;

  let registry = new BlackboxRunRegistry(registryPath);
  assert.equal(registry.claimRequest(cap, req, 3).decision, 'operator_recovery');
  registry.close();
  registry = new BlackboxRunRegistry(registryPath);
  registry.resumeRequest(cap, req, recovery('provisioning', 'idempotent_provisioning'), 4);
  assert.deepEqual(registry.recoveryRoot(), stagedHandle);
  let resources = new BlackboxRunResources(resourcePath, { ownerId: 'owner_root_crash', now: () => 5 });
  const created = resources.createRoot({ runId: cap.runId, limits: limits(), maxDepth: 0, allowDelegation: false, handle: stagedHandle });
  assert.deepEqual(created, stagedHandle);
  assert.deepEqual(resources.createRoot({ runId: cap.runId, limits: limits(), maxDepth: 0, allowDelegation: false, handle: stagedHandle }), stagedHandle);
  assert.equal(resources.listEvents(stagedHandle).filter((event) => event.kind === 'root_created').length, 1);
  assert.throws(() => resources.createRoot({
    runId: cap.runId, limits: limits(), maxDepth: 0, allowDelegation: false,
    handle: { ...stagedHandle, rootSecret: `roots_${'f'.repeat(64)}` },
  }), ResourceConflictError);
  // Crash after the resource root commit but before the registry can mark the
  // run ready. The staged plaintext bearer must reproduce this exact root.
  resources.close();
  registry.close();
  registry = new BlackboxRunRegistry(registryPath);
  registry.resumeRequest(cap, req, recovery('provisioning', 'idempotent_provisioning'), 6);
  resources = new BlackboxRunResources(resourcePath, { ownerId: 'owner_root_crash', now: () => 7 });
  assert.deepEqual(resources.createRoot({ runId: cap.runId, limits: limits(), maxDepth: 0, allowDelegation: false, handle: stagedHandle }), stagedHandle);
  assert.equal(resources.listEvents(stagedHandle).filter((event) => event.kind === 'root_created').length, 1);
  registry.completeProvisioningRequest(cap, req, stagedHandle, 'owner_root_crash', 8);
  resources.close();
  registry.close();

  registry = new BlackboxRunRegistry(registryPath);
  registry.resumeRequest(cap, req, recovery('ready', 'dead_owner_clean_root', 'owner_root_crash'), 9);
  resources = new BlackboxRunResources(resourcePath, { ownerId: 'owner_root_crash', now: () => 10 });
  assert.deepEqual(resources.createRoot({ runId: cap.runId, limits: limits(), maxDepth: 0, allowDelegation: false, handle: stagedHandle }), stagedHandle);
  assert.equal(resources.snapshot(stagedHandle).operations.length, 0);
  assert.equal(resources.listEvents(stagedHandle).filter((event) => event.kind === 'root_created').length, 1);
  registry.completeRequest(cap, req, result(cap), 11);
  resources.close();
  registry.close();

  registry = new BlackboxRunRegistry(registryPath);
  assert.equal(registry.claimRequest(cap, req, 10).decision, 'replay');
  registry.close();
});

test('malformed, future, and tampered registry schemas are rejected without rewriting the original', (t) => {
  const base = workspace(t);
  const digestDirectory = (path: string): Record<string, string> => Object.fromEntries(readdirSync(path).sort().map((name) => [
    name, createHash('sha256').update(readFileSync(join(path, name))).digest('hex'),
  ]));

  const unrecognized = join(base, 'unrecognized.sqlite');
  writeFileSync(unrecognized, 'not a sqlite database');
  const unrecognizedBefore = readFileSync(unrecognized);
  assert.throws(() => new BlackboxRunRegistry(unrecognized));
  assert.deepEqual(readFileSync(unrecognized), unrecognizedBefore);

  const futureDirectory = join(base, 'future');
  mkdirSync(futureDirectory);
  const future = join(futureDirectory, 'runs.sqlite');
  const futureDb = new DatabaseSync(future);
  futureDb.exec(`PRAGMA application_id=${0x42424c52};PRAGMA user_version=99;CREATE TABLE runs(id INTEGER);`);
  futureDb.close();
  const futureBefore = digestDirectory(futureDirectory);
  assert.throws(() => new BlackboxRunRegistry(future), /newer.*99/);
  assert.deepEqual(digestDirectory(futureDirectory), futureBefore);

  const malformedDirectory = join(base, 'malformed');
  mkdirSync(malformedDirectory);
  const malformed = join(malformedDirectory, 'runs.sqlite');
  const malformedDb = new DatabaseSync(malformed);
  malformedDb.exec(`PRAGMA application_id=${0x42424c52};PRAGMA user_version=2;CREATE TABLE runs(id INTEGER);`);
  malformedDb.close();
  const malformedBefore = digestDirectory(malformedDirectory);
  assert.throws(() => new BlackboxRunRegistry(malformed), /schema does not exactly match/);
  assert.deepEqual(digestDirectory(malformedDirectory), malformedBefore);

  const tamperedDirectory = join(base, 'tampered');
  const tampered = join(tamperedDirectory, 'runs.sqlite');
  const cap = capability();
  const req = request();
  const handle = root(cap);
  const registry = new BlackboxRunRegistry(tampered);
  registry.claimRequest(cap, req, 1);
  registry.stageRecoveryRoot(cap, req, handle, 'owner_tampered', 2);
  registry.completeProvisioningRequest(cap, req, handle, 'owner_tampered', 3);
  registry.completeRequest(cap, req, result(cap), 4);
  registry.close();
  const db = new DatabaseSync(tampered);
  db.prepare('UPDATE runs SET result_json=?').run('{}');
  db.close();
  const tamperedBefore = digestDirectory(tamperedDirectory);
  assert.throws(() => new BlackboxRunRegistry(tampered));
  assert.deepEqual(digestDirectory(tamperedDirectory), tamperedBefore);
});

test('registry rejects leaf, sidecar, parent, and grandparent symlinks before creation', (t) => {
  const base = workspace(t);
  const outside = join(base, 'outside');
  mkdirSync(outside);
  const alias = join(base, 'alias');
  symlinkSync(outside, alias, 'dir');
  assert.throws(() => new BlackboxRunRegistry(join(alias, 'child', 'runs.sqlite')), /ancestor/);
  assert.throws(() => new BlackboxRunResources(join(alias, 'resources.sqlite')), /ancestor/);
  assert.equal(existsSync(join(outside, 'child')), false);

  const leafTarget = join(base, 'leaf-target');
  writeFileSync(leafTarget, 'target');
  const leaf = join(base, 'leaf.sqlite');
  symlinkSync(leafTarget, leaf, 'file');
  assert.throws(() => new BlackboxRunRegistry(leaf), /non-symlink file/);
  assert.equal(readFileSync(leafTarget, 'utf8'), 'target');

  const sidecarDirectory = join(base, 'sidecar');
  const sidecar = join(sidecarDirectory, 'runs.sqlite');
  const registry = new BlackboxRunRegistry(sidecar);
  registry.close();
  if (existsSync(sidecar + '-wal')) rmSync(sidecar + '-wal');
  const sidecarTarget = join(base, 'sidecar-target');
  writeFileSync(sidecarTarget, 'do not chmod or follow');
  symlinkSync(sidecarTarget, sidecar + '-wal', 'file');
  assert.throws(() => new BlackboxRunRegistry(sidecar), /non-symlink file/);
  assert.equal(readFileSync(sidecarTarget, 'utf8'), 'do not chmod or follow');
});

test('legacy completed rows remain readable but never acquire an automatic replay result', (t) => {
  const base = workspace(t);
  const path = join(base, 'runs.sqlite');
  const cap = capability();
  const registry = new BlackboxRunRegistry(path);
  registry.claim(cap, 1);
  registry.complete(cap, 2);
  registry.close();
  const reopened = new BlackboxRunRegistry(path);
  assert.equal(reopened.claim(cap, 3).record.state, 'completed');
  reopened.close();
  const requestAware = new BlackboxRunRegistry(path);
  assert.throws(() => requestAware.claimRequest(cap, request(), 4), /binding mismatch/);
  requestAware.close();
});

test('an exact v1 registry migrates atomically and preserves legacy root recovery', (t) => {
  const base = workspace(t);
  const path = join(base, 'v1.sqlite');
  const cap = capability();
  const handle = root(cap);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA application_id=${0x42424c52};
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY,
      nonce TEXT NOT NULL,
      capability_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('provisioning','ready','completed','failed')),
      root_id TEXT,
      root_secret TEXT,
      owner_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK((root_id IS NULL) = (root_secret IS NULL))
    );
    PRAGMA user_version=1;`);
  db.prepare(`INSERT INTO runs(
    run_id,nonce,capability_hash,state,root_id,root_secret,owner_id,created_at,updated_at
  ) VALUES (?,?,?,'ready',?,?,?,1,1)`).run(
    cap.runId, cap.nonce, sha256(canonicalJson(cap)), handle.rootId, handle.rootSecret, 'owner_v1',
  );
  db.close();

  const migrated = new BlackboxRunRegistry(path);
  const claim = migrated.claim(cap, 2);
  assert.equal(claim.created, false);
  assert.equal(claim.record.state, 'ready');
  assert.deepEqual(migrated.recoveryRoot(), handle);
  migrated.complete(cap, 3);
  migrated.close();
  const version = new DatabaseSync(path, { readOnly: true });
  assert.equal((version.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version, 2);
  version.close();

  const restarted = new BlackboxRunRegistry(path);
  assert.equal(restarted.claim(cap, 4).record.state, 'completed');
  assert.throws(() => restarted.claimRequest(cap, request(), 5), /binding mismatch/);
  restarted.close();
});

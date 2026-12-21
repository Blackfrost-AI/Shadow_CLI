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
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  BlackboxRunResources,
  ResourceConflictError,
  staticDryRunPreflight,
  zeroUsage,
  type BlackboxResourceAdapter,
  type OperationLease,
  type ReserveInput,
  type ResourceLimits,
  type ResourceUsage,
  type RootHandle,
  type SettlementInput,
} from '../src/security/blackbox/resources.js';

const moduleUrl = pathToFileURL(resolve('src/security/blackbox/resources.ts')).href;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const requestHash = (value: string): string => hash(`request:${value}`);
const evidenceHash = (value: string): string => hash(`evidence:${value}`);

function workspace(): string {
  const parent = join(process.cwd(), '.shadow');
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, 'blackbox-resources-test-'));
}

function usage(value: Partial<Omit<ResourceUsage, 'costConfidence'>> & { costConfidence?: 'known' | 'unknown' } = {}): ResourceUsage {
  return {
    inputTokens: value.inputTokens ?? 0n,
    outputTokens: value.outputTokens ?? 0n,
    costMicros: value.costMicros ?? 0n,
    requests: value.requests ?? 0n,
    bytes: value.bytes ?? 0n,
    costConfidence: value.costConfidence ?? 'known',
  };
}

function limits(value: Partial<ResourceLimits> = {}): ResourceLimits {
  return {
    inputTokens: value.inputTokens ?? 1_000n,
    outputTokens: value.outputTokens ?? 1_000n,
    costMicros: value.costMicros ?? 1_000_000n,
    requests: value.requests ?? 100n,
    bytes: value.bytes ?? 1_000_000n,
  };
}

function reserveInput(value: Partial<ReserveInput> = {}): ReserveInput {
  return {
    role: 'worker',
    depth: 0,
    kind: 'http',
    estimate: usage({ requests: 1n, bytes: 10n }),
    requestHash: requestHash('default'),
    ...value,
  };
}

function settlement(value: Partial<SettlementInput> = {}): SettlementInput {
  return {
    actual: usage({ requests: 1n, bytes: 10n, inputTokens: 2n, outputTokens: 3n, costMicros: 4n }),
    evidenceHash: evidenceHash('settlement'),
    remoteOutcome: 'completed',
    ...value,
  };
}

function root(store: BlackboxRunResources, value: Partial<ResourceLimits> = {}, maxDepth = 0, allowDelegation = false): RootHandle {
  return store.createRoot({ runId: 'run_fixture', limits: limits(value), maxDepth, allowDelegation });
}

interface ChildResult { code: number | null; output: string }
function child(script: string, args: string[] = []): Promise<ChildResult> {
  return new Promise((done, reject) => {
    const childProcess = spawn(process.execPath, [
      '--import', 'tsx/esm', '--input-type=module', '-e',
      `import {BlackboxRunResources} from ${JSON.stringify(moduleUrl)};\n${script}`,
      ...args,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    childProcess.stdout.on('data', (chunk) => { output += String(chunk); });
    childProcess.stderr.on('data', (chunk) => { output += String(chunk); });
    childProcess.on('error', reject);
    childProcess.on('exit', (code) => done({ code, output }));
  });
}

function jsLiteral(value: unknown): string {
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (Array.isArray(value)) return `[${value.map(jsLiteral).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}:${jsLiteral(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function directoryDigest(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return Object.fromEntries(readdirSync(path).sort().map((name) => [name, hash(readFileSync(join(path, name)).toString('base64'))]));
}

test('restart, duplicate and conflicting settlement preserve one authoritative accrual and 0600 files', () => {
  const ws = workspace();
  const path = join(ws, 'private', 'resources.sqlite');
  let store = new BlackboxRunResources(path, { ownerId: 'owner-a' });
  try {
    const rootHandle = root(store);
    const lease = store.issueOperation(rootHandle);
    const adapter: BlackboxResourceAdapter = store;
    assert.equal(adapter.reserve(lease, reserveInput()).dispatchAllowed, true);
    const first = adapter.settle(lease, settlement());
    const duplicate = adapter.settle(lease, settlement());
    assert.equal(duplicate.settlementId, first.settlementId);
    assert.throws(() => adapter.settle(lease, settlement({ actual: usage({ requests: 99n }) })), ResourceConflictError);
    assert.equal(adapter.snapshot(rootHandle).settled.requests, 1n);
    store.close();

    store = new BlackboxRunResources(path, { ownerId: 'owner-b' });
    const restarted = store.settle(lease, settlement());
    assert.equal(restarted.settlementId, first.settlementId, 'commit-before-response retry is idempotent after restart');
    const snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.requests, 1n);
    assert.equal(snapshot.settled.bytes, 10n);
    assert.equal(snapshot.outstanding.requests, 0n);
    assert.equal(store.listEvents(rootHandle).filter((event) => event.kind === 'settled').length, 1);
    for (const suffix of ['', '-wal', '-shm']) {
      const file = path + suffix;
      if (existsSync(file)) assert.equal(statSync(file).mode & 0o777, 0o600, file);
    }
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('independent processes cannot double-count concurrent settlement', async () => {
  const ws = workspace();
  const path = join(ws, 'resources.sqlite');
  const store = new BlackboxRunResources(path, { ownerId: 'owner-main' });
  try {
    const rootHandle = root(store);
    const lease = store.issueOperation(rootHandle);
    store.reserve(lease, reserveInput());
    const input = settlement({ actual: usage({ requests: 1n, bytes: 77n, inputTokens: 9n }) });
    const script = `
      const store=new BlackboxRunResources(process.argv[1],{ownerId:'owner-'+process.pid});
      const lease=JSON.parse(process.argv[2]);
      const input=${jsLiteral(input)};
      const receipt=store.settle(lease,input);
      console.log(receipt.settlementId);
      store.close();`;
    const results = await Promise.all(Array.from({ length: 6 }, () => child(script, [path, JSON.stringify(lease)])));
    assert.ok(results.every((result) => result.code === 0), JSON.stringify(results));
    const ids = new Set(results.map((result) => result.output.trim()));
    assert.equal(ids.size, 1, JSON.stringify(results));
    const snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.requests, 1n);
    assert.equal(snapshot.settled.bytes, 77n);
    assert.equal(snapshot.settled.inputTokens, 9n);
    assert.equal(store.listEvents(rootHandle).filter((event) => event.kind === 'settled').length, 1);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('concurrent admissions and exact-fit/over-actual accounting cannot hide root exhaustion', async () => {
  const ws = workspace();
  const path = join(ws, 'resources.sqlite');
  const store = new BlackboxRunResources(path, { ownerId: 'owner-main' });
  try {
    const rootHandle = root(store, { requests: 1n, bytes: 100n });
    const leases = Array.from({ length: 4 }, () => store.issueOperation(rootHandle));
    const script = `
      const store=new BlackboxRunResources(process.argv[1],{ownerId:'owner-'+process.pid});
      const lease=JSON.parse(process.argv[2]);
      const input=${jsLiteral(reserveInput({ requestHash: requestHash('race') }))};
      try { const receipt=store.reserve(lease,input); console.log('ADMITTED '+receipt.dispatchAllowed); }
      catch(error) { console.log('DENIED '+error.code); }
      store.close();`;
    const results = await Promise.all(leases.map((lease) => child(script, [path, JSON.stringify(lease)])));
    assert.ok(results.every((result) => result.code === 0), JSON.stringify(results));
    assert.equal(results.filter((result) => result.output.includes('ADMITTED true')).length, 1, JSON.stringify(results));
    assert.equal(results.filter((result) => result.output.includes('DENIED root_exhausted')).length, 3, JSON.stringify(results));
    assert.equal(store.snapshot(rootHandle).projected.requests, 1n);

    const admitted = leases[results.findIndex((result) => result.output.includes('ADMITTED true'))]!;
    const over = store.settle(admitted, settlement({ actual: usage({ requests: 2n, bytes: 101n }) }));
    assert.equal(over.ceilingExceeded, true, 'actual over-use is recorded, never rejected or clamped');
    const snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.requests, 2n);
    assert.equal(snapshot.remaining.requests, -1n);
    assert.equal(snapshot.withinCeilings, false);
    assert.match(snapshot.quarantineReason ?? '', /ceiling_exceeded/);
    const later = store.issueOperation.bind(store);
    assert.throws(() => later(rootHandle), /quarantined/);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('hard depth, same-root parents, and black-box non-delegation deny before accrual', () => {
  const ws = workspace();
  const store = new BlackboxRunResources(join(ws, 'resources.sqlite'), { ownerId: 'owner-depth' });
  try {
    const deniedRoot = root(store, {}, 4, false);
    const denied = store.issueOperation(deniedRoot);
    assert.throws(() => store.reserve(denied, reserveInput({ role: 'worker', kind: 'delegation' })), /non-delegation/);
    assert.equal(store.snapshot(deniedRoot).projected.requests, 0n);

    const rootHandle = root(store, {}, 2, true);
    const first = store.issueOperation(rootHandle);
    store.reserve(first, reserveInput({ role: 'thinker', kind: 'delegation', estimate: usage({ requests: 1n }) }));
    const second = store.issueOperation(rootHandle);
    store.reserve(second, reserveInput({
      role: 'thinker', kind: 'delegation', depth: 1, parentOperationId: first.operationId,
      estimate: usage({ requests: 1n }), requestHash: requestHash('second'),
    }));
    const leaf = store.issueOperation(rootHandle);
    store.reserve(leaf, reserveInput({
      depth: 2, parentOperationId: second.operationId, estimate: usage({ requests: 1n }), requestHash: requestHash('leaf'),
    }));
    const excessive = store.issueOperation(rootHandle);
    assert.throws(() => store.reserve(excessive, reserveInput({
      role: 'thinker', kind: 'delegation', depth: 2, parentOperationId: second.operationId,
      requestHash: requestHash('excessive'),
    })), /depth cap/);
    const wrongRole = store.issueOperation(rootHandle);
    assert.throws(() => store.reserve(wrongRole, reserveInput({
      role: 'worker', kind: 'delegation', depth: 1, parentOperationId: first.operationId,
      requestHash: requestHash('wrong-role'),
    })), /non-delegation/);

    const otherRoot = root(store, {}, 2, true);
    const crossRoot = store.issueOperation(otherRoot);
    assert.throws(() => store.reserve(crossRoot, reserveInput({
      role: 'thinker', kind: 'delegation', depth: 1, parentOperationId: first.operationId,
      requestHash: requestHash('cross-root'),
    })), /same immutable root/);
    assert.equal(store.snapshot(otherRoot).projected.requests, 0n);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('cancellation linearization blocks new dispatch while abort uncertainty and late settlement remain honest', () => {
  const ws = workspace();
  const store = new BlackboxRunResources(join(ws, 'resources.sqlite'), { ownerId: 'owner-cancel' });
  try {
    const rootHandle = root(store);
    const originalRoot = rootHandle.rootId;
    const otherRoot = root(store);
    const lease = store.issueOperation(rootHandle);
    const reserved = store.reserve(lease, reserveInput({ estimate: usage({ requests: 1n, bytes: 50n }) }));
    const issuedOnly = store.issueOperation(rootHandle);
    const cancellation = store.cancelRoot(rootHandle, { reason: 'operator revocation', evidenceHash: evidenceHash('cancel-root') });
    assert.deepEqual(cancellation.abortOperationIds, [lease.operationId]);
    assert.equal(store.cancelRoot(rootHandle, { reason: 'operator revocation', evidenceHash: evidenceHash('cancel-root') }).cancellationId, cancellation.cancellationId);
    assert.throws(() => store.issueOperation(rootHandle), /linearization point/);
    assert.throws(() => store.reserve(issuedOnly, reserveInput({ requestHash: requestHash('issued-only') })), /linearization point|issued/);
    const replay = store.reserve(lease, reserveInput({ estimate: usage({ requests: 1n, bytes: 50n }) }));
    assert.equal(replay.dispatchAllowed, false);
    assert.equal(replay.previouslyAdmitted, true);
    assert.equal(reserved.dispatchAllowed, true, 'the original commit receipt remains historical evidence');

    const abort = store.cancel(lease, {
      observed: usage({ requests: 1n, bytes: 5n }), evidenceHash: evidenceHash('abort'), remoteOutcome: 'aborted',
    });
    assert.equal(abort.terminal, false);
    assert.equal(abort.unknownRemoteSideEffects, true);
    let snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.bytes, 0n, 'observed abort evidence is not double-added');
    assert.equal(snapshot.outstanding.bytes, 50n);
    assert.equal(snapshot.unknownRemoteSideEffects.length, 1);

    const lateInput = settlement({
      actual: usage({ requests: 1n, bytes: 7n }), evidenceHash: evidenceHash('late'), remoteOutcome: 'unknown',
    });
    const late = store.settle(lease, lateInput);
    assert.equal(store.settle(lease, lateInput).settlementId, late.settlementId);
    snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.rootId, originalRoot);
    assert.equal(snapshot.settled.requests, 1n);
    assert.equal(snapshot.settled.bytes, 7n);
    assert.equal(snapshot.outstanding.requests, 0n);
    assert.equal(snapshot.unknownRemoteSideEffects.length, 1, 'unknown delivery survives final accounting');
    assert.equal(store.snapshot(otherRoot).settled.requests, 0n, 'late completion never migrates to a newer root');
    assert.equal(store.listEvents(rootHandle).filter((event) => event.kind === 'settled').length, 1);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('abort observations above estimate constrain admission without double-counting', () => {
  const ws = workspace();
  const store = new BlackboxRunResources(join(ws, 'resources.sqlite'), { ownerId: 'owner-observed' });
  try {
    const rootHandle = root(store, { requests: 3n, bytes: 10n });
    const lease = store.issueOperation(rootHandle);
    store.reserve(lease, reserveInput({ estimate: usage({ requests: 1n, bytes: 5n }) }));
    store.cancel(lease, {
      observed: usage({ requests: 3n, bytes: 10n }), evidenceHash: evidenceHash('observed-over'), remoteOutcome: 'aborted',
    });
    let snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.requests, 0n);
    assert.equal(snapshot.outstanding.requests, 3n);
    assert.equal(snapshot.outstanding.bytes, 10n);
    const later = store.issueOperation(rootHandle);
    assert.throws(() => store.reserve(later, reserveInput({
      estimate: usage({ requests: 1n }), requestHash: requestHash('after-observed-over'),
    })), (error: unknown) => (error as { code?: string }).code === 'root_exhausted');
    const actual = usage({ requests: 3n, bytes: 10n });
    const input = settlement({ actual, evidenceHash: evidenceHash('observed-final'), remoteOutcome: 'unknown' });
    store.settle(lease, input);
    store.settle(lease, input);
    snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.requests, 3n);
    assert.equal(snapshot.outstanding.requests, 0n);
    assert.equal(snapshot.projected.requests, 3n);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('admission and cancellation race has one durable linearization order', async () => {
  const ws = workspace();
  const path = join(ws, 'resources.sqlite');
  const store = new BlackboxRunResources(path, { ownerId: 'owner-race-main' });
  try {
    const rootHandle = root(store);
    const lease = store.issueOperation(rootHandle);
    const input = reserveInput({ requestHash: requestHash('admission-cancel-race') });
    const reserveScript = `
      const store=new BlackboxRunResources(process.argv[1],{ownerId:'reserver-'+process.pid});
      try { const r=store.reserve(JSON.parse(process.argv[2]),${jsLiteral(input)}); console.log('ADMITTED'); }
      catch(error) { console.log('DENIED '+error.code); }
      store.close();`;
    const cancelScript = `
      const store=new BlackboxRunResources(process.argv[1],{ownerId:'canceller-'+process.pid});
      const r=store.cancelRoot(JSON.parse(process.argv[2]),{reason:'race',evidenceHash:${JSON.stringify(evidenceHash('race'))}});
      console.log(JSON.stringify(r.abortOperationIds)); store.close();`;
    const [reserved, cancelled] = await Promise.all([
      child(reserveScript, [path, JSON.stringify(lease)]),
      child(cancelScript, [path, JSON.stringify(rootHandle)]),
    ]);
    assert.equal(reserved.code, 0, reserved.output);
    assert.equal(cancelled.code, 0, cancelled.output);
    const abortIds = JSON.parse(cancelled.output.trim()) as string[];
    if (reserved.output.includes('ADMITTED')) {
      assert.deepEqual(abortIds, [lease.operationId], 'a committed admission is visible to the later cancellation');
      assert.equal(store.reserve(lease, input).dispatchAllowed, false);
    } else {
      assert.match(reserved.output, /DENIED/);
      assert.equal(abortIds.includes(lease.operationId), false);
    }
    const snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.status, 'cancelled');
    assert.ok(snapshot.projected.requests <= 1n);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('confirmed-dead owner recovery preserves evidence, spares live owners, and accepts late settlement once', async () => {
  const ws = workspace();
  const path = join(ws, 'resources.sqlite');
  const live = new BlackboxRunResources(path, { ownerId: 'live-owner' });
  let recovered: BlackboxRunResources | undefined;
  try {
    const liveRoot = root(live);
    const liveLease = live.issueOperation(liveRoot);
    live.reserve(liveLease, reserveInput({ requestHash: requestHash('live') }));

    const crashScript = `
      const store=new BlackboxRunResources(process.argv[1],{ownerId:'dead-owner'});
      const root=store.createRoot({runId:'run_crashed',limits:${jsLiteral(limits())},maxDepth:0});
      const lease=store.issueOperation(root);
      store.reserve(lease,${jsLiteral(reserveInput({ requestHash: requestHash('crash') }))});
      console.log(JSON.stringify({root,lease}));
      process.exit(0);`;
    const crashed = await child(crashScript, [path]);
    assert.equal(crashed.code, 0, crashed.output);
    const { root: deadRoot, lease: deadLease } = JSON.parse(crashed.output.trim()) as { root: RootHandle; lease: OperationLease };

    const recoveryStore = new BlackboxRunResources(path, { ownerId: 'recovery-owner' });
    recovered = recoveryStore;
    assert.equal(recovered.snapshot(deadRoot).operations[0]?.state, 'reserved', 'opening another connection is not a global orphan sweep');
    assert.equal(recovered.snapshot(liveRoot).operations[0]?.state, 'reserved');
    const proof = evidenceHash('independent-death-proof');
    const recovery = recovered.recoverConfirmedDeadOwner('dead-owner', proof);
    assert.deepEqual(recovery.interruptedOperationIds, [deadLease.operationId]);
    assert.deepEqual(recovered.recoverConfirmedDeadOwner('dead-owner', proof), recovery);
    assert.throws(() => recoveryStore.recoverConfirmedDeadOwner('dead-owner', evidenceHash('different-proof')), ResourceConflictError);

    const deadSnapshot = recovered.snapshot(deadRoot);
    assert.equal(deadSnapshot.operations[0]?.state, 'interrupted');
    assert.equal(deadSnapshot.operations[0]?.requestHash, requestHash('crash'));
    assert.equal(deadSnapshot.operations[0]?.estimate?.requests, 1n);
    assert.equal(deadSnapshot.unknownRemoteSideEffects.length, 1);
    assert.match(deadSnapshot.quarantineReason ?? '', /owner_recovery/);
    assert.ok(deadSnapshot.operations[0]?.evidenceHash === null || deadSnapshot.operations[0]?.evidenceHash === requestHash('crash'));
    assert.equal(recovered.snapshot(liveRoot).operations[0]?.state, 'reserved', 'live work is never stolen');

    const lateInput = settlement({ actual: usage({ requests: 1n, bytes: 33n }), evidenceHash: evidenceHash('dead-late') });
    const first = recovered.settle(deadLease, lateInput);
    assert.equal(recovered.settle(deadLease, lateInput).settlementId, first.settlementId);
    assert.equal(recovered.snapshot(deadRoot).settled.bytes, 33n);
    assert.equal(recovered.snapshot(liveRoot).settled.requests, 0n);
    live.settle(liveLease, settlement({ evidenceHash: evidenceHash('live-settlement') }));
    assert.equal(live.snapshot(liveRoot).settled.requests, 1n);
    assert.ok(recovered.listEvents(deadRoot).some((event) => event.kind === 'owner_recovery_interrupted' && event.evidenceHash === proof));
  } finally {
    live.close();
    recovered?.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('forward-only schema guard rejects newer and unrecognized databases without rewriting them', () => {
  const ws = workspace();
  const path = join(ws, 'resources.sqlite');
  const store = new BlackboxRunResources(path, { ownerId: 'owner-schema' });
  const rootHandle = root(store);
  store.close();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version=99');
  db.close();
  const before = directoryDigest(ws);
  assert.throws(() => new BlackboxRunResources(path, { ownerId: 'owner-future' }), /newer schema 99/);
  assert.deepEqual(directoryDigest(ws), before);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const activePath = join(ws, 'active.sqlite');
  const active = new BlackboxRunResources(activePath, { ownerId: 'owner-active' });
  const writer = new DatabaseSync(activePath);
  writer.exec('PRAGMA user_version=98');
  writer.close();
  const activeBefore = directoryDigest(ws);
  assert.throws(() => new BlackboxRunResources(activePath, { ownerId: 'owner-active-future' }), /newer schema 98/);
  assert.deepEqual(directoryDigest(ws), activeBefore, 'newer schema committed only in an active WAL is also untouched');
  active.close();

  const v0Path = join(ws, 'v0.sqlite');
  const v0 = new DatabaseSync(v0Path);
  v0.exec('CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES (\'preserve\')');
  v0.close();
  const v0Before = hash(readFileSync(v0Path).toString('base64'));
  assert.throws(() => new BlackboxRunResources(v0Path, { ownerId: 'owner-v0' }), /version-0/);
  assert.equal(hash(readFileSync(v0Path).toString('base64')), v0Before);
  assert.ok(rootHandle.rootId);
  rmSync(ws, { recursive: true, force: true });
});

test('dry-run is pure static preflight with explicit limits and no durable writes', () => {
  const ws = workspace();
  const path = join(ws, 'must-not-exist', 'resources.sqlite');
  try {
    const valid = staticDryRunPreflight({
      runId: 'run_dry', limits: limits({ requests: 2n }), maxDepth: 0,
      operations: [
        { role: 'worker', depth: 0, kind: 'http', estimate: usage({ requests: 1n, bytes: 5n }) },
        { role: 'verifier', depth: 0, kind: 'provider', estimate: usage({ requests: 1n, inputTokens: 2n }) },
      ],
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.estimatedUsage.requests, 2n);
    assert.equal(valid.remaining.requests, 0n);
    const exhausted = staticDryRunPreflight({
      runId: 'run_dry', limits: limits({ requests: 1n }), maxDepth: 0,
      operations: [{ role: 'worker', depth: 0, kind: 'http', estimate: usage({ requests: 2n }) }],
    });
    assert.equal(exhausted.ok, false);
    assert.ok(exhausted.violations.some((violation) => violation.code === 'root_exhausted'));
    const denied = staticDryRunPreflight({
      runId: 'run_dry', limits: limits(), maxDepth: 4, allowDelegation: false,
      operations: [{ role: 'worker', depth: 0, kind: 'delegation', estimate: usage({ requests: 1n }) }],
    });
    assert.ok(denied.violations.some((violation) => violation.code === 'delegation_denied'));
    const unknown = staticDryRunPreflight({
      runId: 'run_dry', limits: limits(), maxDepth: 0,
      operations: [{ role: 'thinker', depth: 0, kind: 'provider', estimate: usage({ costConfidence: 'unknown' }) }],
    });
    assert.equal(unknown.withinCeilings, false);
    assert.ok(unknown.violations.some((violation) => violation.code === 'unknown_cost'));
    assert.equal(existsSync(dirname(path)), false, 'dry-run does not even create the ledger directory');
    assert.equal(existsSync(path), false);
    assert.deepEqual(zeroUsage(), usage());
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('invalid usage, forged leases, unknown cost, and conflicting idempotency fail closed', () => {
  const ws = workspace();
  const store = new BlackboxRunResources(join(ws, 'resources.sqlite'), { ownerId: 'owner-validation' });
  try {
    const rootHandle = root(store);
    const lease = store.issueOperation(rootHandle);
    assert.throws(() => store.reserve(lease, reserveInput({ estimate: usage({ requests: -1n }) })), (error: unknown) => (error as { code?: string }).code === 'invalid_usage');
    assert.throws(() => store.reserve(lease, reserveInput({ estimate: usage({ costConfidence: 'unknown' }) })), (error: unknown) => (error as { code?: string }).code === 'unknown_cost');
    assert.throws(() => store.reserve({ ...lease, secret: 'ops_forged' }, reserveInput()), /bearer lease/);
    store.reserve(lease, reserveInput());
    assert.throws(() => store.reserve(lease, reserveInput({ requestHash: requestHash('different') })), ResourceConflictError);
    const unknownActual = store.settle(lease, settlement({
      actual: usage({ requests: 1n, bytes: 10n, costConfidence: 'unknown' }),
    }));
    assert.equal(unknownActual.withinCeilings, false, 'unknown actual cost is retained as an explicit lower bound');
    const snapshot = store.snapshot(rootHandle);
    assert.equal(snapshot.settled.requests, 1n);
    assert.equal(snapshot.settled.costConfidence, 'unknown');
    assert.equal(snapshot.outstanding.requests, 0n);
    assert.match(snapshot.quarantineReason ?? '', /actual_cost_unknown/);
  } finally {
    store.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

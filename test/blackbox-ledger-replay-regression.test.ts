import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BlackboxRunResources,
  ResourceConflictError,
  staticDryRunPreflight,
  zeroUsage,
  type OperationLease,
  type ResourceUsage,
  type RootHandle,
  type SettlementInput,
  type SettlementReceipt,
} from '../src/security/blackbox/resources.js';

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

function ledgerParse<T>(value: string): T {
  return JSON.parse(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (Object.keys(record).length === 1 && typeof record.$bigint === 'string') return BigInt(record.$bigint);
    }
    return item;
  }) as T;
}

function ledgerStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? { $bigint: item.toString() } : item);
}

function ledgerCanonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return `{"$bigint":${JSON.stringify(value.toString())}}`;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'undefined') return 'null';
  if (Array.isArray(value)) return `[${value.map(ledgerCanonical).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) =>
      `${JSON.stringify(key)}:${ledgerCanonical(record[key])}`).join(',')}}`;
  }
  throw new Error('unsupported canonical value');
}

function settlementHash(input: SettlementInput): string {
  return digest(ledgerCanonical({
    actual: input.actual,
    evidenceHash: input.evidenceHash,
    remoteOutcome: input.remoteOutcome,
  }));
}

function storedQuarantine(path: string, rootId: string): string | null {
  const db = new DatabaseSync(path);
  const row = db.prepare('SELECT quarantine_reason FROM roots WHERE root_id=?').get(rootId) as unknown as {
    quarantine_reason: string | null;
  };
  db.close();
  return row.quarantine_reason;
}

function usage(overrides: Partial<ResourceUsage> = {}): ResourceUsage {
  return { ...zeroUsage(), requests: 1n, bytes: 7n, ...overrides };
}

interface Fixture {
  base: string;
  path: string;
  store: BlackboxRunResources;
  root: RootHandle;
}

function fixture(t: TestContext, strict = false): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-ledger-replay-')));
  const path = join(base, 'resources.sqlite');
  const f: Fixture = {
    base,
    path,
    store: new BlackboxRunResources(path, { ownerId: 'owner-replay', strictFinalUsageConfidence: strict }),
    root: null as unknown as RootHandle,
  };
  f.root = f.store.createRoot({
    runId: 'run_ledger_replay', maxDepth: 0, allowDelegation: false,
    limits: { inputTokens: 1000n, outputTokens: 1000n, costMicros: 1_000_000n, requests: 100n, bytes: 100_000n },
  });
  t.after(() => {
    try { f.store.close(); } catch { /* preserve the test result */ }
    rmSync(base, { recursive: true, force: true });
  });
  return f;
}

function reserve(f: Fixture): OperationLease {
  const lease = f.store.issueOperation(f.root);
  f.store.reserve(lease, {
    role: 'worker', depth: 0, kind: 'http',
    estimate: usage({ bytes: 10n }), requestHash: digest('r'),
  });
  return lease;
}

function input(actual: ResourceUsage, remoteOutcome: SettlementInput['remoteOutcome'] = 'completed'): SettlementInput {
  return { actual, evidenceHash: digest('e'), remoteOutcome };
}

test('none requires explicit zero known usage and rejects contradictory abort evidence', (t) => {
  const f = fixture(t, true);
  const nonzero = reserve(f);
  assert.throws(
    () => f.store.settle(nonzero, input(usage({ byteConfidence: 'known' }), 'none')),
    ResourceConflictError,
  );
  assert.equal(f.store.snapshot(f.root).settled.requests, 0n);

  const zero = reserve(f);
  const receipt = f.store.settle(zero, input({ ...zeroUsage(), byteConfidence: 'known' }, 'none'));
  assert.equal(receipt.actual.requests, 0n);
  assert.equal(receipt.actual.byteConfidence, 'known');
  assert.equal(receipt.remoteOutcome, 'none');

  const aborted = reserve(f);
  f.store.cancel(aborted, {
    observed: usage({ bytes: 5n, byteConfidence: 'known' }),
    evidenceHash: digest('a'), remoteOutcome: 'aborted',
  });
  assert.throws(
    () => f.store.settle(aborted, input({ ...zeroUsage(), byteConfidence: 'known' }, 'none')),
    ResourceConflictError,
  );
});

test('strict omitted final confidence is latched unknown and remains idempotent after restart', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const settlement = input(usage({ bytes: 7n }));
  const first = f.store.settle(lease, settlement);
  assert.equal(first.actual.byteConfidence, 'unknown');
  assert.equal(first.withinCeilings, false);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'actual_bytes_unknown');
  assert.equal(f.store.settle(lease, settlement).settlementId, first.settlementId);

  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });
  const replayed = f.store.settle(lease, settlement);
  assert.equal(replayed.settlementId, first.settlementId);
  assert.equal(replayed.actual.byteConfidence, 'unknown');
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'actual_bytes_unknown');
});

test('legacy cancellation replay reasserts quarantine instead of returning to an active root', (t) => {
  const f = fixture(t);
  const lease = reserve(f);
  const cancellation = {
    observed: usage({ bytes: 5n, costConfidence: 'unknown', byteConfidence: 'unknown' }),
    evidenceHash: digest('c'), remoteOutcome: 'aborted' as const,
  };
  const first = f.store.cancel(lease, cancellation);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'actual_bytes_unknown');

  // Simulate an older ledger that recorded the cancellation but not quarantine.
  const db = new DatabaseSync(f.path);
  db.prepare('UPDATE roots SET quarantine_reason=NULL WHERE root_id=?').run(f.root.rootId);
  db.close();
  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });
  const replayed = f.store.cancel(lease, cancellation);
  assert.equal(replayed.cancellationId, first.cancellationId);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'actual_bytes_unknown');
});

test('legacy replay authenticates original known requests against unknown abort evidence after restart', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const cancellation = {
    observed: usage({ bytes: 5n, costConfidence: 'unknown', byteConfidence: 'unknown' }),
    evidenceHash: digest('legacy-unknown-observed'), remoteOutcome: 'aborted' as const,
  };
  const firstCancellation = f.store.cancel(lease, cancellation);
  const settlement = input(usage({ bytes: 7n, costConfidence: 'known', byteConfidence: 'known' }), 'completed');
  const firstSettlement = f.store.settle(lease, settlement);
  assert.equal(firstSettlement.actual.costConfidence, 'unknown');
  assert.equal(firstSettlement.actual.byteConfidence, 'unknown');

  // Simulate legacy receipts without requestHash. The durable hash still
  // authenticates the original known request, not the latched unknown actual.
  const db = new DatabaseSync(f.path);
  const row = db.prepare('SELECT settlement_json,cancellation_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as {
    settlement_json: string;
    cancellation_json: string;
  };
  const legacySettlement = JSON.parse(row.settlement_json) as Record<string, unknown>;
  const legacyCancellation = JSON.parse(row.cancellation_json) as Record<string, unknown>;
  delete legacySettlement.requestHash;
  delete legacyCancellation.requestHash;
  db.prepare('UPDATE operations SET settlement_json=?,cancellation_json=? WHERE operation_id=?').run(
    JSON.stringify(legacySettlement), JSON.stringify(legacyCancellation), lease.operationId,
  );
  db.close();

  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });
  const replayedSettlement = f.store.settle(lease, settlement);
  assert.equal(replayedSettlement.settlementId, firstSettlement.settlementId);
  assert.equal(replayedSettlement.actual.costConfidence, 'unknown');
  assert.equal(replayedSettlement.actual.byteConfidence, 'unknown');
  const replayedCancellation = f.store.cancel(lease, cancellation);
  assert.equal(replayedCancellation.cancellationId, firstCancellation.cancellationId);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'actual_bytes_unknown');
});

test('unknown-byte estimates cannot prove admission or static preflight', (t) => {
  const f = fixture(t);
  const lease = f.store.issueOperation(f.root);
  assert.throws(() => f.store.reserve(lease, {
    role: 'worker', depth: 0, kind: 'http',
    estimate: usage({ byteConfidence: 'unknown' }), requestHash: digest('unknown-estimate'),
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'unknown_bytes');
    return true;
  });
  assert.equal(f.store.snapshot(f.root).operations[0]?.state, 'issued');

  const report = staticDryRunPreflight({
    runId: 'run_unknown_estimate', maxDepth: 0, allowDelegation: false,
    limits: { inputTokens: 100n, outputTokens: 100n, costMicros: 100n, requests: 10n, bytes: 100n },
    operations: [{ role: 'worker', depth: 0, kind: 'http', estimate: usage({ byteConfidence: 'unknown' }) }],
  });
  assert.equal(report.ok, false);
  assert.equal(report.withinCeilings, false);
  assert.ok(report.violations.some((violation) => violation.code === 'unknown_bytes'));
});

test('legacy zero/none remains compatible without weakening strict production', (t) => {
  const legacy = fixture(t);
  const lease = reserve(legacy);
  const receipt = legacy.store.settle(lease, input(zeroUsage(), 'none'));
  assert.equal(receipt.actual.byteConfidence, undefined);
  assert.equal(legacy.store.snapshot(legacy.root).quarantineReason, null);

  const cancelled = legacy.store.issueOperation(legacy.root);
  const cancellation = legacy.store.cancel(cancelled, {
    observed: zeroUsage(), evidenceHash: digest('legacy-none'), remoteOutcome: 'none',
  });
  assert.equal(cancellation.terminal, true);
  assert.equal(legacy.store.snapshot(legacy.root).quarantineReason, null);

  const strict = fixture(t, true);
  assert.throws(() => strict.store.settle(reserve(strict), input(zeroUsage(), 'none')), ResourceConflictError);
});

test('nonterminal cancellation replays after authenticated late settlement and restart', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const cancellation = {
    observed: usage({ bytes: 5n, byteConfidence: 'known' }),
    evidenceHash: digest('late-abort'), remoteOutcome: 'aborted' as const,
  };
  const first = f.store.cancel(lease, cancellation);
  f.store.settle(lease, input(usage({ bytes: 7n, byteConfidence: 'known' }), 'completed'));

  // Legacy settlement receipts did not carry requestHash. Recompute the
  // original hash from their authenticated fields instead of requiring the
  // newer optional field.
  const legacyDb = new DatabaseSync(f.path);
  const legacyRow = legacyDb.prepare('SELECT settlement_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as { settlement_json: string };
  const legacyReceipt = JSON.parse(legacyRow.settlement_json) as Record<string, unknown>;
  delete legacyReceipt.requestHash;
  legacyDb.prepare('UPDATE operations SET settlement_json=? WHERE operation_id=?').run(JSON.stringify(legacyReceipt), lease.operationId);
  legacyDb.close();

  const replayed = f.store.cancel(lease, cancellation);
  assert.equal(replayed.cancellationId, first.cancellationId);
  assert.equal(replayed.terminal, false);
  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });
  const afterRestart = f.store.cancel(lease, cancellation);
  assert.equal(afterRestart.cancellationId, first.cancellationId);
});

test('late cancellation replay rejects an unauthenticated settlement chain', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const cancellation = {
    observed: usage({ bytes: 5n, byteConfidence: 'known' }),
    evidenceHash: digest('late-abort-tamper'), remoteOutcome: 'aborted' as const,
  };
  f.store.cancel(lease, cancellation);
  f.store.settle(lease, input(usage({ bytes: 7n, byteConfidence: 'known' }), 'completed'));
  const db = new DatabaseSync(f.path);
  const row = db.prepare('SELECT settlement_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as { settlement_json: string };
  const receipt = JSON.parse(row.settlement_json) as Record<string, unknown>;
  delete receipt.requestHash;
  receipt.evidenceHash = digest('tampered-settlement-evidence');
  db.prepare('UPDATE operations SET settlement_json=? WHERE operation_id=?').run(JSON.stringify(receipt), lease.operationId);
  db.close();
  assert.throws(() => f.store.cancel(lease, cancellation), ResourceConflictError);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting');
});

test('failed settlement and cancellation writes roll back operation state but latch quarantine', (t) => {
  for (const kind of ['settled', 'cancelled'] as const) {
    const f = fixture(t);
    const lease = reserve(f);
    const db = new DatabaseSync(f.path);
    db.exec(`CREATE TRIGGER forced_${kind}_failure BEFORE INSERT ON events
      WHEN NEW.kind='${kind}' BEGIN SELECT RAISE(ABORT,'forced ${kind} failure'); END;`);
    db.close();
    if (kind === 'settled') {
      assert.throws(() => f.store.settle(lease, input(usage({ byteConfidence: 'known' }))), /forced settled failure/);
    } else {
      assert.throws(() => f.store.cancel(lease, {
        observed: { ...zeroUsage(), byteConfidence: 'known' },
        evidenceHash: digest('forced-cancel'), remoteOutcome: 'none',
      }), /forced cancelled failure/);
    }
    const snapshot = f.store.snapshot(f.root);
    assert.equal(snapshot.operations[0]?.state, 'reserved', kind);
    assert.equal(snapshot.operations[0]?.actual, null, kind);
    assert.equal(snapshot.quarantineReason, 'invalid_accounting', kind);
    const check = new DatabaseSync(f.path);
    const row = check.prepare('SELECT settlement_json,cancellation_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as {
      settlement_json: string | null;
      cancellation_json: string | null;
    };
    check.close();
    assert.equal(row.settlement_json, null, kind);
    assert.equal(row.cancellation_json, null, kind);
  }
});

test('a one-time commit fault reopens the uncertain connection and preserves only durable quarantine after restart', (t) => {
  const f = fixture(t);
  const lease = reserve(f);
  const originalDb = (f.store as unknown as { db: DatabaseSync }).db;
  const originalExec = originalDb.exec.bind(originalDb);
  let failCommit = true;
  originalDb.exec = (sql: string): void => {
    if (sql === 'COMMIT' && failCommit) {
      failCommit = false;
      throw new Error('forced commit failure');
    }
    originalExec(sql);
  };
  assert.throws(() => f.store.settle(lease, input(usage({ byteConfidence: 'known' }))), /forced commit failure/);
  const recoveredDb = (f.store as unknown as { db: DatabaseSync }).db;
  assert.notEqual(recoveredDb, originalDb, 'commit uncertainty must not reuse the old connection');
  assert.throws(() => originalDb.exec('SELECT 1'), /closed|not open/i);
  const snapshot = f.store.snapshot(f.root);
  assert.equal(snapshot.operations[0]?.state, 'reserved');
  assert.equal(snapshot.operations[0]?.actual, null);
  assert.equal(snapshot.quarantineReason, 'invalid_accounting');

  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });
  const restarted = f.store.snapshot(f.root);
  assert.equal(restarted.operations[0]?.state, 'reserved');
  assert.equal(restarted.operations[0]?.actual, null);
  assert.equal(restarted.operations[0]?.remoteOutcome, null);
  assert.equal(restarted.quarantineReason, 'invalid_accounting');
  const check = new DatabaseSync(f.path);
  const row = check.prepare('SELECT state,actual_json,settlement_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as {
    state: string;
    actual_json: string | null;
    settlement_json: string | null;
  };
  check.close();
  assert.equal(row.state, 'reserved');
  assert.equal(row.actual_json, null);
  assert.equal(row.settlement_json, null);
});

test('an outer rollback fault closes the old connection and preserves only durable quarantine after restart', (t) => {
  const f = fixture(t);
  const lease = reserve(f);
  const setup = new DatabaseSync(f.path);
  setup.exec(`CREATE TRIGGER forced_settlement_failure BEFORE INSERT ON events
    WHEN NEW.kind='settled' BEGIN SELECT RAISE(ABORT,'forced settlement failure'); END;`);
  setup.close();
  const originalDb = (f.store as unknown as { db: DatabaseSync }).db;
  const originalExec = originalDb.exec.bind(originalDb);
  let failRollback = true;
  originalDb.exec = (sql: string): void => {
    if (sql === 'ROLLBACK' && failRollback) {
      failRollback = false;
      throw new Error('forced rollback failure');
    }
    originalExec(sql);
  };
  assert.throws(
    () => f.store.settle(lease, input(usage({ byteConfidence: 'known' }))),
    (error: unknown) => error instanceof AggregateError,
  );

  const recoveredDb = (f.store as unknown as { db: DatabaseSync }).db;
  assert.notEqual(recoveredDb, originalDb, 'quarantine must not use the uncertain old connection');
  assert.throws(() => originalDb.exec('SELECT 1'), /closed|not open/i);
  const snapshot = f.store.snapshot(f.root);
  assert.equal(snapshot.operations[0]?.state, 'reserved');
  assert.equal(snapshot.operations[0]?.actual, null);
  assert.equal(snapshot.operations[0]?.remoteOutcome, null);
  assert.equal(snapshot.quarantineReason, 'invalid_accounting');
  assert.equal(f.store.listEvents(f.root).some((event) => event.kind === 'settled'), false);

  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });
  const restarted = f.store.snapshot(f.root);
  assert.equal(restarted.operations[0]?.state, 'reserved');
  assert.equal(restarted.operations[0]?.actual, null);
  assert.equal(restarted.quarantineReason, 'invalid_accounting');
  const check = new DatabaseSync(f.path);
  const row = check.prepare('SELECT state,actual_json,settlement_json,cancellation_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as {
    state: string;
    actual_json: string | null;
    settlement_json: string | null;
    cancellation_json: string | null;
  };
  const root = check.prepare('SELECT quarantine_reason FROM roots WHERE root_id=?').get(f.root.rootId) as unknown as { quarantine_reason: string };
  check.close();
  assert.equal(row.state, 'reserved');
  assert.equal(row.actual_json, null);
  assert.equal(row.settlement_json, null);
  assert.equal(row.cancellation_json, null);
  assert.equal(root.quarantine_reason, 'invalid_accounting');
});

test('cancellation replay rejects receipt/accounting divergence and quarantines the root', (t) => {
  const f = fixture(t);
  const lease = reserve(f);
  const cancellation = {
    observed: { ...zeroUsage(), byteConfidence: 'known' as const },
    evidenceHash: digest('cancel-replay'), remoteOutcome: 'none' as const,
  };
  f.store.cancel(lease, cancellation);
  const db = new DatabaseSync(f.path);
  db.prepare('UPDATE operations SET actual_json=NULL WHERE operation_id=?').run(lease.operationId);
  db.close();
  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });
  assert.throws(() => f.store.cancel(lease, cancellation), ResourceConflictError);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting');
});

test('half-missing settlement receipts force invalid-accounting quarantine', (t) => {
  for (const column of ['settlement_json', 'settlement_hash'] as const) {
    const f = fixture(t);
    const lease = reserve(f);
    const settlement = input(usage({ byteConfidence: 'known' }));
    f.store.settle(lease, settlement);
    const db = new DatabaseSync(f.path);
    db.prepare(`UPDATE operations SET ${column}=NULL WHERE operation_id=?`).run(lease.operationId);
    db.close();
    f.store.close();
    f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });

    assert.throws(() => f.store.settle(lease, settlement), ResourceConflictError, column);
    assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting', column);
  }
});

test('half-missing cancellation receipts force invalid-accounting quarantine', (t) => {
  for (const column of ['cancellation_json', 'cancellation_hash'] as const) {
    const f = fixture(t);
    const lease = reserve(f);
    const cancellation = {
      observed: { ...zeroUsage(), byteConfidence: 'known' as const },
      evidenceHash: digest(`half-${column}`), remoteOutcome: 'none' as const,
    };
    f.store.cancel(lease, cancellation);
    const db = new DatabaseSync(f.path);
    db.prepare(`UPDATE operations SET ${column}=NULL WHERE operation_id=?`).run(lease.operationId);
    db.close();
    f.store.close();
    f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });

    assert.throws(() => f.store.cancel(lease, cancellation), ResourceConflictError, column);
    assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting', column);
  }
});

test('late telemetry latch preserves original replay and stable receipt fields after restart', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const settlement = input(usage({ bytes: 7n, byteConfidence: 'known' }));
  const original = f.store.settle(lease, settlement);
  const invalidation = { ...settlement, reason: 'late recorder' };
  const latched = f.store.invalidateProviderTelemetry(lease, invalidation);
  assert.equal(latched.settlementId, original.settlementId);
  assert.equal(latched.requestHash, original.requestHash);
  assert.equal(latched.actual.bytes, 0n);
  assert.equal(latched.actual.byteConfidence, 'unknown');
  assert.equal(latched.withinCeilings, false);
  assert.equal(latched.ceilingExceeded, original.ceilingExceeded);
  assert.deepEqual(f.store.invalidateProviderTelemetry(lease, invalidation), latched);

  const db = new DatabaseSync(f.path);
  const row = db.prepare('SELECT actual_json,settlement_json,settlement_hash FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as {
    actual_json: string;
    settlement_json: string;
    settlement_hash: string;
  };
  const storedActual = ledgerParse<ResourceUsage>(row.actual_json);
  const storedReceipt = ledgerParse<SettlementReceipt>(row.settlement_json);
  db.close();
  assert.equal(storedActual.bytes, 0n);
  assert.equal(storedActual.byteConfidence, 'unknown');
  assert.equal(storedReceipt.actual.bytes, 0n);
  assert.equal(storedReceipt.actual.byteConfidence, 'unknown');
  assert.equal(storedReceipt.requestHash, original.requestHash);
  assert.equal(row.settlement_hash, original.requestHash);
  assert.equal(storedReceipt.invalidation?.originalReceipt.actual.bytes, 7n);

  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });
  const replayed = f.store.settle(lease, settlement);
  assert.deepEqual(replayed, latched);
  assert.deepEqual(f.store.invalidateProviderTelemetry(lease, invalidation), latched);
  assert.throws(() => f.store.settle(lease, { ...settlement, actual: latched.actual }), ResourceConflictError);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'actual_bytes_unknown');
  assert.equal(f.store.snapshot(f.root).settled.bytes, 0n);
  assert.equal(f.store.snapshot(f.root).settled.byteConfidence, 'unknown');
  assert.equal(f.store.listEvents(f.root).filter((event) => event.kind === 'provider_telemetry_invalidated').length, 1);
});

test('late telemetry latch rejects marker and observed-evidence tampering', (t) => {
  for (const mode of ['marker-reason', 'marker-hash', 'marker-missing', 'observed'] as const) {
    const f = fixture(t, true);
    const lease = reserve(f);
    const cancellation = {
      observed: usage({ bytes: 5n, byteConfidence: 'known' }),
      evidenceHash: digest(`latch-${mode}`), remoteOutcome: 'aborted' as const,
    };
    f.store.cancel(lease, cancellation);
    const settlement = input(usage({ bytes: 7n, byteConfidence: 'known' }));
    f.store.settle(lease, settlement);
    f.store.invalidateProviderTelemetry(lease, { ...settlement, reason: 'late recorder' });

    const db = new DatabaseSync(f.path);
    if (mode === 'observed') {
      const row = db.prepare('SELECT observed_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as { observed_json: string };
      const observed = ledgerParse<ResourceUsage>(row.observed_json);
      observed.bytes = 6n;
      db.prepare('UPDATE operations SET observed_json=? WHERE operation_id=?').run(ledgerStringify(observed), lease.operationId);
    } else {
      const row = db.prepare(`SELECT sequence,data_json,evidence_hash FROM events
        WHERE operation_id=? AND kind='provider_telemetry_invalidated'`).get(lease.operationId) as unknown as {
        sequence: number;
        data_json: string;
        evidence_hash: string;
      };
      if (mode === 'marker-missing') {
        db.exec('DROP TRIGGER events_are_append_only_delete');
        db.prepare('DELETE FROM events WHERE sequence=?').run(row.sequence);
      } else {
        const marker = ledgerParse<Record<string, unknown>>(row.data_json);
        if (mode === 'marker-reason') marker.reason = 'forged reason';
        if (mode === 'marker-hash') marker.settlementHash = digest('forged-settlement');
        // Keep the old event hash in marker-reason to exercise payload binding;
        // marker-hash changes both payload and hash to exercise row binding.
        const evidenceHash = mode === 'marker-hash' ? digest('forged-marker-hash') : row.evidence_hash;
        db.exec('DROP TRIGGER events_are_append_only_update');
        db.prepare('UPDATE events SET data_json=?,evidence_hash=? WHERE sequence=?').run(
          ledgerStringify(marker), evidenceHash, row.sequence,
        );
      }
    }
    db.close();
    f.store.close();
    f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });

    assert.throws(() => f.store.settle(lease, settlement), ResourceConflictError, mode);
    assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting', mode);
  }
});

test('snapshot-only latch tampering is durable invalid accounting without a replay call', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const settlement = input(usage({ byteConfidence: 'known' }));
  f.store.settle(lease, settlement);
  f.store.invalidateProviderTelemetry(lease, { ...settlement, reason: 'late recorder' });
  const db = new DatabaseSync(f.path);
  const row = db.prepare(`SELECT sequence,data_json FROM events
    WHERE operation_id=? AND kind='provider_telemetry_invalidated'`).get(lease.operationId) as unknown as {
    sequence: number;
    data_json: string;
  };
  const marker = ledgerParse<Record<string, unknown>>(row.data_json);
  marker.reason = 'snapshot-forged';
  db.exec('DROP TRIGGER events_are_append_only_update');
  db.prepare('UPDATE events SET data_json=? WHERE sequence=?').run(ledgerStringify(marker), row.sequence);
  db.close();
  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });

  const snapshot = f.store.snapshot(f.root);
  assert.equal(snapshot.quarantineReason, 'invalid_accounting');
  assert.equal(snapshot.withinCeilings, false);
  const check = new DatabaseSync(f.path);
  const root = check.prepare('SELECT quarantine_reason FROM roots WHERE root_id=?').get(f.root.rootId) as unknown as { quarantine_reason: string };
  check.close();
  assert.equal(root.quarantine_reason, 'invalid_accounting');
});

test('conflicting repeat invalidation fails closed without replacing the first latch', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const settlement = input(usage({ byteConfidence: 'known' }));
  f.store.settle(lease, settlement);
  const first = f.store.invalidateProviderTelemetry(lease, { ...settlement, reason: 'first reason' });
  assert.throws(
    () => f.store.invalidateProviderTelemetry(lease, { ...settlement, reason: 'conflicting reason' }),
    ResourceConflictError,
  );
  assert.deepEqual(f.store.invalidateProviderTelemetry(lease, { ...settlement, reason: 'first reason' }), first);
  assert.equal(f.store.listEvents(f.root).filter((event) => event.kind === 'provider_telemetry_invalidated').length, 1);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting');
});

test('late invalidation of an already-conservative settlement remains authenticated and idempotent', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  f.store.cancel(lease, {
    observed: usage({ bytes: 5n, byteConfidence: 'unknown', costConfidence: 'unknown' }),
    evidenceHash: digest('already-conservative'), remoteOutcome: 'aborted',
  });
  const settlement = input(usage({ bytes: 7n, byteConfidence: 'known', costConfidence: 'known' }));
  const original = f.store.settle(lease, settlement);
  assert.equal(original.actual.byteConfidence, 'unknown');
  const invalidation = { ...settlement, reason: 'late recorder on conservative actual' };
  const latched = f.store.invalidateProviderTelemetry(lease, invalidation);
  assert.equal(latched.actual.bytes, 0n);
  assert.equal(latched.actual.byteConfidence, 'unknown');
  assert.equal(latched.actual.costConfidence, 'unknown');
  assert.deepEqual(f.store.invalidateProviderTelemetry(lease, invalidation), latched);
  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay', strictFinalUsageConfidence: true });
  assert.deepEqual(f.store.settle(lease, settlement), latched);
});

test('hash-consistent semantic corruption is invalid accounting before any snapshot', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  f.store.cancel(lease, {
    observed: usage({ bytes: 5n, costConfidence: 'unknown', byteConfidence: 'unknown' }),
    evidenceHash: digest('semantic-corruption'), remoteOutcome: 'aborted',
  });
  const originalInput = input(usage({ bytes: 7n, costConfidence: 'known', byteConfidence: 'known' }));
  f.store.settle(lease, originalInput);
  const tamperedActual = usage({ bytes: 1n, costConfidence: 'unknown', byteConfidence: 'unknown' });
  const tamperedInput = { ...originalInput, actual: tamperedActual };
  const tamperedHash = settlementHash(tamperedInput);

  const db = new DatabaseSync(f.path);
  const row = db.prepare('SELECT settlement_json FROM operations WHERE operation_id=?').get(lease.operationId) as unknown as {
    settlement_json: string;
  };
  const receipt = ledgerParse<SettlementReceipt>(row.settlement_json);
  receipt.actual = tamperedActual;
  receipt.requestHash = tamperedHash;
  db.prepare(`UPDATE operations SET actual_json=?,settlement_json=?,settlement_hash=? WHERE operation_id=?`).run(
    ledgerStringify(tamperedActual), ledgerStringify(receipt), tamperedHash, lease.operationId,
  );
  db.close();

  assert.throws(() => f.store.settle(lease, tamperedInput), ResourceConflictError);
  assert.equal(storedQuarantine(f.path, f.root.rootId), 'invalid_accounting');
});

function crossRootMarkerFixture(t: TestContext): {
  f: Fixture;
  lease: OperationLease;
  otherRoot: RootHandle;
  settlement: SettlementInput;
} {
  const f = fixture(t, true);
  const lease = reserve(f);
  const settlement = input(usage({ byteConfidence: 'known' }));
  f.store.settle(lease, settlement);
  const otherRoot = f.store.createRoot({
    runId: 'run_marker_other', maxDepth: 0, allowDelegation: false,
    limits: { inputTokens: 1000n, outputTokens: 1000n, costMicros: 1_000_000n, requests: 100n, bytes: 100_000n },
  });
  const db = new DatabaseSync(f.path);
  db.exec('PRAGMA foreign_keys=OFF;');
  db.prepare(`INSERT INTO events(operation_id,root_id,owner_id,kind,at,evidence_hash,data_json)
    VALUES (?,?,?,?,?,?,?)`).run(
    lease.operationId, otherRoot.rootId, 'owner-replay', 'provider_telemetry_invalidated', 1, digest('cross-root'), '{}',
  );
  db.close();
  return { f, lease, otherRoot, settlement };
}

test('cross-root marker fails direct replay and latches the referenced root', (t) => {
  const { f, lease, otherRoot, settlement } = crossRootMarkerFixture(t);
  assert.equal(storedQuarantine(f.path, f.root.rootId), null);
  assert.equal(storedQuarantine(f.path, otherRoot.rootId), null);
  assert.throws(() => f.store.settle(lease, settlement), ResourceConflictError);
  assert.equal(storedQuarantine(f.path, f.root.rootId), 'invalid_accounting');
});

test('cross-root marker fails storing-root snapshot without a prior replay', (t) => {
  const { f, otherRoot } = crossRootMarkerFixture(t);
  assert.equal(storedQuarantine(f.path, f.root.rootId), null);
  assert.equal(storedQuarantine(f.path, otherRoot.rootId), null);
  const snapshot = f.store.snapshot(otherRoot);
  assert.equal(snapshot.quarantineReason, 'invalid_accounting');
  assert.equal(storedQuarantine(f.path, otherRoot.rootId), 'invalid_accounting');
});

test('cross-root marker fails referenced-root snapshot without a prior replay', (t) => {
  const { f, otherRoot } = crossRootMarkerFixture(t);
  assert.equal(storedQuarantine(f.path, f.root.rootId), null);
  assert.equal(storedQuarantine(f.path, otherRoot.rootId), null);
  const snapshot = f.store.snapshot(f.root);
  assert.equal(snapshot.quarantineReason, 'invalid_accounting');
  assert.equal(storedQuarantine(f.path, f.root.rootId), 'invalid_accounting');
});

test('dangling marker fails snapshot validation without a prior replay', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  f.store.settle(lease, input(usage({ byteConfidence: 'known' })));
  const db = new DatabaseSync(f.path);
  db.exec('PRAGMA foreign_keys=OFF;');
  db.prepare(`INSERT INTO events(operation_id,root_id,owner_id,kind,at,evidence_hash,data_json)
    VALUES (?,?,?,?,?,?,?)`).run(
    'op_missing', f.root.rootId, 'owner-replay', 'provider_telemetry_invalidated', 1, digest('dangling'), '{}',
  );
  db.close();
  assert.equal(storedQuarantine(f.path, f.root.rootId), null);
  const snapshot = f.store.snapshot(f.root);
  assert.equal(snapshot.quarantineReason, 'invalid_accounting');
  assert.equal(storedQuarantine(f.path, f.root.rootId), 'invalid_accounting');
});

test('reservation validates latch markers before admitting new work', (t) => {
  const f = fixture(t, true);
  const lease = reserve(f);
  const settlement = input(usage({ byteConfidence: 'known' }));
  f.store.settle(lease, settlement);
  f.store.invalidateProviderTelemetry(lease, { ...settlement, reason: 'original reason' });
  const db = new DatabaseSync(f.path);
  const row = db.prepare(`SELECT sequence,data_json FROM events
    WHERE operation_id=? AND kind='provider_telemetry_invalidated'`).get(lease.operationId) as unknown as {
    sequence: number;
    data_json: string;
  };
  const marker = ledgerParse<Record<string, unknown>>(row.data_json);
  marker.reason = 'forged before reservation';
  db.exec('DROP TRIGGER events_are_append_only_update');
  db.prepare('UPDATE events SET data_json=? WHERE sequence=?').run(ledgerStringify(marker), row.sequence);
  db.prepare('UPDATE roots SET quarantine_reason=NULL WHERE root_id=?').run(f.root.rootId);
  db.close();

  const next = f.store.issueOperation(f.root);
  assert.throws(() => f.store.reserve(next, {
    role: 'worker', depth: 0, kind: 'http',
    estimate: usage({ bytes: 1n, byteConfidence: 'known' }), requestHash: digest('after-marker-tamper'),
  }), ResourceConflictError);
  assert.equal(storedQuarantine(f.path, f.root.rootId), 'invalid_accounting');
});

test('settlement replay rejects receipt/accounting divergence and quarantines the root', (t) => {
  const f = fixture(t);
  const lease = reserve(f);
  const settlement = input(usage({ byteConfidence: 'known' }));
  f.store.settle(lease, settlement);

  const db = new DatabaseSync(f.path);
  db.prepare('UPDATE operations SET actual_json=NULL WHERE operation_id=?').run(lease.operationId);
  db.close();
  f.store.close();
  f.store = new BlackboxRunResources(f.path, { ownerId: 'owner-replay' });
  assert.throws(() => f.store.settle(lease, settlement), ResourceConflictError);
  assert.equal(f.store.snapshot(f.root).quarantineReason, 'invalid_accounting');
});

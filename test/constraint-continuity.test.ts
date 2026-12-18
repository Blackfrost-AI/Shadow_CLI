import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConstraintStore } from '../src/state/constraintStore.js';
import { projectDurableContinuity } from '../src/agent/continuity.js';
import { JobStore } from '../src/state/jobStore.js';

const HASH = 'a'.repeat(64);

function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'shadow-constraints-'));
  return { workspaceRoot, cleanup: () => rmSync(workspaceRoot, { recursive: true, force: true }) };
}

test('operator constraints supersede, expire and close durably without resurrection', () => {
  const h = fixture();
  try {
    let now = 1_000;
    let store = new ConstraintStore(h.workspaceRoot, { now: () => now });
    const first = store.pin({ text: 'Use the existing migration.', scope: { type: 'workspace' }, source: { messageHash: HASH } });
    const second = store.pin({ text: 'Use the additive migration.', scope: { type: 'workspace' }, source: { messageHash: HASH }, supersedes: [first.id] });
    assert.deepEqual(store.active().map((item) => item.id), [second.id]);
    assert.equal(store.list().find((item) => item.id === first.id)?.status, 'superseded');

    const expiring = store.pin({ text: 'Temporary constraint', scope: { type: 'workspace' }, source: { messageHash: HASH }, expiresAt: 2_000 });
    const closed = store.pin({ text: 'Close this later', scope: { type: 'workspace' }, source: { messageHash: HASH } });
    store.close(closed.id, 'Operator confirmed completion.', 'closed');
    now = 2_001;
    assert.deepEqual(store.active().map((item) => item.id), [second.id]);
    assert.equal(store.list().find((item) => item.id === expiring.id)?.status, 'expired');
    assert.equal(store.list().find((item) => item.id === closed.id)?.status, 'closed');

    store = new ConstraintStore(h.workspaceRoot, { now: () => now });
    assert.deepEqual(store.active().map((item) => item.id), [second.id]);
    assert.equal(store.list().find((item) => item.id === first.id)?.supersededBy, second.id);
    assert.equal(store.list().find((item) => item.id === closed.id)?.closingReason, 'Operator confirmed completion.');
  } finally { h.cleanup(); }
});

test('constraint scopes and provenance are explicit; unrelated job directives never leak', () => {
  const h = fixture();
  try {
    const store = new ConstraintStore(h.workspaceRoot);
    store.pin({ text: 'workspace rule', scope: { type: 'workspace' }, source: { messageHash: HASH } });
    store.pin({ text: 'job one rule', scope: { type: 'job', id: 'job-one' }, source: { messageHash: HASH } });
    store.pin({ text: 'job two rule', scope: { type: 'job', id: 'job-two' }, source: { messageHash: HASH } });
    store.pin({ text: 'session rule', scope: { type: 'session', id: 'session-one' }, source: { messageHash: HASH } });
    assert.deepEqual(store.active({ jobId: 'job-one' }).map((item) => item.text).sort(), ['job one rule', 'workspace rule']);
    assert.deepEqual(store.active({ jobId: 'job-one', sessionId: 'session-one' }).map((item) => item.text).sort(), ['job one rule', 'session rule', 'workspace rule']);
    assert.throws(() => store.pin({ text: 'missing provenance', scope: { type: 'workspace' }, source: { messageHash: 'not-a-hash' } }), /source message hash/i);
    assert.throws(() => store.pin({ text: 'cross-scope supersession', scope: { type: 'job', id: 'job-two' }, source: { messageHash: HASH }, supersedes: ['missing'] }), /unknown|scope/i);
  } finally { h.cleanup(); }
});

test('continuity projection reuses job acceptance and artifacts plus only active scoped constraints', () => {
  const h = fixture();
  try {
    const jobs = new JobStore(h.workspaceRoot);
    const job = jobs.createJob({ prompt: 'exact goal' }, { id: 'job-one', acceptance: { artifacts: ['src/result.ts'], checks: ['npm test'] } });
    const attempt = jobs.claimAttempt(job.id);
    jobs.attachArtifacts(job.id, attempt.ownerToken, ['artifact-1']);
    jobs.finishAttempt(job.id, attempt.ownerToken, { status: 'completed' });
    jobs.close();

    const constraints = new ConstraintStore(h.workspaceRoot);
    constraints.pin({ text: 'Preserve additive behavior', scope: { type: 'workspace' }, source: { messageHash: HASH } });
    constraints.pin({ text: 'Only job two', scope: { type: 'job', id: 'job-two' }, source: { messageHash: HASH } });

    const projection = projectDurableContinuity(h.workspaceRoot, { jobId: 'job-one', autonomy: 'auto-read' });
    assert.match(projection, /Preserve additive behavior/);
    assert.match(projection, /job-one/);
    assert.match(projection, /src\/result\.ts/);
    assert.match(projection, /npm test/);
    assert.match(projection, /artifact-1/);
    assert.match(projection, /auto-read/);
    assert.doesNotMatch(projection, /Only job two/);
  } finally { h.cleanup(); }
});

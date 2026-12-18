import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aggregateResourceEvidence, type RequestResourceRecord } from '../src/agent/resourceUsage.js';
import { buildEfficiencyReport, formatEfficiencyReport } from '../src/agent/efficiency.js';
import { readSessionEfficiencyReport } from '../src/state/efficiencyReport.js';
import { JobStore, type ProjectJob } from '../src/state/jobStore.js';
import { SessionLog } from '../src/state/session.js';

function request(patch: Partial<RequestResourceRecord> = {}): RequestResourceRecord {
  return {
    logicalTurnId: 'turn', requestAttemptId: 'request-1', purpose: 'main', attemptNumber: 1,
    provider: 'local', model: 'model-a', wallMs: 10, costConfidence: 'unknown', coverage: 'complete',
    uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 7,
    ...patch,
  };
}

function event(type: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'event', ts: '2026-01-01T00:00:00.000Z', type, ...fields };
}

function job(patch: Partial<ProjectJob>): ProjectJob {
  return {
    id: 'job-1', room: 'project', input: { prompt: 'CANARY_PROMPT' }, createdAt: 1, updatedAt: 1,
    status: 'completed', dependencies: [], dependencyMode: 'accepted', acceptanceSpec: {},
    acceptance: { status: 'passed', reasons: [], checks: [], evaluatedAt: 1 }, attempts: [], maxAttempts: 4,
    category: 'review', ...patch,
  };
}

test('resource evidence deduplicates leaves and uses each worker rollup only as fallback', () => {
  const result = aggregateResourceEvidence([
    request({ requestAttemptId: 'root', costConfidence: 'known', costUSD: 0.25 }),
    request({ requestAttemptId: 'root', costConfidence: 'known', costUSD: 0.25 }),
    request({ requestAttemptId: 'worker-leaf', attemptId: 'worker-1', outputTokens: 3 }),
  ], [
    { taskId: 'worker-1', inputTokens: 999, outputTokens: 999 },
    { taskId: 'worker-2', inputTokens: 8, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 4 },
  ], [
    { id: 'worker-1', usage: { inputTokens: 500, outputTokens: 500, costConfidence: 'known', costUSD: 5 } },
    { id: 'worker-3', usage: { inputTokens: 2, outputTokens: 1, costConfidence: 'unknown' }, startedAt: 0, finishedAt: 50 },
  ]);
  assert.equal(result.duplicateRequestRecords, 1);
  assert.equal(result.requests, 2);
  assert.equal(result.uncachedInputTokens, 30, 'root + worker leaf + worker-2 rollup + worker-3 job fallback');
  assert.equal(result.outputTokens, 15);
  assert.equal(result.workerRollupsUsed, 1);
  assert.equal(result.jobAttemptFallbacksUsed, 1);
  assert.equal(result.configuredCostUSD, 0.25);
  assert.equal(result.coverageByMetric.cost, 'partial');
  assert.equal(result.coverageByMetric.requests, 'partial');
  assert.equal(result.coverageByMetric.wallTime, 'partial');
  const reversed = aggregateResourceEvidence([
    request({ requestAttemptId: 'unknown-first', costConfidence: 'unknown' }),
    request({ requestAttemptId: 'known-second', costConfidence: 'known', costUSD: 1 }),
  ]);
  assert.equal(reversed.coverageByMetric.cost, 'partial', 'unknown cost stays unknown regardless of record order');
  const perAttempt = aggregateResourceEvidence([
    request({ requestAttemptId: 'leaf-a', attemptId: 'a1', jobId: 'job-a', uncachedInputTokens: 1 }),
  ], [], [
    { id: 'a1', jobId: 'job-a', usage: { inputTokens: 100, outputTokens: 100, costConfidence: 'unknown' } },
    { id: 'a2', jobId: 'job-a', usage: { inputTokens: 2, outputTokens: 3, costConfidence: 'unknown' } },
  ]);
  assert.equal(perAttempt.uncachedInputTokens, 3, 'one represented attempt does not suppress a sibling attempt');
  const nested = aggregateResourceEvidence([], [
    { taskId: 'child', inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
  ], [
    { id: 'parent', jobId: 'parent', usage: { inputTokens: 15, outputTokens: 15, costConfidence: 'known', costUSD: 2 } },
    { id: 'child', jobId: 'child', parentJobId: 'parent', usage: { inputTokens: 5, outputTokens: 5, costConfidence: 'known', costUSD: 1 } },
  ]);
  assert.equal(nested.uncachedInputTokens, 15, 'inclusive parent fallback covers descendants without double counting');
  assert.equal(nested.configuredCostUSD, 2);
});

test('session report counts only verified acceptance and names interaction fields as proxies', () => {
  const records = [
    { kind: 'provenance', ts: '2026-01-01T00:00:00.000Z', shadowVersion: '13.1.0', provider: 'local', model: 'model-a' },
    event('resource_usage', { record: request({ costConfidence: 'known', costUSD: 0 }) }),
    event('user', { text: 'CANARY_INITIAL' }),
    event('user', { text: 'CANARY_FOLLOW_UP' }),
    event('task_notification', { answer: 'not an operator follow-up' }),
    event('assistant_done', { text: 'visible answer' }),
    event('reasoning_done', { text: 'why' }),
    event('stop', { finalAnswer: 'visible answer' }),
    event('approval_request', { id: 'a1' }), event('approval_resolved', { id: 'a1', outcome: 'approved' }),
    event('approval_request', { id: 'a2' }),
    event('subagent_start', { taskId: 'w1', queued: true }),
    event('subagent_start', { taskId: 'w1', queued: false }),
    event('subagent_start', { taskId: 'w2', queued: false }),
    event('subagent_retry_link', { taskId: 'w2', retryOf: 'w1' }),
    event('capability_leverage', { record: { kind: 'tool', capabilityId: 'read_file', action: 'invocation', outcome: 'completed', invocationWallMs: 4, holdingBytes: 20 } }),
  ];
  const jobs = [
    job({ id: 'accepted' }),
    job({ id: 'unverified', status: 'completed', acceptance: { status: 'unverified', reasons: [], checks: [], evaluatedAt: 1 } }),
    job({ id: 'rejected', status: 'completed', acceptance: { status: 'failed', reasons: [], checks: [], evaluatedAt: 1 } }),
    job({ id: 'retry', status: 'failed', acceptance: { status: 'unverified', reasons: [], checks: [], evaluatedAt: 1 }, attempts: [
      { id: 'a1', number: 1, ownerPid: 1, ownerToken: 'x', heartbeatAt: 1, startedAt: 1, status: 'failed', artifactIds: [], usage: { inputTokens: 100, outputTokens: 100, costConfidence: 'unknown' } },
      { id: 'a2', number: 2, ownerPid: 1, ownerToken: 'x', heartbeatAt: 1, startedAt: 1, status: 'failed', artifactIds: [], retryOf: 'a1', usage: { inputTokens: 2, outputTokens: 3, costConfidence: 'unknown' } },
    ] }),
  ];
  const report = buildEfficiencyReport({ sessionId: 'session-1', records, jobs, attemptIds: new Set(['a2']), generatedAt: '2026-01-01T00:01:00.000Z' });
  assert.equal(report.provenance?.shadowVersion, '13.1.0');
  assert.equal(report.acceptedWork.acceptedJobs, 1);
  assert.equal(report.acceptedWork.completedUnverifiedJobs, 1);
  assert.equal(report.acceptedWork.failedAcceptanceJobs, 1);
  assert.equal(report.interactionProxies.followUps, 1);
  assert.equal(report.interactionProxies.visibleAnswerChars, 'visible answer'.length);
  assert.equal(report.interactionProxies.visibleReasoningChars, 3);
  assert.equal(report.interactionProxies.approvalRequests, 2);
  assert.equal(report.interactionProxies.approvalOutcomes.approved, 1);
  assert.equal(report.interactionProxies.unresolvedApprovals, 1);
  assert.equal(report.interactionProxies.workerStarts, 2);
  assert.equal(report.interactionProxies.workerSwitches, 1);
  assert.equal(report.interactionProxies.workerRetryAttempts, 1);
  assert.equal(report.interactionProxies.reworkAttempts, 1);
  assert.equal(report.resource.configuredCostUSD, 0);
  assert.equal(report.resource.coverageByMetric.cost, 'partial', 'other evidence has unknown cost');
  assert.equal(report.capabilityLeverage.invocations, 1);
  assert.equal(report.capabilityLeverage.independentReuse, 0);
  assert.equal(report.capabilityLeverage.independentReuseCoverage, 'unknown');
  const unmeasured = buildEfficiencyReport({ sessionId: 's', jobs: [], records: [event('capability_leverage', { record: { kind: 'tool', capabilityId: 'x', action: 'invocation', outcome: 'completed' } })] });
  assert.equal(unmeasured.capabilityLeverage.holdingCostCoverage, 'unknown');
  const human = formatEfficiencyReport(report);
  assert.match(human, /Interaction proxies \(not human minutes\)/);
  assert.match(human, /Request occupancy/);
  for (const output of [human, JSON.stringify(report)]) {
    assert.doesNotMatch(output, /CANARY|finalAnswer|task_notification/);
  }
});

test('local reader excludes unrelated jobs, uses historical provenance, and does not create a job database', (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-efficiency-read-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const log = SessionLog.open(ws);
  t.after(() => log.close());
  log.recordProvenance({ provider: 'local', model: 'historic-model' });
  log.recordEvent({ type: 'resource_usage', record: request({ jobId: 'linked', attemptId: 'linked-attempt-1' }) });
  log.recordEvent({ type: 'user', text: 'CANARY_PRIVATE' });
  const reportWithoutStore = readSessionEfficiencyReport(ws, log.path);
  assert.equal(reportWithoutStore.sources.jobStorePresent, false);
  assert.equal(existsSync(join(ws, '.shadow', 'jobs.sqlite')), false);
  const store = new JobStore(ws);
  const linked = store.createJob({ prompt: 'CANARY_LINKED' }, { id: 'linked', category: 'review', profile: 'p', fingerprint: 'f' });
  const attempt = store.claimAttempt(linked.id);
  store.finishAttempt(linked.id, attempt.ownerToken, { status: 'completed' });
  store.recordAcceptance(linked.id, { status: 'passed', reasons: [], checks: [], evaluatedAt: Date.now() });
  store.createJob({ prompt: 'CANARY_UNRELATED' }, { id: 'unrelated', category: 'other' });
  store.close();
  const report = readSessionEfficiencyReport(ws, log.path);
  assert.equal(report.sources.linkedJobs, 1);
  assert.equal(report.acceptedWork.acceptedJobs, 1);
  assert.equal(report.profileMeasurements[0]?.category, 'review');
  assert.equal(report.provenance?.model, 'historic-model');
  assert.doesNotMatch(JSON.stringify(report), /CANARY|unrelated/);
});

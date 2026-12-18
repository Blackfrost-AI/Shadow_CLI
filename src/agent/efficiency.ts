import type { ProjectJob } from '../state/jobStore.js';
import type { Provenance } from '../state/provenance.js';
import { provenanceOf } from '../state/provenance.js';
import {
  aggregateResourceEvidence,
  type JobAttemptResource,
  type RequestResourceRecord,
  type ResourceEvidenceTotals,
  type WorkerResourceRollup,
} from './resourceUsage.js';
import type { CapabilityLeverageRecord } from './capabilityLeverage.js';

export interface ProfileMeasurementEvidence {
  category: string;
  profiles: {
    profile: string; fingerprint?: string; verified: number; passed: number; medianMs: number;
    knownCostUSD: number; unknownCostAttempts: number;
  }[];
  recommendation?: string;
  reason: string;
}

export interface AcceptedWorkReport {
  linkedJobs: number;
  acceptedJobs: number;
  completedUnverifiedJobs: number;
  failedAcceptanceJobs: number;
  unsuccessfulJobs: number;
  byCategory: Record<string, number>;
  byProfile: Record<string, number>;
  byProviderModelFingerprint: Record<string, number>;
}

export interface InteractionProxyReport {
  followUps: number;
  approvalRequests: number;
  approvalOutcomes: Record<string, number>;
  unresolvedApprovals: number;
  visibleAnswerChars: number;
  visibleReasoningChars: number;
  workerStarts: number;
  /** Event-order transitions between admitted workers; not measured attention or focus. */
  workerSwitches: number;
  workerRetryAttempts: number;
  reworkAttempts: number;
}

export interface CapabilityLeverageReport {
  records: number;
  discoveries: number;
  loads: number;
  invocations: number;
  independentReuse: number;
  independentReuseCoverage: 'complete' | 'unknown';
  completed: number;
  failed: number;
  invocationWallMs: number;
  holdingBytes: number;
  holdingCostCoverage: 'complete' | 'partial' | 'unknown';
  byCapability: {
    kind: 'skill' | 'tool'; capabilityId: string; discoveries: number; loads: number;
    invocations: number; independentReuse: number; invocationWallMs: number; holdingBytes: number;
  }[];
}

export interface EfficiencyReport {
  schemaVersion: 1;
  scope: { kind: 'session'; sessionId: string };
  generatedAt: string;
  /** Sanitized historical provenance; sessionId paths are intentionally omitted. */
  provenance?: Omit<Provenance, 'sessionId'>;
  sources: { sessionRecords: number; linkedJobs: number; jobStorePresent: boolean };
  acceptedWork: AcceptedWorkReport;
  resource: ResourceEvidenceTotals;
  interactionProxies: InteractionProxyReport;
  capabilityLeverage: CapabilityLeverageReport;
  /** Workspace-level historical evidence, separate from this session's totals. */
  profileMeasurements: ProfileMeasurementEvidence[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function requestRecord(value: unknown): RequestResourceRecord | undefined {
  const record = object(value);
  if (!record || typeof record.requestAttemptId !== 'string' || typeof record.provider !== 'string' ||
      typeof record.model !== 'string' || typeof record.wallMs !== 'number') return undefined;
  return record as unknown as RequestResourceRecord;
}

function capabilityRecord(value: unknown): CapabilityLeverageRecord | undefined {
  const record = object(value);
  if (!record || (record.kind !== 'skill' && record.kind !== 'tool') ||
      typeof record.capabilityId !== 'string' ||
      !['discovery', 'load', 'invocation', 'reuse'].includes(String(record.action)) ||
      !['completed', 'failed'].includes(String(record.outcome))) return undefined;
  return record as unknown as CapabilityLeverageRecord;
}

function count(map: Record<string, number>, key: string | undefined, fallback = 'unreported'): void {
  const normalized = key?.trim() || fallback;
  map[normalized] = (map[normalized] ?? 0) + 1;
}

function acceptedWork(jobs: readonly ProjectJob[]): AcceptedWorkReport {
  const report: AcceptedWorkReport = {
    linkedJobs: jobs.length, acceptedJobs: 0, completedUnverifiedJobs: 0,
    failedAcceptanceJobs: 0, unsuccessfulJobs: 0, byCategory: {}, byProfile: {}, byProviderModelFingerprint: {},
  };
  for (const job of jobs) {
    const accepted = job.status === 'completed' && job.acceptance.status === 'passed';
    if (accepted) {
      report.acceptedJobs++;
      count(report.byCategory, job.category);
      count(report.byProfile, job.profile);
      count(report.byProviderModelFingerprint, `${job.provider ?? 'unreported'}/${job.model ?? 'unreported'}/${job.fingerprint ?? 'unreported'}`);
    } else if (job.status === 'completed' && job.acceptance.status === 'unverified') report.completedUnverifiedJobs++;
    else if (job.acceptance.status === 'failed') report.failedAcceptanceJobs++;
    else report.unsuccessfulJobs++;
  }
  return report;
}

function interactionProxies(records: readonly Record<string, unknown>[], jobs: readonly ProjectJob[], attemptIds?: ReadonlySet<string>): InteractionProxyReport {
  const report: InteractionProxyReport = {
    followUps: 0, approvalRequests: 0, approvalOutcomes: {}, unresolvedApprovals: 0,
    visibleAnswerChars: 0, visibleReasoningChars: 0, workerStarts: 0, workerSwitches: 0,
    workerRetryAttempts: 0, reworkAttempts: 0,
  };
  let userSubmissions = 0;
  const approvalRequests = new Set<string>();
  const approvalResolved = new Set<string>();
  const admittedWorkers = new Set<string>();
  const retryLinks = new Set<string>();
  let previousWorker: string | undefined;
  for (const record of records) {
    switch (record.type) {
      case 'user': userSubmissions++; break;
      case 'assistant_done': if (typeof record.text === 'string') report.visibleAnswerChars += record.text.length; break;
      case 'reasoning_done': if (typeof record.text === 'string') report.visibleReasoningChars += record.text.length; break;
      case 'approval_request': if (typeof record.id === 'string') approvalRequests.add(record.id); break;
      case 'approval_resolved':
        if (typeof record.id === 'string' && !approvalResolved.has(record.id)) {
          approvalResolved.add(record.id);
          count(report.approvalOutcomes, typeof record.outcome === 'string' ? record.outcome : undefined);
        }
        break;
      case 'subagent_start':
        if (typeof record.taskId === 'string' && record.queued !== true && !admittedWorkers.has(record.taskId)) {
          admittedWorkers.add(record.taskId);
          report.workerStarts++;
          if (previousWorker && previousWorker !== record.taskId) report.workerSwitches++;
          previousWorker = record.taskId;
        }
        break;
      case 'subagent_retry_link':
        if (typeof record.taskId === 'string' && typeof record.retryOf === 'string') retryLinks.add(`${record.taskId}:${record.retryOf}`);
        break;
    }
  }
  report.followUps = Math.max(0, userSubmissions - 1);
  report.approvalRequests = approvalRequests.size;
  report.unresolvedApprovals = [...approvalRequests].filter((id) => !approvalResolved.has(id)).length;
  report.workerRetryAttempts = retryLinks.size;
  const jobRetries = new Set<string>();
  for (const job of jobs) for (const attempt of job.attempts) {
    if ((!attemptIds || attemptIds.has(attempt.id)) && attempt.retryOf) jobRetries.add(`${job.id}:${attempt.id}:${attempt.retryOf}`);
  }
  report.reworkAttempts = jobRetries.size;
  return report;
}

function capabilityLeverage(records: readonly CapabilityLeverageRecord[]): CapabilityLeverageReport {
  const report: CapabilityLeverageReport = {
    records: records.length, discoveries: 0, loads: 0, invocations: 0, independentReuse: 0,
    independentReuseCoverage: records.some((record) => record.action === 'reuse') ? 'complete' : 'unknown',
    completed: 0, failed: 0, invocationWallMs: 0, holdingBytes: 0,
    holdingCostCoverage: 'unknown', byCapability: [],
  };
  let measuredHolding = 0;
  const byCapability = new Map<string, CapabilityLeverageReport['byCapability'][number]>();
  for (const record of records) {
    if (record.action === 'discovery') report.discoveries++;
    else if (record.action === 'load') report.loads++;
    else if (record.action === 'invocation') report.invocations++;
    else report.independentReuse++;
    if (record.outcome === 'completed') report.completed++; else report.failed++;
    report.invocationWallMs += record.invocationWallMs ?? 0;
    if (record.holdingBytes !== undefined) {
      measuredHolding++;
      report.holdingBytes += Math.max(0, record.holdingBytes);
    }
    const key = `${record.kind}:${record.capabilityId}`;
    const item = byCapability.get(key) ?? {
      kind: record.kind, capabilityId: record.capabilityId, discoveries: 0, loads: 0,
      invocations: 0, independentReuse: 0, invocationWallMs: 0, holdingBytes: 0,
    };
    if (record.action === 'discovery') item.discoveries++;
    else if (record.action === 'load') item.loads++;
    else if (record.action === 'invocation') item.invocations++;
    else item.independentReuse++;
    item.invocationWallMs += record.invocationWallMs ?? 0;
    item.holdingBytes += record.holdingBytes ?? 0;
    byCapability.set(key, item);
  }
  report.byCapability = [...byCapability.values()].sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
  report.holdingCostCoverage = measuredHolding === 0 ? 'unknown' : measuredHolding === records.length ? 'complete' : 'partial';
  return report;
}

export interface BuildEfficiencyReportInput {
  sessionId: string;
  records: readonly Record<string, unknown>[];
  jobs: readonly ProjectJob[];
  attemptIds?: ReadonlySet<string>;
  profileMeasurements?: ProfileMeasurementEvidence[];
  jobStorePresent?: boolean;
  generatedAt?: string;
}

/** Build a bounded, redacted local report. No input event or job body is copied to the result. */
export function buildEfficiencyReport(input: BuildEfficiencyReportInput): EfficiencyReport {
  const resourceRecords: RequestResourceRecord[] = [];
  const workerRollups: WorkerResourceRollup[] = [];
  const capabilities: CapabilityLeverageRecord[] = [];
  const timestamps: number[] = [];
  for (const record of input.records) {
    if (typeof record.ts === 'string') {
      const time = Date.parse(record.ts);
      if (Number.isFinite(time)) timestamps.push(time);
    }
    if (record.type === 'resource_usage') {
      const parsed = requestRecord(record.record);
      if (parsed) resourceRecords.push(parsed);
    } else if (record.type === 'subagent_usage') {
      workerRollups.push({
        taskId: typeof record.taskId === 'string' ? record.taskId : undefined,
        jobId: typeof record.jobId === 'string' ? record.jobId : undefined,
        inputTokens: typeof record.inputTokens === 'number' ? record.inputTokens : undefined,
        outputTokens: typeof record.outputTokens === 'number' ? record.outputTokens : undefined,
        cacheReadTokens: typeof record.cacheReadTokens === 'number' ? record.cacheReadTokens : undefined,
        cacheWriteTokens: typeof record.cacheWriteTokens === 'number' ? record.cacheWriteTokens : undefined,
        costUSD: typeof record.costUSD === 'number' ? record.costUSD : undefined,
        coverage: record.coverage === 'complete' || record.coverage === 'partial' || record.coverage === 'unknown' ? record.coverage : undefined,
      });
    } else if (record.type === 'capability_leverage') {
      const parsed = capabilityRecord(record.record);
      if (parsed) capabilities.push(parsed);
    }
  }
  const attempts: JobAttemptResource[] = input.jobs.flatMap((job) => job.attempts
    .filter((attempt) => !input.attemptIds || input.attemptIds.has(attempt.id))
    .map((attempt) => ({
      id: attempt.id, jobId: job.id, parentJobId: job.parentId,
      startedAt: attempt.startedAt, finishedAt: attempt.finishedAt, usage: attempt.usage,
    })));
  const resource = aggregateResourceEvidence(resourceRecords, workerRollups, attempts);
  if (timestamps.length > 1) resource.elapsedMs = Math.max(...timestamps) - Math.min(...timestamps);
  const provenance = provenanceOf([...input.records]);
  const sanitizedProvenance = provenance ? (({ sessionId: _sessionId, ...safe }) => safe)(provenance) : undefined;
  return {
    schemaVersion: 1,
    scope: { kind: 'session', sessionId: input.sessionId },
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    provenance: sanitizedProvenance,
    sources: {
      sessionRecords: input.records.length, linkedJobs: input.jobs.length,
      jobStorePresent: input.jobStorePresent ?? input.profileMeasurements !== undefined,
    },
    acceptedWork: acceptedWork(input.jobs),
    resource,
    interactionProxies: interactionProxies(input.records, input.jobs, input.attemptIds),
    capabilityLeverage: capabilityLeverage(capabilities),
    profileMeasurements: input.profileMeasurements ?? [],
  };
}

/** CLI-readable summary. JSON output is available through JSON.stringify(report). */
export function formatEfficiencyReport(report: EfficiencyReport): string {
  const r = report.resource;
  const p = report.interactionProxies;
  return [
    `Efficiency report — session ${report.scope.sessionId}`,
    `Accepted work: ${report.acceptedWork.acceptedJobs} accepted; ${report.acceptedWork.completedUnverifiedJobs} completed/unverified; ${report.acceptedWork.failedAcceptanceJobs} failed acceptance`,
    `Raw tokens: uncached ${r.uncachedInputTokens}; cache read ${r.cacheReadTokens}; cache write ${r.cacheWriteTokens}; output ${r.outputTokens} (reasoning subset ${r.reasoningTokens})`,
    `Requests: ${r.requests}; retries ${r.retries}; compactions ${r.compactionCalls}`,
    `Request occupancy: ${r.requestOccupancyMs} ms (not elapsed session time${r.elapsedMs === undefined ? '' : `; elapsed ${r.elapsedMs} ms`})`,
    `Configured cost: ${r.configuredCostUSD === undefined ? 'unknown' : `$${r.configuredCostUSD.toFixed(6)}`} (${r.coverageByMetric.cost})`,
    `Coverage: tokens ${r.coverageByMetric.tokens}; requests ${r.coverageByMetric.requests}; wall time ${r.coverageByMetric.wallTime}; workers ${r.coverageByMetric.workers}`,
    'Interaction proxies (not human minutes):',
    `  follow-ups ${p.followUps}; approvals ${p.approvalRequests} (${p.unresolvedApprovals} unresolved); visible answer ${p.visibleAnswerChars} chars; visible reasoning ${p.visibleReasoningChars} chars`,
    `  worker starts ${p.workerStarts}; worker-order switches ${p.workerSwitches}; worker retries ${p.workerRetryAttempts}; rework attempts ${p.reworkAttempts}`,
    `Capability leverage: ${report.capabilityLeverage.discoveries} discoveries; ${report.capabilityLeverage.loads} loads; ${report.capabilityLeverage.invocations} invocations; ${report.capabilityLeverage.independentReuse} independent reuse (coverage ${report.capabilityLeverage.independentReuseCoverage})`,
    `Capability holding cost: ${report.capabilityLeverage.holdingBytes} measured schema/content bytes (${report.capabilityLeverage.holdingCostCoverage}); invocation ${report.capabilityLeverage.invocationWallMs} ms`,
    `Workspace profile evidence: ${report.profileMeasurements.length} categor${report.profileMeasurements.length === 1 ? 'y' : 'ies'} (separate from session totals)`,
  ].join('\n');
}

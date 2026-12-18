/** Provider-neutral request-attempt resource accounting.
 *
 * Token fields are optional because providers do not expose identical usage detail. Undefined means
 * UNREPORTED, never zero. `reasoningTokens` is a SUBSET of `outputTokens` when reported; callers
 * must never add it to output a second time.
 */
export type UsageCoverage = 'complete' | 'partial' | 'unknown';
export type CostConfidence = 'known' | 'partial' | 'unknown';

import type { CapSource, OutputCapField } from '../provider/provider.js';
export type { CapSource, OutputCapField } from '../provider/provider.js';

export interface OutputCapDiagnostic {
  logicalTurnId: string;
  requestAttemptId: string;
  attemptNumber: number;
  provider: string;
  model: string;
  profile?: string;
  fingerprint?: string;
  configuredOutputCap: number;
  wireOutputCap?: number;
  wireField?: OutputCapField;
  /** Final limiting source for this attempt. */
  capSource: CapSource;
  /** Ordered floor/clamp history when more than one layer applied. */
  capProvenance?: CapSource[];
  retryReason?: string;
  finishReason?: string;
  outputTokens?: number;
  /** Subset of outputTokens; never additive. */
  reasoningTokens?: number;
  visibleAnswerChars: number;
  usageCoverage: UsageCoverage;
}

export interface RequestResourceRecord {
  logicalTurnId: string;
  requestAttemptId: string;
  parentRequestAttemptId?: string;
  jobId?: string;
  attemptId?: string;
  purpose: 'main' | 'compaction' | 'salvage' | 'fallback' | 'classifier' | 'review' | 'other';
  attemptNumber: number;
  /** Explicit retry marker; global provider sequence numbers are NOT retry evidence. */
  isRetry?: boolean;
  retryReason?: string;
  provider: string;
  model: string;
  profile?: string;
  fingerprint?: string;
  configuredOutputCap?: number;
  wireOutputCap?: number;
  capSource?: CapSource;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  wallMs: number;
  ttftMs?: number;
  costUSD?: number;
  costConfidence: CostConfidence;
  coverage: UsageCoverage;
  logWriteFailed?: boolean;
}

export interface ResourceTotals {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  requests: number;
  retries: number;
  compactionCalls: number;
  wallMs: number;
  costUSD: number;
  costConfidence: CostConfidence;
  coverage: UsageCoverage;
  missingUsage: number;
}

export interface WorkerResourceRollup {
  taskId?: string;
  jobId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUSD?: number;
  coverage?: UsageCoverage;
}

export interface JobAttemptResource {
  id: string;
  jobId?: string;
  parentJobId?: string;
  startedAt?: number;
  finishedAt?: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    costUSD?: number;
    costConfidence: 'known' | 'unknown';
  };
}

export interface ResourceEvidenceTotals extends ResourceTotals {
  /** Sum of provider request occupancy, not elapsed session time. */
  requestOccupancyMs: number;
  /** Elapsed time between the first and last timestamped session record. */
  elapsedMs?: number;
  /** Undefined when no evidence carries a configured price. */
  configuredCostUSD?: number;
  coverageByMetric: {
    tokens: UsageCoverage;
    requests: UsageCoverage;
    wallTime: UsageCoverage;
    cost: CostConfidence;
    workers: UsageCoverage;
  };
  duplicateRequestRecords: number;
  workerRollupsUsed: number;
  jobAttemptFallbacksUsed: number;
  costRecordsMissingValue: number;
}

export function emptyResourceTotals(): ResourceTotals {
  return {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    requests: 0,
    retries: 0,
    compactionCalls: 0,
    wallMs: 0,
    costUSD: 0,
    costConfidence: 'unknown',
    coverage: 'unknown',
    missingUsage: 0,
  };
}

/** Aggregate leaf request attempts only. Rolled-up worker totals are handled by the eval caller so
 * leaf records and their parent rollup can never be summed together. */
export function aggregateResourceRecords(records: readonly RequestResourceRecord[]): ResourceTotals {
  const totals = emptyResourceTotals();
  if (records.length === 0) return totals;
  let complete = 0;
  let partial = 0;
  let knownCost = 0;
  let partialCost = 0;
  for (const record of records) {
    totals.requests++;
    if (record.isRetry === true || record.retryReason) totals.retries++;
    if (record.purpose === 'compaction') totals.compactionCalls++;
    totals.wallMs += Math.max(0, record.wallMs);
    totals.uncachedInputTokens += record.uncachedInputTokens ?? 0;
    totals.cacheReadTokens += record.cacheReadTokens ?? 0;
    totals.cacheWriteTokens += record.cacheWriteTokens ?? 0;
    totals.outputTokens += record.outputTokens ?? 0;
    // Deliberately informational only: reasoningTokens is already included in outputTokens.
    totals.reasoningTokens += record.reasoningTokens ?? 0;
    if (record.costUSD !== undefined) totals.costUSD += record.costUSD;
    if (record.costConfidence === 'known') knownCost++;
    else if (record.costConfidence === 'partial') partialCost++;
    if (record.coverage === 'complete') complete++;
    else if (record.coverage === 'partial') partial++;
    if (record.coverage !== 'complete' || record.logWriteFailed) totals.missingUsage++;
  }
  totals.coverage = complete === records.length ? 'complete' : complete + partial > 0 ? 'partial' : 'unknown';
  totals.costConfidence = knownCost === records.length
    ? 'known'
    : knownCost + partialCost > 0
      ? 'partial'
      : 'unknown';
  return totals;
}

/**
 * Aggregate one session's resource evidence without mixing parent and child accounting levels.
 * Precedence is leaf request attempts, then worker rollups, then job-attempt usage. A missing
 * numeric measurement is never interpreted as zero, and a known confidence without a value is
 * incomplete rather than an explicit zero price.
 */
export function aggregateResourceEvidence(
  records: readonly RequestResourceRecord[],
  workerRollups: readonly WorkerResourceRollup[] = [],
  jobAttempts: readonly JobAttemptResource[] = [],
): ResourceEvidenceTotals {
  const byRequest = new Map<string, RequestResourceRecord>();
  let duplicateRequestRecords = 0;
  for (const record of records) {
    if (byRequest.has(record.requestAttemptId)) duplicateRequestRecords++;
    byRequest.set(record.requestAttemptId, record);
  }
  const allLeaves = [...byRequest.values()];
  const attemptById = new Map(jobAttempts.map((attempt) => [attempt.id, attempt]));
  const attemptsByJobEarly = new Map<string, JobAttemptResource[]>();
  for (const attempt of jobAttempts) {
    if (!attempt.jobId) continue;
    const group = attemptsByJobEarly.get(attempt.jobId) ?? [];
    group.push(attempt);
    attemptsByJobEarly.set(attempt.jobId, group);
  }
  const initiallyRepresented = new Set([
    ...allLeaves.map((record) => record.attemptId),
    ...workerRollups.map((rollup) => rollup.taskId),
  ].filter((id): id is string => Boolean(id)));
  const initialCandidates = jobAttempts.filter((attempt) => !initiallyRepresented.has(attempt.id) && attempt.usage);
  const initialCandidateIds = new Set(initialCandidates.map((attempt) => attempt.id));
  const hasInitialCandidateAncestor = (attempt: JobAttemptResource): boolean => {
    const visited = new Set<string>();
    let parentJobId = attempt.parentJobId;
    while (parentJobId && !visited.has(parentJobId)) {
      visited.add(parentJobId);
      const parents = attemptsByJobEarly.get(parentJobId) ?? [];
      if (parents.some((parent) => initialCandidateIds.has(parent.id))) return true;
      parentJobId = parents.find((parent) => parent.parentJobId)?.parentJobId;
    }
    return false;
  };
  const inclusiveFallbackIds = new Set(initialCandidates
    .filter((attempt) => !hasInitialCandidateAncestor(attempt)).map((attempt) => attempt.id));
  const suppressedByInclusiveFallback = (attemptId: string): boolean => {
    const attempt = attemptById.get(attemptId);
    if (!attempt) return false;
    const visited = new Set<string>();
    let parentJobId = attempt.parentJobId;
    while (parentJobId && !visited.has(parentJobId)) {
      visited.add(parentJobId);
      const parents = attemptsByJobEarly.get(parentJobId) ?? [];
      if (parents.some((parent) => inclusiveFallbackIds.has(parent.id))) return true;
      parentJobId = parents.find((parent) => parent.parentJobId)?.parentJobId;
    }
    return false;
  };
  const leaves = allLeaves.filter((record) => !record.attemptId || !suppressedByInclusiveFallback(record.attemptId));
  const leafWorkerIds = new Set(allLeaves.map((record) => record.attemptId).filter((id): id is string => Boolean(id)));
  const base = aggregateResourceRecords(leaves);
  const result: ResourceEvidenceTotals = {
    ...base,
    requestOccupancyMs: base.wallMs,
    configuredCostUSD: undefined,
    coverageByMetric: { tokens: 'unknown', requests: 'unknown', wallTime: 'unknown', cost: 'unknown', workers: 'complete' },
    duplicateRequestRecords,
    workerRollupsUsed: 0,
    jobAttemptFallbacksUsed: 0,
    costRecordsMissingValue: 0,
  };

  type Evidence =
    | { kind: 'leaf'; record: RequestResourceRecord }
    | { kind: 'rollup'; record: WorkerResourceRollup }
    | { kind: 'attempt'; record: JobAttemptResource };
  const evidence: Evidence[] = leaves.map((record) => ({ kind: 'leaf', record }));
  const representedWorkers = new Set(leafWorkerIds);
  const rollupByWorker = new Map<string, WorkerResourceRollup>();
  for (const rollup of workerRollups) {
    if (rollup.taskId) rollupByWorker.set(rollup.taskId, rollup);
  }
  for (const [taskId, rollup] of rollupByWorker) {
    if (representedWorkers.has(taskId) || suppressedByInclusiveFallback(taskId)) continue;
    representedWorkers.add(taskId);
    evidence.push({ kind: 'rollup', record: rollup });
    result.workerRollupsUsed++;
  }
  const candidates = jobAttempts.filter((attempt) => !representedWorkers.has(attempt.id));
  const candidateIds = new Set(candidates.filter((attempt) => attempt.usage).map((attempt) => attempt.id));
  const attemptsByJob = new Map<string, JobAttemptResource[]>();
  for (const attempt of jobAttempts) {
    if (!attempt.jobId) continue;
    const group = attemptsByJob.get(attempt.jobId) ?? [];
    group.push(attempt);
    attemptsByJob.set(attempt.jobId, group);
  }
  const hasInclusiveAncestor = (attempt: JobAttemptResource): boolean => {
    const visited = new Set<string>();
    let parentJobId = attempt.parentJobId;
    while (parentJobId && !visited.has(parentJobId)) {
      visited.add(parentJobId);
      const parents = attemptsByJob.get(parentJobId) ?? [];
      if (parents.some((parent) => candidateIds.has(parent.id))) return true;
      parentJobId = parents.find((parent) => parent.parentJobId)?.parentJobId;
    }
    return false;
  };
  for (const attempt of candidates) {
    // JobAttempt usage is inclusive of descendants. If an inclusive ancestor fallback is used,
    // descendant evidence is already covered and must not be added a second time.
    if (hasInclusiveAncestor(attempt)) continue;
    representedWorkers.add(attempt.id);
    evidence.push({ kind: 'attempt', record: attempt });
    result.jobAttemptFallbacksUsed++;
  }

  let hasNumericCost = false;
  let sawKnownCost = false;
  let sawPartialCost = false;
  let sawUnknownCost = false;
  let tokenState = 0; // 0 no evidence, 1 complete, 2 partial
  const noteCost = (state: CostConfidence, value: number | undefined): void => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      result.configuredCostUSD = (result.configuredCostUSD ?? 0) + value;
      hasNumericCost = true;
    } else if (state === 'known') {
      result.costRecordsMissingValue++;
      sawPartialCost = true;
    }
    if (state === 'known') sawKnownCost = true;
    else if (state === 'partial') sawPartialCost = true;
    else sawUnknownCost = true;
  };
  const noteTokens = (complete: boolean): void => {
    if (complete && tokenState === 0) tokenState = 1;
    else if (!complete) tokenState = 2;
    else if (tokenState === 2) tokenState = 2;
  };

  for (const item of evidence) {
    if (item.kind === 'leaf') {
      const record = item.record;
      noteTokens(record.coverage === 'complete' && !record.logWriteFailed &&
        record.uncachedInputTokens !== undefined && record.cacheReadTokens !== undefined &&
        record.cacheWriteTokens !== undefined && record.outputTokens !== undefined);
      noteCost(record.costConfidence, record.costUSD);
      continue;
    }
    if (item.kind === 'rollup') {
      const record = item.record;
      result.uncachedInputTokens += record.inputTokens ?? 0;
      result.cacheReadTokens += record.cacheReadTokens ?? 0;
      result.cacheWriteTokens += record.cacheWriteTokens ?? 0;
      result.outputTokens += record.outputTokens ?? 0;
      if (record.inputTokens === undefined || record.outputTokens === undefined ||
          record.cacheReadTokens === undefined || record.cacheWriteTokens === undefined) result.missingUsage++;
      noteTokens(record.coverage === 'complete' && record.inputTokens !== undefined &&
        record.cacheReadTokens !== undefined && record.cacheWriteTokens !== undefined && record.outputTokens !== undefined);
      noteCost(record.costUSD === undefined ? 'unknown' : 'partial', record.costUSD);
      result.coverageByMetric.workers = 'partial';
      continue;
    }
    const usage = item.record.usage;
    if (usage) {
      result.uncachedInputTokens += usage.inputTokens;
      result.outputTokens += usage.outputTokens;
      noteTokens(false); // JobAttempt usage has no cache split.
      noteCost(usage.costConfidence, usage.costUSD);
    } else {
      result.missingUsage++;
      noteTokens(false);
      noteCost('unknown', undefined);
    }
    result.coverageByMetric.workers = 'partial';
  }
  if (evidence.length) {
    result.coverageByMetric.tokens = tokenState === 1 ? 'complete' : 'partial';
    result.coverageByMetric.requests = result.workerRollupsUsed + result.jobAttemptFallbacksUsed === 0 &&
      leaves.every((record) => record.coverage === 'complete' && !record.logWriteFailed) ? 'complete' : 'partial';
    result.coverageByMetric.wallTime = result.coverageByMetric.requests;
    result.coverageByMetric.cost = sawKnownCost && !sawPartialCost && !sawUnknownCost && hasNumericCost
      ? 'known'
      : sawKnownCost || sawPartialCost || hasNumericCost ? 'partial' : 'unknown';
  }
  result.costUSD = result.configuredCostUSD ?? 0;
  result.costConfidence = result.coverageByMetric.cost;
  if (result.workerRollupsUsed + result.jobAttemptFallbacksUsed > 0) result.coverage = 'partial';
  return result;
}

export function outputCapClassification(diagnostic: OutputCapDiagnostic):
  | 'budget-exhausted'
  | 'shadow-policy'
  | 'server-or-shrink'
  | 'fallback'
  | 'inconsistent'
  | 'unknown' {
  const effective = diagnostic.wireOutputCap ?? diagnostic.configuredOutputCap;
  if (diagnostic.outputTokens !== undefined && effective > 0) {
    if (diagnostic.outputTokens >= effective * 0.95) return 'budget-exhausted';
    if (diagnostic.outputTokens < effective * 0.5) return 'inconsistent';
  }
  switch (diagnostic.capSource) {
    case 'configured':
    case 'profile':
    case 'family':
      return 'shadow-policy';
    case 'server-advertised':
    case 'shrink-ladder':
      return 'server-or-shrink';
    case 'fallback':
      return 'fallback';
    default:
      return 'unknown';
  }
}

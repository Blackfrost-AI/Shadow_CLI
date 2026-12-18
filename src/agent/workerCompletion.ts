import type { AcceptanceSpec, JobAttempt, ProjectJob } from '../state/jobStore.js';

/** Minimal request-usage shape carried by worker completion before the full PR 0A ledger lands. */
export interface RequestResourceRecord {
  logicalTurnId?: string;
  requestAttemptId: string;
  jobId: string;
  attemptId: string;
  inputTokens?: number;
  outputTokens?: number;
  costUSD?: number;
  costConfidence: 'known' | 'partial' | 'unknown';
  coverage: 'complete' | 'partial' | 'unknown';
}

export interface WorkerCompletion {
  jobId: string;
  attemptId: string;
  goal: string;
  criteria: Array<{
    text: string;
    workerReportedStatus: 'met' | 'unmet' | 'unverified';
    evidenceRefs: string[];
  }>;
  executionStatus: 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
  stopReason?: string;
  summary: string;
  artifactIds: string[];
  checkIds: string[];
  openQuestions: string[];
  profile: { provider: string; model: string; fingerprint?: string };
  usage: RequestResourceRecord[];
}

interface WorkerReport {
  criteria?: Array<{ text?: unknown; workerReportedStatus?: unknown; evidenceRefs?: unknown }>;
  summary?: unknown;
  openQuestions?: unknown;
}

const REPORT = /<worker-completion>\s*([\s\S]*?)\s*<\/worker-completion>/i;
const MAX_SUMMARY = 16_000;

export function acceptanceCriteria(spec: AcceptanceSpec): string[] {
  return [
    ...(spec.artifacts ?? []).map((path) => `artifact:${path}`),
    ...(spec.checks ?? []).map((command) => `check:${command}`),
    ...(spec.resultSchema ? ['result:declared-schema'] : []),
  ];
}

export function stripWorkerCompletionReport(answer: string): string {
  return answer.replace(REPORT, '').trim();
}

function parseReport(answer: string): WorkerReport | undefined {
  const match = answer.match(REPORT);
  if (!match) return undefined;
  try {
    const value = JSON.parse(match[1]!) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return value as WorkerReport;
  } catch { return undefined; }
}

export function buildWorkerCompletion(input: {
  job: ProjectJob;
  attempt: JobAttempt;
  executionStatus: WorkerCompletion['executionStatus'];
  stopReason?: string;
  answer: string;
  artifactIds: string[];
  checkIds: string[];
  profile: WorkerCompletion['profile'];
}): WorkerCompletion {
  const report = parseReport(input.answer);
  const reported = new Map<string, { status: 'met' | 'unmet' | 'unverified'; evidenceRefs: string[] }>();
  for (const criterion of Array.isArray(report?.criteria) ? report!.criteria! : []) {
    if (typeof criterion.text !== 'string') continue;
    const status = criterion.workerReportedStatus === 'met' || criterion.workerReportedStatus === 'unmet'
      ? criterion.workerReportedStatus : 'unverified';
    const evidenceRefs = Array.isArray(criterion.evidenceRefs)
      ? criterion.evidenceRefs.filter((item): item is string => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 2000))
      : [];
    reported.set(criterion.text, { status, evidenceRefs });
  }
  const criteria = acceptanceCriteria(input.job.acceptanceSpec).map((text) => {
    const claim = reported.get(text);
    return { text, workerReportedStatus: claim?.status ?? 'unverified', evidenceRefs: claim?.evidenceRefs ?? [] };
  });
  const openQuestions = Array.isArray(report?.openQuestions)
    ? report.openQuestions.filter((item): item is string => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 2000))
    : [];
  const usage = input.attempt.usage;
  return {
    jobId: input.job.id,
    attemptId: input.attempt.id,
    goal: input.job.input.prompt,
    criteria,
    executionStatus: input.executionStatus,
    ...(input.stopReason ? { stopReason: input.stopReason } : {}),
    summary: (typeof report?.summary === 'string' ? report.summary : stripWorkerCompletionReport(input.answer)).slice(0, MAX_SUMMARY),
    artifactIds: [...input.artifactIds],
    checkIds: [...input.checkIds],
    openQuestions,
    profile: { ...input.profile },
    usage: [{
      requestAttemptId: `${input.attempt.id}:aggregate`, jobId: input.job.id, attemptId: input.attempt.id,
      ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage?.costUSD !== undefined ? { costUSD: usage.costUSD } : {}),
      costConfidence: usage?.costConfidence ?? 'unknown',
      coverage: 'partial',
    }],
  };
}

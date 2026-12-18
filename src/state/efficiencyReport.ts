import { existsSync } from 'node:fs';
import { resolveWithin } from '../safety/workspaceJail.js';
import { buildEfficiencyReport, type EfficiencyReport, type ProfileMeasurementEvidence } from '../agent/efficiency.js';
import { JobStore, type ProjectJob } from './jobStore.js';
import { SessionLog } from './session.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function addId(set: Set<string>, value: unknown): void {
  if (typeof value === 'string' && value) set.add(value);
}

/**
 * Read one local session report without creating state or sending anything to a provider.
 * Only jobs linked by persisted job/attempt IDs join the session; profileMeasurements remains
 * a separate workspace-level historical evidence section.
 */
export function readSessionEfficiencyReport(workspaceRoot: string, sessionPath: string): EfficiencyReport {
  const records = SessionLog.load(sessionPath).map(object).filter((record): record is Record<string, unknown> => record !== undefined);
  const jobIds = new Set<string>();
  const attemptIds = new Set<string>();
  for (const event of records) {
    addId(jobIds, event.jobId);
    addId(attemptIds, event.taskId);
    const nested = object(event.record);
    if (nested) {
      addId(jobIds, nested.jobId);
      addId(attemptIds, nested.attemptId);
    }
  }
  const storePath = resolveWithin(workspaceRoot, '.shadow/jobs.sqlite');
  const jobStorePresent = existsSync(storePath);
  let jobs: ProjectJob[] = [];
  const profileMeasurements: ProfileMeasurementEvidence[] = [];
  if (jobStorePresent) {
    const store = new JobStore(workspaceRoot);
    try {
      jobs = store.list().filter((job) => jobIds.has(job.id) || job.attempts.some((attempt) => attemptIds.has(attempt.id)));
      for (const category of [...new Set(jobs.map((job) => job.category))].sort()) {
        profileMeasurements.push({ category, ...store.profileMeasurements(category) });
      }
    } finally {
      store.close();
    }
  }
  return buildEfficiencyReport({
    sessionId: SessionLog.sessionIdFromPath(sessionPath), records, jobs,
    attemptIds,
    profileMeasurements: jobStorePresent ? profileMeasurements : undefined,
    jobStorePresent,
  });
}

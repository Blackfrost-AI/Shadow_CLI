import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ConstraintStore, type OperatorConstraint } from '../state/constraintStore.js';
import { JobStore, type ProjectJob } from '../state/jobStore.js';

const MAX_PROJECTION = 24_000;

function constraintLine(record: OperatorConstraint): string {
  const scope = record.scope.type === 'workspace' ? 'workspace' : `${record.scope.type}:${record.scope.id}`;
  return `- [${record.id}; ${scope}; source:${record.source.messageHash}] ${record.text}`;
}

function jobLines(job: ProjectJob): string[] {
  const latest = job.attempts.at(-1);
  const artifacts = [...new Set(job.attempts.flatMap((attempt) => attempt.artifactIds))];
  return [
    `Job ${job.id}: status=${job.status}; acceptance=${job.acceptance.status}`,
    `Goal: ${job.input.prompt}`,
    `Acceptance spec: ${JSON.stringify(job.acceptanceSpec)}`,
    ...(latest ? [`Latest attempt: ${latest.id}; status=${latest.status}${latest.stopReason ? `; stop=${latest.stopReason}` : ''}`] : []),
    ...(artifacts.length ? [`Artifacts: ${artifacts.join(', ')}`] : []),
  ];
}

/**
 * Bounded deterministic projection shared by compaction and worker briefs. It reads only
 * operator-pinned constraints and existing control-plane state; summaries and tool output
 * are never authority sources.
 */
export function projectDurableContinuity(workspaceRoot: string, scope: {
  jobId?: string; sessionId?: string; autonomy?: string; includeActiveJobs?: boolean;
} = {}): string {
  const sections: string[] = [];
  if (scope.autonomy) sections.push(`Permission autonomy: ${scope.autonomy}`);
  try {
    const constraints = new ConstraintStore(workspaceRoot).active({ jobId: scope.jobId, sessionId: scope.sessionId });
    if (constraints.length) sections.push(`Operator-pinned constraints (authoritative):\n${constraints.map(constraintLine).join('\n')}`);
  } catch (error) {
    sections.push(`Operator-pinned constraints unavailable: ${(error as Error).message}`);
  }

  if (existsSync(join(workspaceRoot, '.shadow', 'jobs.sqlite'))) {
    const store = new JobStore(workspaceRoot);
    try {
      const selected = scope.jobId
        ? [store.get(scope.jobId)].filter((job): job is ProjectJob => job !== undefined)
        : scope.includeActiveJobs
          ? store.list().filter((job) => job.status === 'pending' || job.status === 'running').slice(0, 8)
          : [];
      for (const job of selected) sections.push(jobLines(job).join('\n'));
    } catch (error) {
      sections.push(`Job continuity unavailable: ${(error as Error).message}`);
    } finally { store.close(); }
  }
  if (!sections.length) return '';
  const text = `## Durable continuity\n${sections.join('\n\n')}`;
  return text.length <= MAX_PROJECTION ? text : `${text.slice(0, MAX_PROJECTION)}\n[Continuity projection truncated; inspect durable state directly.]`;
}

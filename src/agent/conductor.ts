import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Budget } from './budget.js';
import { validateResultSchema, evaluateAcceptance } from './acceptance.js';
import { JobStore, type AcceptanceResult, type AcceptanceSpec, type ProjectJob } from '../state/jobStore.js';
import { inspectWorkArtifact } from '../state/workArtifacts.js';
import type { AgentToolInput, AgentToolData } from '../tools/agentTool.js';
import type { Tool, ToolContext, ToolResult } from '../tools/types.js';
import { fail, ok } from '../tools/types.js';

/**
 * Conductor — Fugu-style multi-model orchestration, local-first.
 *
 * Sakana Fugu (https://sakana.ai/fugu/) delivers a multi-agent system as one model: a coordinator
 * dynamically assigns Thinker/Worker/Verifier roles (TRINITY) across a pool of models, and the
 * operator controls pool membership. This tool implements the same pattern over the operator's
 * OWN configured model profiles, with three deliberate differences:
 *   - full transparency: every stage records which profile/provider/model ran (Fugu hides routing);
 *   - evidence gates: a verifier verdict is an opinion; only live declared checks verify findings;
 *   - bounded autonomy: rounds, calls, tokens, dollars and wall-clock are capped, and every stage
 *     traverses the normal agent permission/approval lifecycle. No hidden workers, no retries
 *     beyond the recorded pool failover, no post-budget calls.
 */

export const conductorSchema = z.object({
  prompt: z.string().min(1).describe('Objective for the conductor run (e.g. an auth-bug hunt scoped to specific files/endpoints).'),
  pool: z.array(z.string().min(1)).max(8).optional()
    .describe('Operator opt-in model pool: configured preset labels. Omitted = all enabled configured profiles. Restrict this to keep sensitive work on trusted endpoints.'),
  roleProfiles: z.object({
    thinker: z.string().optional(), worker: z.string().optional(), verifier: z.string().optional(),
  }).optional().describe('Pin a role to a pool profile. Unpinned roles rotate through the pool; the thinker may also route each round dynamically.'),
  maxRounds: z.number().int().min(1).max(4).default(2).describe('Thinker→worker→verifier rounds before the run stops as partial.'),
  expectedArtifacts: z.array(z.string()).max(20).optional(),
  checks: z.array(z.string()).max(4).optional()
    .describe('Declared acceptance commands run against the worker output through the live check tool. Without checks, findings stay unverified claims.'),
  deadlineSeconds: z.number().int().min(5).max(3600).default(600),
  maxTokens: z.number().int().min(1).max(1_000_000).default(200_000),
  maxCostUSD: z.number().positive().max(100).optional(),
});
export type ConductorInput = z.infer<typeof conductorSchema>;

export interface ConductorPoolMember { profile: string; provider: string; model: string }
export type ConductorRole = 'thinker' | 'worker' | 'verifier';

export interface ConductorDeps {
  agentTool: Tool<AgentToolInput, AgentToolData>;
  /** Must authorize through the host's live approval policy. Absent means checks remain unverified. */
  runCheck?: (input: { jobId: string; command: string; artifactId?: string }, ctx: ToolContext) => Promise<ToolResult<unknown>>;
  /** Host-supplied roster of enabled configured profiles. Absent = single-model mode (current model). */
  listProfiles?: () => ConductorPoolMember[];
}

interface StageResult { job: ProjectJob; data?: AgentToolData; answer: string; completed: boolean; role: ConductorRole; errorCode?: string }
export interface ConductorRound {
  round: number; thinkerJobId: string; workerJobId: string; verifierJobId: string;
  workerProfile?: string; satisfied: boolean; gaps: string[]; acceptance: AcceptanceResult;
}
export interface ConductorResult {
  jobId: string; room: string; status: string; answer: string;
  rounds: ConductorRound[];
  /** Full routing transparency: which role ran on which configured profile. */
  roster: { jobId: string; role: ConductorRole; profile?: string; provider?: string; model?: string }[];
  jobIds: string[]; artifactIds: string[]; acceptance: AcceptanceResult;
  launchFailures: { jobId: string; profile?: string; reason: string }[];
  costConfidence: 'known' | 'unknown';
}

const ROLE_AGENT: Record<ConductorRole, string> = { thinker: 'explore', worker: 'general-purpose', verifier: 'reviewer' };

const THINKER_SCHEMA = { type: 'object', required: ['task'], additionalProperties: false,
  properties: { task: { type: 'string' }, profile: { type: 'string' }, rationale: { type: 'string' } } };
const VERIFIER_SCHEMA = { type: 'object', required: ['satisfied', 'summary'], additionalProperties: false,
  properties: { satisfied: { type: 'boolean' }, gaps: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' } } };

/** Tolerate a single fenced JSON block; validation still fails closed on anything else. */
function parseStructured(answer: string): unknown {
  const trimmed = answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(trimmed);
}

/** Launch failures that are model/endpoint problems, not operator denials: eligible for one pool failover. */
const FAILOVER_CODES = new Set(['profile_failed', 'unknown_model_price']);

export function makeConductorTool(deps: ConductorDeps): Tool<ConductorInput, ConductorResult> {
  return {
    name: 'conductor',
    description: 'Fugu-style multi-model conductor: bounded thinker→worker→verifier rounds dynamically routed over the operator-configured model pool (TRINITY roles). Every stage is a persistent, permission-gated job; the roster records exactly which profile ran. Verifier verdicts are opinions — only live declared checks verify findings. Use for security research, auth bug hunting and other quality-critical multi-step analysis. Restrict endpoints with `pool`.',
    risk: 'read', deferred: true, inputSchema: conductorSchema,
    searchAliases: ['fugu', 'orchestrate', 'multi-model', 'model pool', 'route models', 'thinker worker verifier',
      'security research', 'auth bug hunting', 'vulnerability research', 'dynamic orchestration', 'trinity', 'swarm'],
    async run(rawInput, ctx) {
      const input = conductorSchema.parse(rawInput);

      // Resolve the operator pool BEFORE any spend or durable state. Unknown labels fail closed;
      // an omitted pool means every enabled configured profile (the operator already chose those
      // endpoints). Throwing here leaves no parent job, timers or store handle behind.
      const configured = deps.listProfiles?.() ?? [];
      const byLabel = new Map(configured.map((member) => [member.profile.toLocaleLowerCase(), member]));
      let pool: ConductorPoolMember[];
      if (input.pool?.length) {
        if (!deps.listProfiles) throw new Error('A model pool was requested but profile listing is unavailable in this host.');
        pool = input.pool.map((label) => {
          const member = byLabel.get(label.trim().toLocaleLowerCase());
          if (!member) throw new Error(`Pool profile "${label}" is not an enabled configured preset. Choose from /model.`);
          return member;
        });
      } else pool = configured.slice(0, 8);
      const poolLabels = pool.map((member) => member.profile);
      const roleProfiles = input.roleProfiles ?? {};
      for (const [role, label] of Object.entries(roleProfiles)) {
        if (label !== undefined && !poolLabels.some((p) => p.toLocaleLowerCase() === label.trim().toLocaleLowerCase())) {
          throw new Error(`roleProfiles.${role} "${label}" is outside the authorized pool.`);
        }
      }
      const rosterLine = pool.length
        ? pool.map((member) => `- ${member.profile} (${member.provider}/${member.model})`).join('\n')
        : '(single-model mode: the current session model runs every role)';

      const startedAt = Date.now(); const store = new JobStore(ctx.workspaceRoot);
      const id = `conductor_${randomUUID()}`; const room = id;
      store.createJob({ prompt: input.prompt, description: 'conductor' }, { id, room, category: 'conductor', maxAttempts: 1,
        acceptance: { artifacts: input.expectedArtifacts, checks: input.checks } });
      const ownership = store.claimAttempt(id);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('workflow deadline'), input.deadlineSeconds * 1000); timer.unref();
      const signal = AbortSignal.any([ctx.signal, controller.signal]);
      const budget = new Budget({ maxIterations: 0, maxTotalTokens: input.maxTokens, maxCostUSD: input.maxCostUSD, maxWallClockSec: input.deadlineSeconds }, 'workflow', {}, startedAt);
      if (ctx.parentBudget) budget.applyInheritedCeilings(ctx.parentBudget.inheritableCeilings(startedAt));
      const childCtx: ToolContext = { ...ctx, signal, parentBudget: budget, rootBudget: budget };
      const results: StageResult[] = []; const rounds: ConductorRound[] = [];
      const launchFailures: ConductorResult['launchFailures'] = [];
      let calls = 0; const callLimit = input.maxRounds * 5;
      const heartbeat = setInterval(() => { try { if (store.heartbeat(id, ownership.ownerToken)) controller.abort('project workflow cancelled'); } catch { /* final persistence reports failure */ } }, 1000); heartbeat.unref();
      const guard = (): void => {
        if (signal.aborted) throw new Error('Conductor interrupted or deadline reached');
        if (budget.checkSpending(Date.now())) throw new Error('Conductor budget exhausted');
        if (++calls > callLimit) throw new Error('Conductor call limit reached');
      };

      const stage = async (task: string, role: ConductorRole, options: { profile?: string; acceptance?: AcceptanceSpec; isolated?: boolean; workspaceRoot?: string } = {}): Promise<StageResult> => {
        guard();
        const job = store.createJob({ prompt: task, subagent_type: ROLE_AGENT[role], profile: options.profile, isolation: options.isolated ? 'worktree' : 'none' },
          { parentId: id, room, category: `conductor:${role}`, maxAttempts: 2, acceptance: options.acceptance ?? {} });
        const result = await deps.agentTool.run({ ...job.input, job_id: job.id, run_in_background: false,
          require_priced_usage: input.maxCostUSD !== undefined || ctx.parentBudget?.inheritableCeilings(Date.now()).maxCostUSD !== undefined },
          { ...childCtx, workspaceRoot: options.workspaceRoot ?? ctx.workspaceRoot, currentWorkId: ownership.id });
        let recorded = store.get(job.id)!;
        if (!result.ok && recorded.status === 'pending') {
          recorded = store.rejectPending(job.id, result.error?.message ?? result.summary, signal.aborted ? 'cancelled' : 'failed');
        }
        const output: StageResult = { job: recorded, data: result.data, answer: result.data?.answer ?? result.summary, completed: result.data?.status === 'completed', role, errorCode: result.error?.code };
        results.push(output);
        store.postMessage({ room, from: job.id, to: undefined, jobId: job.id, body: `[${role}${options.profile ? ` · ${options.profile}` : ''}] ${output.answer.slice(0, 15_000)}` });
        return output;
      };

      /** Worker launch with bounded pool failover: model/endpoint failures try the next untried
       * pool profile (max 2 failovers). Operator denials are NEVER rerouted. */
      const workerStage = async (task: string, preferred: string | undefined, acceptance: AcceptanceSpec): Promise<StageResult> => {
        const candidates: (string | undefined)[] = [preferred];
        if (preferred !== undefined) {
          for (const member of pool) if (member.profile !== preferred && candidates.length < 3) candidates.push(member.profile);
        }
        let last: StageResult | undefined;
        for (const profile of candidates) {
          // Declared checks verify RETAINED worker output: with checks, the worker runs in an
          // isolated worktree so the check tool has a source fingerprint (freshness evidence).
          last = await stage(task, 'worker', { profile, acceptance, isolated: !!acceptance.checks?.length });
          if (last.completed || last.job.status !== 'failed') return last;
          const reason = last.job.launchFailures?.at(-1)?.reason;
          if (!last.errorCode || !FAILOVER_CODES.has(last.errorCode) || profile === candidates.at(-1)) return last;
          launchFailures.push({ jobId: last.job.id, profile, reason: reason ?? last.answer });
        }
        return last!;
      };

      const checkStage = async (worker: StageResult): Promise<AcceptanceResult> => {
        const artifactId = worker.data?.artifactIds?.[0];
        const scope = artifactId ? inspectWorkArtifact(ctx.workspaceRoot, artifactId).artifact.worktreePath : ctx.workspaceRoot;
        let acceptance = evaluateAcceptance(scope, worker.job.acceptanceSpec, { answer: worker.answer, checks: [],
          notBefore: worker.job.attempts.at(-1)?.finishedAt, executionStatus: worker.job.status });
        store.recordAcceptance(worker.job.id, acceptance);
        for (const command of worker.job.acceptanceSpec.checks ?? []) {
          if (signal.aborted || budget.checkSpending(Date.now())) break;
          if (!deps.runCheck) break;
          await deps.runCheck({ jobId: worker.job.id, command, artifactId }, childCtx);
        }
        acceptance = store.get(worker.job.id)!.acceptance;
        return acceptance;
      };

      let answer = ''; let satisfied = false; let gaps: string[] = [];
      let acceptance: AcceptanceResult = { status: 'unverified', reasons: ['No acceptance evidence.'], checks: [], evaluatedAt: Date.now() };
      let lastWorker: StageResult | undefined; let lastSummary = '';
      try {
        for (let round = 1; round <= input.maxRounds; round++) {
          const history = rounds.map((r) => `Round ${r.round}: worker ${r.workerJobId}${r.workerProfile ? ` (${r.workerProfile})` : ''} — ${r.satisfied ? 'verifier satisfied' : `gaps: ${r.gaps.join('; ') || '(none listed)'}`}; checks ${r.acceptance.status}`).join('\n');
          const thinker = await stage([
            `You are the THINKER in a bounded multi-model conductor run (round ${round}/${input.maxRounds}).`,
            `Objective: ${input.prompt}`,
            `Model pool (operator-configured profiles):\n${rosterLine}`,
            history ? `Prior rounds:\n${history}` : 'Prior rounds: (none)',
            gaps.length ? `Unresolved verifier gaps to address:\n${gaps.map((g) => `- ${g}`).join('\n')}` : '',
            'Propose the single next bounded worker task, and optionally the pool profile best suited to it.',
            'Return ONLY JSON {"task":string,"profile"?:string,"rationale"?:string}. profile must be a pool label exactly as listed.',
          ].filter(Boolean).join('\n\n'), 'thinker', { profile: roleProfiles.thinker ?? pool[0]?.profile });
          if (!thinker.completed) throw new Error(`Thinker job ${thinker.job.id} did not complete; no worker was started.`);
          let plan: { task: string; profile?: string };
          try { plan = parseStructured(thinker.answer) as { task: string; profile?: string }; }
          catch { throw new Error('Thinker returned invalid JSON; no worker was started.'); }
          if (validateResultSchema(plan, THINKER_SCHEMA) !== 'passed' || !plan.task.trim()) throw new Error('Thinker output failed its bounded schema; no worker was started.');
          const routed = plan.profile && poolLabels.some((p) => p.toLocaleLowerCase() === plan.profile!.trim().toLocaleLowerCase())
            ? pool.find((m) => m.profile.toLocaleLowerCase() === plan.profile!.trim().toLocaleLowerCase())!.profile : undefined;
          const workerProfile = roleProfiles.worker ?? routed ?? pool[(round - 1) % Math.max(pool.length, 1)]?.profile;

          const worker = await workerStage([
            plan.task,
            `Overall objective: ${input.prompt}`,
            gaps.length ? `Address these unresolved verifier gaps:\n${gaps.map((g) => `- ${g}`).join('\n')}` : '',
            'You are the WORKER. Cite file:line or command evidence for every claim. A security finding is a claim until a live check reproduces it — never report unverified claims as confirmed. Do not expand the task.',
          ].filter(Boolean).join('\n\n'), workerProfile, { artifacts: input.expectedArtifacts, checks: input.checks });
          lastWorker = worker;
          if (!worker.completed) throw new Error(`Worker job ${worker.job.id} did not complete; the round stopped before verification.`);
          acceptance = await checkStage(worker);

          // Independent verification: prefer a pool profile different from the worker's, and let
          // the verifier read the retained worker checkout when one exists.
          const verifierProfile = roleProfiles.verifier
            ?? pool.find((member) => member.profile !== workerProfile)?.profile ?? workerProfile;
          const workerArtifact = worker.data?.artifactIds?.[0];
          const verifierRoot = workerArtifact ? inspectWorkArtifact(ctx.workspaceRoot, workerArtifact).artifact.worktreePath : undefined;
          const verifier = await stage([
            `Independently verify this worker round against the objective: ${input.prompt}`,
            `Worker job ${worker.job.id}${workerProfile ? ` (profile ${workerProfile})` : ''} answered:\n${worker.answer.slice(0, 12_000)}`,
            `Recorded check evidence (the check truth): ${JSON.stringify(acceptance)}`,
            'Return ONLY JSON {"satisfied":boolean,"gaps":string[],"summary":string}.',
            'satisfied=true only when the round task is complete with cited evidence. Your verdict is an opinion and never overrides recorded check acceptance. List concrete gaps otherwise.',
          ].join('\n\n'), 'verifier', { profile: verifierProfile, workspaceRoot: verifierRoot });
          if (!verifier.completed) throw new Error(`Verifier job ${verifier.job.id} did not complete; the round remains unverified.`);
          let verdict: { satisfied: boolean; gaps?: string[]; summary: string };
          try { verdict = parseStructured(verifier.answer) as typeof verdict; }
          catch { throw new Error('Verifier returned invalid JSON; the round remains unverified.'); }
          if (validateResultSchema(verdict, VERIFIER_SCHEMA) !== 'passed') throw new Error('Verifier output failed its bounded schema; the round remains unverified.');
          gaps = verdict.gaps ?? []; lastSummary = verdict.summary;
          rounds.push({ round, thinkerJobId: thinker.job.id, workerJobId: worker.job.id, verifierJobId: verifier.job.id,
            workerProfile, satisfied: verdict.satisfied, gaps, acceptance });
          if (verdict.satisfied) { satisfied = true; break; }
        }

        // A worker launch that failed over and recovered is recorded evidence, not an incomplete
        // round: only stages on the final path must have completed.
        const failedOver = new Set(launchFailures.map((failure) => failure.jobId));
        const allCompleted = results.filter((result) => !failedOver.has(result.job.id)).every((result) => result.completed);
        const status = signal.aborted ? 'cancelled' : !allCompleted || acceptance.status === 'failed' || !satisfied ? 'partial' : 'completed';
        answer = lastWorker?.answer ?? '(no worker output)';
        if (lastSummary) answer += `\n\nVerifier: ${lastSummary}`;
        if (!satisfied && gaps.length) answer += `\nUnresolved gaps: ${gaps.join('; ')}`;
        answer += `\n\nAcceptance: ${acceptance.status}. ${acceptance.reasons.join(' ')}`;
        const used = results.filter((result) => result.completed).map((result) => `${result.role}:${result.job.input.profile ?? 'current'}`);
        answer += `\nRouting (full transparency): ${used.join(', ') || '(none)'}`;
        const artifactIds = [...new Set(results.flatMap((result) => result.data?.artifactIds ?? []))];
        store.recordAcceptance(id, acceptance);
        store.finishAttempt(id, ownership.ownerToken, { status, answer, artifactIds });
        const data: ConductorResult = { jobId: id, room, status, answer, rounds,
          roster: results.map((result) => ({ jobId: result.job.id, role: result.role, profile: result.job.profile ?? result.job.input.profile,
            provider: result.job.provider ?? result.data?.provider, model: result.job.model ?? result.data?.model })),
          jobIds: results.map((result) => result.job.id), artifactIds, acceptance, launchFailures,
          costConfidence: results.length > 0 && results.every((result) => result.job.attempts.at(-1)?.usage?.costConfidence === 'known') ? 'known' : 'unknown' };
        // `partial` is a legitimate bounded outcome (verifier gaps remain), not an error.
        return status === 'completed' || status === 'partial'
          ? ok('conductor', 'read', Date.now() - startedAt, answer, data)
          : { ...fail('conductor', 'read', Date.now() - startedAt, status, answer || 'Conductor stopped before completion'), data };
      } catch (error) {
        const cancelled = ctx.signal.aborted || controller.signal.reason === 'project workflow cancelled' || controller.signal.reason === 'workflow deadline';
        controller.abort('workflow stopped');
        answer = `${(error as Error).message}\n\nCompleted findings remain in room ${room} and jobs: ${results.map((result) => result.job.id).join(', ') || '(none)'}`;
        const status = cancelled ? 'cancelled' : 'failed';
        const artifactIds = results.flatMap((result) => result.data?.artifactIds ?? []);
        store.finishAttempt(id, ownership.ownerToken, { status, stopReason: cancelled ? 'interrupted' : 'workflow_failed', answer, artifactIds });
        return { ...fail('conductor', 'read', Date.now() - startedAt, status, answer),
          data: { jobId: id, room, status, answer, rounds,
            roster: results.map((result) => ({ jobId: result.job.id, role: result.role, profile: result.job.profile ?? result.job.input.profile,
              provider: result.job.provider ?? result.data?.provider, model: result.job.model ?? result.data?.model })),
            jobIds: results.map((result) => result.job.id), artifactIds, acceptance, launchFailures, costConfidence: 'unknown' } };
      } finally {
        clearTimeout(timer); clearInterval(heartbeat);
        ctx.parentBudget?.accrueSubagent({ inputTokens: budget.totalInputTokens, outputTokens: budget.totalOutputTokens, costUSD: budget.totalCostUSD });
        store.close();
      }
    },
  };
}
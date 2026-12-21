import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { JobStore } from '../src/state/jobStore.js';
import { makeConductorTool, conductorSchema, type ConductorPoolMember } from '../src/agent/conductor.js';
import { makeAcceptanceCheckTool } from '../src/tools/projectJobs.js';
import { makeRunShell } from '../src/tools/runShell.js';
import { createWorktree } from '../src/tools/worktree.js';
import { createWorkArtifact, finishWorkArtifact } from '../src/state/workArtifacts.js';
import type { AgentToolInput, AgentToolData } from '../src/tools/agentTool.js';
import type { Tool, ToolContext } from '../src/tools/types.js';
import { fail, ok } from '../src/tools/types.js';

const POOL: ConductorPoolMember[] = [
  { profile: 'Alpha', provider: 'mock', model: 'alpha-model' },
  { profile: 'Beta', provider: 'mock', model: 'beta-model' },
  { profile: 'Gamma', provider: 'mock', model: 'gamma-model' },
];
const listProfiles = (): ConductorPoolMember[] => POOL;
const ctxFor = (ws: string): ToolContext => ({ workspaceRoot: ws, signal: new AbortController().signal, dryRun: false, log: () => {} });

/** Scripted sub-agent fixture: answers by role, records every input, meters the shared budget. */
function fixtureAgent(
  ws: string,
  answers: Partial<Record<'explore' | 'general-purpose' | 'reviewer', (input: AgentToolInput, call: number, ctx: ToolContext) => string | Promise<string>>>,
  seen: AgentToolInput[] = [],
): Tool<AgentToolInput, AgentToolData> {
  let calls = 0;
  return { name: 'agent', description: 'fixture', risk: 'read', inputSchema: z.any(),
    async run(input, ctx) {
      assert.ok(ctx.parentBudget && ctx.rootBudget, 'every stage uses the shared budget');
      seen.push(input);
      const store = new JobStore(ws); const attempt = store.claimAttempt(input.job_id!);
      try {
        const role = (input.subagent_type ?? 'reviewer') as 'explore' | 'general-purpose' | 'reviewer';
        const answer = answers[role] ?? (() => 'fixture answer');
        const text = await answer(input, ++calls, ctx);
        const status = ctx.signal.aborted ? 'cancelled' : 'completed';
        ctx.parentBudget.accrueSubagent({ inputTokens: 5, outputTokens: 5, costUSD: 0.01 });
        store.finishAttempt(input.job_id!, attempt.ownerToken, { status, answer: text });
        return ok('agent', 'read', 0, text, { answer: text, taskId: attempt.id, jobId: input.job_id, status });
      } finally { store.close(); }
    } };
}

const thinkerPlan = (extra: Record<string, unknown> = {}): string => JSON.stringify({ task: 'inspect the auth path', ...extra });
const verifierVerdict = (satisfied: boolean, gaps: string[] = []): string => JSON.stringify({ satisfied, gaps, summary: satisfied ? 'evidence cited' : 'gaps remain' });

test('schema defaults bound the run', () => {
  const input = conductorSchema.parse({ prompt: 'fixture' });
  assert.equal(input.maxRounds, 2);
  assert.equal(input.deadlineSeconds, 600);
  assert.equal(input.maxTokens, 200_000);
});

test('one TRINITY round routes thinker/worker/verifier over the pool and records full provenance', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-'));
  try {
    const seen: AgentToolInput[] = [];
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, {
      explore: () => thinkerPlan(),
      'general-purpose': () => 'worker finding: src/auth.ts:42 missing expiry check',
      reviewer: () => verifierVerdict(true),
    }, seen) });
    const result = await tool.run(conductorSchema.parse({ prompt: 'hunt auth bugs' }), ctxFor(ws));
    assert.equal(result.ok, true, result.summary);
    const data = result.data!;
    assert.equal(data.status, 'completed');
    assert.equal(data.jobIds.length, 3);
    assert.deepEqual(data.roster.map((entry) => entry.role), ['thinker', 'worker', 'verifier']);
    // Round 1 rotation: thinker Alpha, worker Alpha, verifier prefers a DIFFERENT profile.
    assert.deepEqual(data.roster.map((entry) => entry.profile), ['Alpha', 'Alpha', 'Beta']);
    assert.deepEqual(seen.map((input) => input.subagent_type), ['explore', 'general-purpose', 'reviewer']);
    assert.equal(data.acceptance.status, 'unverified', 'a satisfied verdict without checks is still unverified');
    assert.match(data.answer, /Acceptance: unverified/);
    assert.match(data.answer, /Routing \(full transparency\)/);
    const store = new JobStore(ws);
    try {
      assert.equal(store.list().length, 4, 'parent + three stages persist');
      assert.equal(store.readMessages(data.room, 'lead').length, 3);
      assert.equal(store.get(data.jobId)!.status, 'completed');
      assert.ok(store.list().every((job) => job.status !== 'pending' && job.status !== 'running'));
    } finally { store.close(); }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('the thinker routes dynamically (case-insensitive label, fenced JSON) and the verifier stays independent', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-route-'));
  try {
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, {
      explore: () => '```json\n' + thinkerPlan({ profile: 'beta', rationale: 'stronger code model' }) + '\n```',
      'general-purpose': () => 'worker finding',
      reviewer: () => verifierVerdict(true),
    }) });
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture' }), ctxFor(ws));
    assert.equal(result.ok, true, result.summary);
    assert.deepEqual(result.data!.roster.map((entry) => entry.profile), ['Alpha', 'Beta', 'Alpha']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('an out-of-pool routing suggestion falls back to rotation, and roleProfiles pin roles', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-pin-'));
  try {
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, {
      explore: () => thinkerPlan({ profile: 'NotInPool' }),
      'general-purpose': () => 'worker finding',
      reviewer: () => verifierVerdict(true),
    }) });
    // Worker is deliberately NOT pinned: the invalid suggestion must fall back to pool rotation
    // (round 1 → Alpha), while thinker/verifier stay pinned to Beta.
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture', pool: ['Alpha', 'Beta'],
      roleProfiles: { thinker: 'Beta', verifier: 'Beta' } }), ctxFor(ws));
    assert.equal(result.ok, true, result.summary);
    assert.deepEqual(result.data!.roster.map((entry) => entry.profile), ['Beta', 'Alpha', 'Beta']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('invalid or schema-breaking thinker output stops before any worker starts', async () => {
  for (const bad of ['not JSON', '{"task":123}', '{"profile":"Alpha"}']) {
    const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-badplan-'));
    try {
      let calls = 0;
      const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, {
        explore: (_input, call) => { calls = call; return bad; },
      }) });
      const result = await tool.run(conductorSchema.parse({ prompt: 'fixture' }), ctxFor(ws));
      assert.equal(result.ok, false);
      assert.equal(calls, 1, 'no worker or verifier may start after an invalid plan');
      assert.equal(result.data!.jobIds.length, 1);
      assert.equal(result.data!.acceptance.status, 'unverified');
    } finally { rmSync(ws, { recursive: true, force: true }); }
  }
});

test('verifier gaps drive a second bounded round and reach the next thinker/worker prompts', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-gaps-'));
  try {
    const seen: AgentToolInput[] = [];
    let verdicts = 0;
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, {
      explore: () => thinkerPlan(),
      'general-purpose': () => 'worker finding',
      reviewer: () => verifierVerdict(++verdicts === 2, verdicts === 1 ? ['missing expiry-check evidence'] : []),
    }, seen) });
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture', maxRounds: 2 }), ctxFor(ws));
    assert.equal(result.ok, true, result.summary);
    const data = result.data!;
    assert.equal(data.rounds.length, 2);
    assert.equal(data.rounds[0]!.satisfied, false);
    assert.equal(data.rounds[1]!.satisfied, true);
    assert.equal(data.jobIds.length, 6);
    assert.equal(data.status, 'completed');
    assert.match(seen[3]!.prompt, /missing expiry-check evidence/, 'round-2 thinker sees the gaps');
    assert.match(seen[4]!.prompt, /missing expiry-check evidence/, 'round-2 worker is told to address the gaps');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('unsatisfied rounds stop as partial at maxRounds, never as a false success', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-partial-'));
  try {
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, {
      explore: () => thinkerPlan(),
      'general-purpose': () => 'worker finding',
      reviewer: () => verifierVerdict(false, ['still missing evidence']),
    }) });
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture', maxRounds: 1 }), ctxFor(ws));
    assert.equal(result.data!.status, 'partial');
    assert.match(result.data!.answer, /Unresolved gaps: still missing evidence/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('model/endpoint worker failures fail over to the next pool profile; operator denials never reroute', async () => {
  for (const [code, expectFailover] of [['profile_failed', true], ['permission_denied', false]] as const) {
    const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-failover-'));
    try {
      let workerCalls = 0;
      const agent: Tool<AgentToolInput, AgentToolData> = { name: 'agent', description: 'fixture', risk: 'read', inputSchema: z.any(),
        async run(input, ctx) {
          if (input.subagent_type === 'explore') {
            const store = new JobStore(ws); const attempt = store.claimAttempt(input.job_id!);
            const text = thinkerPlan({ profile: 'Alpha' });
            ctx.parentBudget?.accrueSubagent({ inputTokens: 1, outputTokens: 1, costUSD: 0 });
            store.finishAttempt(input.job_id!, attempt.ownerToken, { status: 'completed', answer: text }); store.close();
            return ok('agent', 'read', 0, text, { answer: text, taskId: attempt.id, jobId: input.job_id, status: 'completed' });
          }
          if (input.subagent_type === 'general-purpose') {
            workerCalls++;
            if (workerCalls === 1) return fail('agent', 'read', 0, code, `fixture ${code}`);
            const store = new JobStore(ws); const attempt = store.claimAttempt(input.job_id!);
            ctx.parentBudget?.accrueSubagent({ inputTokens: 1, outputTokens: 1, costUSD: 0 });
            store.finishAttempt(input.job_id!, attempt.ownerToken, { status: 'completed', answer: 'recovered finding' }); store.close();
            return ok('agent', 'read', 0, 'recovered finding', { answer: 'recovered finding', taskId: attempt.id, jobId: input.job_id, status: 'completed' });
          }
          const store = new JobStore(ws); const attempt = store.claimAttempt(input.job_id!);
          const text = verifierVerdict(true);
          ctx.parentBudget?.accrueSubagent({ inputTokens: 1, outputTokens: 1, costUSD: 0 });
          store.finishAttempt(input.job_id!, attempt.ownerToken, { status: 'completed', answer: text }); store.close();
          return ok('agent', 'read', 0, text, { answer: text, taskId: attempt.id, jobId: input.job_id, status: 'completed' });
        } };
      const tool = makeConductorTool({ listProfiles, agentTool: agent });
      const result = await tool.run(conductorSchema.parse({ prompt: 'fixture' }), ctxFor(ws));
      const data = result.data!;
      if (expectFailover) {
        assert.equal(result.ok, true, result.summary);
        assert.equal(workerCalls, 2);
        assert.equal(data.launchFailures.length, 1);
        assert.equal(data.launchFailures[0]!.profile, 'Alpha');
        assert.ok(data.roster.some((entry) => entry.role === 'worker' && entry.profile === 'Beta'), 'the retry ran on the next pool profile');
        assert.equal(data.status, 'completed');
      } else {
        assert.equal(result.ok, false);
        assert.equal(workerCalls, 1, 'a denial must not be rerouted to another endpoint');
        assert.equal(data.launchFailures.length, 0);
        assert.equal(data.jobIds.length, 2, 'thinker + denied worker only');
      }
      const store = new JobStore(ws);
      try { assert.ok(store.list().every((job) => job.status !== 'pending' && job.status !== 'running')); }
      finally { store.close(); }
    } finally { rmSync(ws, { recursive: true, force: true }); }
  }
});

test('unknown pool labels and out-of-pool role pins fail closed before any durable state or spend', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-pool-'));
  try {
    let calls = 0;
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, { explore: (_i, call) => { calls = call; return thinkerPlan(); } }) });
    await assert.rejects(tool.run(conductorSchema.parse({ prompt: 'fixture', pool: ['ghost'] }), ctxFor(ws)), /not an enabled configured preset/);
    await assert.rejects(tool.run(conductorSchema.parse({ prompt: 'fixture', pool: ['Alpha'], roleProfiles: { worker: 'Beta' } }), ctxFor(ws)), /outside the authorized pool/);
    assert.equal(calls, 0);
    const store = new JobStore(ws);
    try { assert.equal(store.list().length, 0, 'validation failure leaves no parent job behind'); }
    finally { store.close(); }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('token exhaustion stops before the next stage and records the partial evidence', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-budget-'));
  try {
    let calls = 0;
    const tool = makeConductorTool({ listProfiles, agentTool: fixtureAgent(ws, { explore: (_i, call) => { calls = call; return thinkerPlan(); } }) });
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture', maxTokens: 10 }), ctxFor(ws));
    assert.equal(result.ok, false);
    assert.equal(calls, 1, 'no worker may start after the budget is exhausted');
    assert.match(result.summary, /budget exhausted/);
    assert.equal(result.data!.jobIds.length, 1);
    const store = new JobStore(ws);
    try {
      assert.equal(store.get(result.data!.jobId)!.status, 'failed');
      assert.ok(store.list().every((job) => job.status !== 'pending' && job.status !== 'running'));
    } finally { store.close(); }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('single-model mode runs every role on the current model when no profiles are configured', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-single-'));
  try {
    const tool = makeConductorTool({ agentTool: fixtureAgent(ws, {
      explore: () => thinkerPlan(),
      'general-purpose': () => 'worker finding',
      reviewer: () => verifierVerdict(true),
    }) });
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture' }), ctxFor(ws));
    assert.equal(result.ok, true, result.summary);
    assert.equal(result.data!.status, 'completed');
    assert.ok(result.data!.roster.every((entry) => entry.profile === undefined));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('a satisfied verifier never overrides failed live checks: the run stays partial', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'shadow-conductor-checks-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: ws });
    writeFileSync(join(ws, 'check.cjs'), 'process.exit(0);\n');
    execFileSync('git', ['add', 'check.cjs'], { cwd: ws });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'], { cwd: ws });
    const command = process.platform === 'win32' ? 'node check.cjs; exit $LASTEXITCODE' : 'node check.cjs';
    const seen: AgentToolInput[] = [];
    let worktreePath = '';
    const agent: Tool<AgentToolInput, AgentToolData> = { name: 'agent', description: 'fixture', risk: 'read', inputSchema: z.any(),
      async run(input, ctx) {
        seen.push(input);
        const store = new JobStore(ws); const attempt = store.claimAttempt(input.job_id!);
        try {
          ctx.parentBudget?.accrueSubagent({ inputTokens: 1, outputTokens: 1, costUSD: 0 });
          if (input.subagent_type === 'general-purpose') {
            const wt = createWorktree(ws, 'conductor-worker'); worktreePath = wt.path;
            const artifact = createWorkArtifact(ws, attempt.id, wt);
            writeFileSync(join(wt.path, 'check.cjs'), 'process.exit(7);\n');
            finishWorkArtifact(ws, artifact.id, { status: 'completed' });
            const text = 'worker claims the fix is verified';
            store.finishAttempt(input.job_id!, attempt.ownerToken, { status: 'completed', answer: text, artifactIds: [artifact.id] });
            return ok('agent', 'read', 0, text, { answer: text, taskId: attempt.id, jobId: input.job_id, status: 'completed', artifactIds: [artifact.id] });
          }
          if (input.subagent_type === 'reviewer') {
            assert.equal(ctx.workspaceRoot, worktreePath, 'the verifier reads the retained worker checkout');
            const text = verifierVerdict(true);
            store.finishAttempt(input.job_id!, attempt.ownerToken, { status: 'completed', answer: text });
            return ok('agent', 'read', 0, text, { answer: text, taskId: attempt.id, jobId: input.job_id, status: 'completed' });
          }
          const text = thinkerPlan();
          store.finishAttempt(input.job_id!, attempt.ownerToken, { status: 'completed', answer: text });
          return ok('agent', 'read', 0, text, { answer: text, taskId: attempt.id, jobId: input.job_id, status: 'completed' });
        } finally { store.close(); }
      } };
    const checkTool = makeAcceptanceCheckTool(makeRunShell({ sandbox: 'off' }));
    let checked = 0;
    const tool = makeConductorTool({ listProfiles, agentTool: agent, runCheck: async (input, ctx) => { checked++; return checkTool.run(input, ctx); } });
    const result = await tool.run(conductorSchema.parse({ prompt: 'fixture', checks: [command] }), ctxFor(ws));
    const data = result.data!;
    assert.equal(checked, 1);
    assert.equal(seen.find((input) => input.subagent_type === 'general-purpose')!.isolation, 'worktree', 'declared checks require retained worker output');
    assert.equal(data.acceptance.status, 'failed');
    assert.equal(data.rounds[0]!.satisfied, true, 'the verifier opinion is recorded…');
    assert.equal(data.status, 'partial', '…but failed checks keep the run partial');
    assert.match(data.answer, /Acceptance: failed/);
    const store = new JobStore(ws);
    try { assert.equal(store.get(data.jobId)!.acceptance.status, 'failed'); }
    finally { store.close(); }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
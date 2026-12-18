import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeAgentTool } from '../src/tools/agentTool.js';
import { JobStore } from '../src/state/jobStore.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { registerBuiltinTools } from '../src/tools/index.js';
import { ScriptedApprovalGate } from '../src/agent/approval.js';
import { Budget } from '../src/agent/budget.js';
import { Context } from '../src/agent/context.js';
import { EventBus } from '../src/agent/events.js';
import type { LoopDeps } from '../src/agent/loop.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import type { ToolContext } from '../src/tools/types.js';
import { evaluateAcceptance } from '../src/agent/acceptance.js';
import { writeFileSync } from 'node:fs';

const PRICE = { fixture: { input: 1, output: 1 } };

function providerWith(answer: string, capture?: (request: CompletionRequest) => void): Provider {
  return {
    name: 'fixture', estimateTokens: () => 1,
    async *send(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      capture?.(request);
      yield { type: 'text', delta: answer };
      yield { type: 'usage', inputTokens: 10, outputTokens: 5 };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
}

function harness(workspaceRoot: string, provider: Provider) {
  const registry = new ToolRegistry();
  registerBuiltinTools(registry);
  const makeLoopDeps = (): LoopDeps => ({
    provider, registry, gate: new ScriptedApprovalGate([], 'approve'), bus: new EventBus(),
    budget: new Budget({ maxIterations: 3 }, 'fixture', PRICE, Date.now()),
    context: new Context({ contextBudget: 100_000, triggerRatio: 0.75, keepLastTurns: 2 }),
    signal: new AbortController().signal, model: 'fixture', system: 'lead system', maxOutputTokens: 1024,
    workspaceRoot, dryRun: false, maxToolResultChars: 4000, contextBudget: 100_000,
  });
  const tool = makeAgentTool({ makeLoopDeps, getAutonomy: () => 'full', contextBudget: 100_000, triggerRatio: 0.75, keepLastTurns: 2, maxIterations: 3, priceTable: PRICE });
  const ctx: ToolContext = { workspaceRoot, signal: new AbortController().signal, log: () => {}, dryRun: false };
  return { tool, ctx };
}

test('generic delegation without acceptance criteria stays unverified but persists a structured completion', async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'worker-generic-'));
  try {
    const h = harness(workspaceRoot, providerWith('ordinary answer'));
    const result = await h.tool.run({ prompt: 'exact generic goal' }, h.ctx);
    assert.equal(result.ok, true);
    const store = new JobStore(workspaceRoot);
    const job = store.get(result.data!.jobId!)!;
    assert.equal(job.acceptance.status, 'unverified');
    const completion = job.attempts[0]?.completion;
    assert.equal(completion?.goal, 'exact generic goal');
    assert.equal(completion?.executionStatus, 'completed');
    assert.deepEqual(completion?.criteria, []);
    assert.equal(completion?.summary, 'ordinary answer');
    assert.equal(completion?.jobId, job.id);
    assert.equal(completion?.attemptId, job.attempts[0]?.id);
    store.close();
  } finally { rmSync(workspaceRoot, { recursive: true, force: true }); }
});

test('worker-reported met is retained as a claim, never as lead-verified acceptance', async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'worker-claim-'));
  try {
    const report = '<worker-completion>{"criteria":[{"text":"artifact:missing.txt","workerReportedStatus":"met","evidenceRefs":["worker says so"]}],"summary":"claimed complete","openQuestions":[]}</worker-completion>';
    const h = harness(workspaceRoot, providerWith(`answer\n${report}`));
    const result = await h.tool.run({ prompt: 'produce missing output', acceptance: { artifacts: ['missing.txt'] } }, h.ctx);
    const store = new JobStore(workspaceRoot);
    const job = store.get(result.data!.jobId!)!;
    const completion = job.attempts[0]?.completion;
    assert.equal(completion?.criteria[0]?.workerReportedStatus, 'met');
    assert.deepEqual(completion?.criteria[0]?.evidenceRefs, ['worker says so']);
    assert.notEqual(job.acceptance.status, 'passed', 'the worker cannot accept its own claim');
    assert.equal(job.acceptance.status, 'failed');
    assert.equal(completion?.summary, 'claimed complete');
    store.close();
  } finally { rmSync(workspaceRoot, { recursive: true, force: true }); }
});

test('worker brief contains scoped operator continuity and acceptance, not unrelated constraints', async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'worker-brief-'));
  try {
    const { ConstraintStore } = await import('../src/state/constraintStore.js');
    const constraints = new ConstraintStore(workspaceRoot);
    constraints.pin({ text: 'Operator workspace directive', scope: { type: 'workspace' }, source: { messageHash: 'b'.repeat(64) } });
    constraints.pin({ text: 'Unrelated job directive', scope: { type: 'job', id: 'another-job' }, source: { messageHash: 'b'.repeat(64) } });
    let system = '';
    const h = harness(workspaceRoot, providerWith('done', (request) => { system = request.system ?? ''; }));
    await h.tool.run({ prompt: 'brief goal', acceptance: { checks: ['npm test'] } }, h.ctx);
    assert.match(system, /Operator workspace directive/);
    assert.match(system, /npm test/);
    assert.doesNotMatch(system, /Unrelated job directive/);
  } finally { rmSync(workspaceRoot, { recursive: true, force: true }); }
});

test('partial execution cannot become accepted even when the declared artifact exists', () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'worker-partial-'));
  try {
    writeFileSync(join(workspaceRoot, 'present.txt'), 'output');
    const acceptance = evaluateAcceptance(workspaceRoot, { artifacts: ['present.txt'] }, { executionStatus: 'partial' });
    assert.equal(acceptance.status, 'unverified');
    assert.ok(acceptance.reasons.some((reason) => reason.includes('partial')));
  } finally { rmSync(workspaceRoot, { recursive: true, force: true }); }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachBgAgentDelivery } from '../src/agent/busListeners.js';
import { Budget } from '../src/agent/budget.js';
import { ScriptedApprovalGate } from '../src/agent/approval.js';
import { Context } from '../src/agent/context.js';
import { EventBus } from '../src/agent/events.js';
import { JobStore } from '../src/state/jobStore.js';
import { SessionLog } from '../src/state/session.js';
import { serializeContext, hydrateContext } from '../src/state/snapshot.js';
import { MockProvider } from '../src/provider/mock.js';
import { makeAgentTool } from '../src/tools/agentTool.js';
import { ToolRegistry } from '../src/tools/registry.js';

function context() {
  return new Context({ contextBudget: 100_000, triggerRatio: 0.75, keepLastTurns: 2 });
}

function durable(ws: string, ctx: Context, log: SessionLog, bus = new EventBus(), autoAcknowledge = true) {
  return attachBgAgentDelivery(bus, ctx, undefined, {
    workspaceRoot: ws,
    sessionId: SessionLog.sessionIdFromPath(log.path),
    sessionLog: log,
    autoAcknowledge,
  });
}

test('completion persisted before exit is injected once after restart', () => {
  const ws = mkdtempSync(join(tmpdir(), 'delivery-restart-'));
  const log = SessionLog.open(ws);
  try {
    const bus = new EventBus();
    const first = durable(ws, context(), log, bus);
    bus.emit({ type: 'task_notification', taskId: 'attempt-one', answer: 'finished', status: 'completed' });
    assert.equal(first.size(), 1);
    const store = new JobStore(ws);
    assert.equal(store.readMessages(`completion:${SessionLog.sessionIdFromPath(log.path)}`, 'lead', { unread: true }).length, 1);
    store.close();

    const restored = durable(ws, context(), log);
    const injected = restored.drain();
    assert.equal(injected.length, 1);
    assert.match(injected[0]!, /notification_id="attempt-one"/);
    assert.match(injected[0]!, /finished/);
    restored.acknowledge?.();
    const restartedBus = new EventBus();
    const restarted = durable(ws, context(), log, restartedBus);
    restartedBus.emit({ type: 'task_notification', taskId: 'attempt-one', answer: 'finished', status: 'completed' });
    assert.equal(restarted.drain().length, 0, 'a replayed live event does not revive a delivered result');
  } finally { log.close(); rmSync(ws, { recursive: true, force: true }); }
});

test('only background attempts commit a recoverable notification, even before the live event', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'delivery-atomic-'));
  const owner = SessionLog.open(ws);
  const fresh = SessionLog.open(ws);
  const resumed = SessionLog.open(ws);
  try {
    // No delivery listener during execution simulates losing the live bus event at exit.
    const bus = new EventBus();
    const provider = new MockProvider(['foreground', 'background'].map((delta) => [
      { type: 'text' as const, delta }, { type: 'done' as const, stopReason: 'end_turn' as const },
    ]));
    const tool = makeAgentTool({
      makeLoopDeps: () => ({
        bus, provider, sessionLog: owner, context: context(), registry: new ToolRegistry(),
        gate: new ScriptedApprovalGate([], 'approve'), budget: new Budget({ maxIterations: 2 }, 'mock', {}, Date.now()),
        signal: new AbortController().signal, model: 'mock', system: 'test', maxOutputTokens: 256,
        workspaceRoot: ws, dryRun: false, maxToolResultChars: 1000, contextBudget: 100_000,
      }),
      getAutonomy: () => 'auto-read', priceTable: {}, maxIterations: 2,
      contextBudget: 100_000, triggerRatio: 0.75, keepLastTurns: 2,
    });
    const input = { workspaceRoot: ws, signal: new AbortController().signal, log: () => {}, dryRun: false };
    const sync = await tool.run({ prompt: 'synchronous' }, input);
    assert.ok(sync.ok, sync.summary);
    const notified = new Promise<void>((resolve) => bus.on((event) => {
      if (event.type === 'task_notification') resolve();
    }));
    const asyncResult = await tool.run({ prompt: 'asynchronous', run_in_background: true }, input);
    assert.ok(asyncResult.ok, asyncResult.summary);
    await notified;
    assert.deepEqual(durable(ws, context(), fresh).drain(), [], 'a fresh process has no owned completions');
    resumed.record({ kind: 'resumed_from', sessionId: SessionLog.sessionIdFromPath(owner.path), path: owner.path });
    const restored = durable(ws, context(), resumed);
    const reports = restored.drain();
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /background/);
    assert.doesNotMatch(reports[0]!, /foreground/);
    restored.acknowledge?.();
    assert.deepEqual(durable(ws, context(), owner).drain(), [], 'resume acknowledged the original room');
    assert.deepEqual(durable(ws, context(), fresh).drain(), [], 'acknowledged jobs never replay');
  } finally { owner.close(); fresh.close(); resumed.close(); rmSync(ws, { recursive: true, force: true }); }
});

test('switching sessions isolates unread, unacknowledged and late completions, including wakes', () => {
  const ws = mkdtempSync(join(tmpdir(), 'delivery-switch-'));
  const owner = SessionLog.open(ws);
  const fresh = SessionLog.open(ws);
  try {
    const bus = new EventBus();
    let log = owner;
    const getSession = () => ({ sessionId: SessionLog.sessionIdFromPath(log.path), sessionLog: log });
    const recipientSessionId = getSession().sessionId;
    let wakes = 0;
    const pending = attachBgAgentDelivery(bus, context(), () => { wakes++; return true; },
      { workspaceRoot: ws, ...getSession(), getSession });
    bus.emit({ type: 'task_notification', taskId: 'unacknowledged', answer: 'first' });
    assert.equal(pending.drain().length, 1);
    bus.emit({ type: 'task_notification', taskId: 'unread', answer: 'second' });
    log = fresh;
    pending.acknowledge?.();
    bus.emit({ type: 'task_notification', taskId: 'late', answer: 'third', recipientSessionId });
    assert.equal(wakes, 2, 'a late notification must not wake the new conversation');
    assert.equal(pending.size(), 0);
    assert.deepEqual(pending.drain(), []);
    bus.emit({ type: 'task_notification', taskId: 'current', answer: 'new conversation' });
    assert.equal(wakes, 3);
    const current = pending.drain();
    assert.equal(current.length, 1);
    assert.match(current[0]!, /new conversation/);
    pending.acknowledge?.();
    log = owner;
    assert.equal(pending.size(), 3);
    const original = pending.drain();
    assert.equal(original.length, 3);
    assert.match(original[2]!, /third/);
  } finally { owner.close(); fresh.close(); rmSync(ws, { recursive: true, force: true }); }
});

test('snapshot-before-ack crash deduplicates by notification id after resume', () => {
  const ws = mkdtempSync(join(tmpdir(), 'delivery-dedup-'));
  const log = SessionLog.open(ws);
  try {
    const bus = new EventBus();
    const ctx = context();
    const first = durable(ws, ctx, log, bus, false);
    bus.emit({ type: 'task_notification', taskId: 'attempt-dedup', answer: 'one report', status: 'completed' });
    const [text] = first.drain();
    ctx.append({ role: 'user', content: [{ type: 'text', text: text! }] });
    log.recordSnapshot(ctx, 1); // durable context contains the id, cursor intentionally not advanced
    const snapshot = serializeContext(ctx);
    const resumedContext = hydrateContext(snapshot, { contextBudget: 100_000, triggerRatio: 0.75, keepLastTurns: 2 });
    const resumed = durable(ws, resumedContext, log);
    assert.deepEqual(resumed.drain(), [], 'the persisted context id suppresses a second injection');
    assert.equal(durable(ws, context(), log).drain().length, 0, 'the duplicate was safely acknowledged');
  } finally { log.close(); rmSync(ws, { recursive: true, force: true }); }
});

test('duplicate terminal wakeups and interrupted reports are delivered once', () => {
  const ws = mkdtempSync(join(tmpdir(), 'delivery-duplicate-'));
  const log = SessionLog.open(ws);
  try {
    const bus = new EventBus();
    const pending = durable(ws, context(), log, bus);
    bus.emit({ type: 'task_notification', taskId: 'attempt-interrupted', answer: 'owner exited', status: 'interrupted' });
    bus.emit({ type: 'task_notification', taskId: 'attempt-interrupted', answer: 'owner exited', status: 'interrupted' });
    assert.equal(pending.size(), 1);
    const injected = pending.drain();
    assert.equal(injected.length, 1);
    assert.match(injected[0]!, /status="interrupted"/);
    pending.acknowledge?.();
    assert.equal(pending.drain().length, 0);
  } finally { log.close(); rmSync(ws, { recursive: true, force: true }); }
});

test('durable persistence failure is visible and falls back to the existing bounded buffer', () => {
  const ws = mkdtempSync(join(tmpdir(), 'delivery-error-'));
  const log = SessionLog.open(ws);
  try {
    const original = JobStore.prototype.postMessage;
    JobStore.prototype.postMessage = () => { throw new Error('injected persistence failure'); };
    try {
      const bus = new EventBus();
      const findings: string[] = [];
      bus.on((event) => { if (event.type === 'finding') findings.push(event.body); });
      const pending = durable(ws, context(), log, bus);
      bus.emit({ type: 'task_notification', taskId: 'attempt-error', answer: 'still delivered', status: 'failed' });
      assert.equal(pending.size(), 1);
      assert.ok(findings.some((body) => body.includes('injected persistence failure')));
      assert.match(pending.drain()[0]!, /still delivered/);
    } finally { JobStore.prototype.postMessage = original; }
  } finally { log.close(); rmSync(ws, { recursive: true, force: true }); }
});

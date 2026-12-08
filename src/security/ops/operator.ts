/**
 * `/ops` — the OPERATOR control surface (plan §9), shared by both renderers. Fully sync
 * (node:sqlite DatabaseSync, JobStore, EngagementStore are all sync) so it fits the Ink
 * slash switch and the Snowfall command switch without async plumbing.
 *
 * Operator origin is real here: this path is typed by the human at the terminal, never
 * reachable from a model tool call. `prove` is the ONLY sanctioned operator attestation —
 * it requires a non-empty trimmed reason, recorded in the goal patch (graph.ts attestGoal
 * override branch). Lifecycle transitions reuse the SAME engagement authorization predicate
 * as ops_dispatch (exported, never duplicated — drift on a security predicate is a bug).
 *
 * Handles: existence-checked lazy OpsGraph via the session OpsRuntime when provided (no DB
 * creation from a UI path — review R5), otherwise a direct open for tests. Every error is
 * pushed as a red line; nothing throws into the render loop.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { OpsGraph } from './graph.js';
import { OPS_DB_PATH, OpsError } from './types.js';
import type { IntentNode } from './types.js';
import { opsHudLine } from './feed.js';
import { JobStore } from '../../state/jobStore.js';
import { EvidenceStore } from '../evidence.js';
import { readEngagement, engagementProblem } from '../../tools/opsDispatch.js';
import type { OpsToolDeps } from '../../tools/opsTools.js';
import {
  buildPresetAuth,
  clearEngagementAuth,
  ENGAGEMENT_PRESETS,
  normalizeScopeRule,
  readEngagementAuth,
  renderEngagementAuthSummary,
  validateAuthHeader,
  writeEngagementAuth,
  type OperatorEngagementAuth,
} from '../engagementAuth.js';

export interface OpsCommandIo {
  workspace: string;
  /** MUST be the lead's session id (SessionLog.sessionIdFromPath at call time) so the
   *  advisory dispatcher lock matches claim_and_spawn — review R6. */
  sessionId: string;
  pushLine: (text: string, opts?: { error?: boolean; system?: boolean }) => void;
  /** Session-lived handle pool when available; omitted in tests. */
  deps?: OpsToolDeps;
}

const USAGE =
  'Usage: /ops [status] · scope [preset|add|remove|exclude|network|local|note|clear] · auth [list|set|clear] · graph · pause · resume · stop <intentId> · recover · prove <goalId> --reason <text> · complete · abort';

/** Open a read/write graph for one command; returns undefined (with a pushed note) when
 *  the DB does not exist yet — a UI path must never CREATE the ops store. */
function openExisting(io: OpsCommandIo): { g: OpsGraph; release: () => void } | undefined {
  if (!existsSync(join(io.workspace, OPS_DB_PATH))) {
    io.pushLine('No ops run yet. Start one with the ops_dispatch tool (start_run) from the lead.', { system: true });
    return undefined;
  }
  if (io.deps) {
    return { g: io.deps.graph(io.workspace), release: () => io.deps!.release(io.workspace) };
  }
  // Direct open (tests / no session runtime): fresh ledger reader per handle, same pattern
  // as OpsRuntime.findingStatusReader — the operator path never pins stale finding status.
  const g = new OpsGraph(io.workspace, {
    findingStatus: (ledgerId) => {
      const ev = new EvidenceStore(io.workspace);
      try {
        return ev.get(ledgerId).status;
      } finally {
        ev.close();
      }
    },
  });
  return { g, release: () => g.close() };
}

/** Latest run (any status) — status/graph should still work on a paused or finished run. */
function latestRun(g: OpsGraph): ReturnType<OpsGraph['activeRun']> {
  return g.activeRun() ?? g.listRuns().sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

function ensureBaseAuth(workspace: string): OperatorEngagementAuth {
  return readEngagementAuth(workspace) ?? {
    version: 1,
    preset: 'custom',
    targets: [workspace.replace(/\/+$/, '') || '/'],
    exclude: [],
    allowNetwork: true,
    allowLocalTargets: true,
    headers: {},
    updatedAt: new Date().toISOString(),
  };
}

function handleScopeSubcommand(rest: string[], io: OpsCommandIo): void {
  const action = (rest[0] ?? 'show').toLowerCase();
  const args = rest.slice(1);
  if (action === 'show' || action === 'status') {
    for (const line of renderEngagementAuthSummary(readEngagementAuth(io.workspace))) {
      io.pushLine(line, { system: true });
    }
    return;
  }
  if (action === 'preset') {
    const raw = (args[0] ?? '').toLowerCase();
    const validPresets = ENGAGEMENT_PRESETS.filter((p) => p !== 'custom');
    if (!validPresets.includes(raw as (typeof validPresets)[number])) {
      io.pushLine(`Usage: /ops scope preset <${validPresets.join('|')}>`, { error: true });
      return;
    }
    const existing = readEngagementAuth(io.workspace);
    const next = buildPresetAuth(raw as Exclude<OperatorEngagementAuth['preset'], 'custom'>, io.workspace);
    if (existing && Object.keys(existing.headers).length > 0) next.headers = { ...existing.headers };
    writeEngagementAuth(io.workspace, next);
    for (const line of renderEngagementAuthSummary(next)) io.pushLine(line, { system: true });
    return;
  }
  if (action === 'add' || action === 'exclude') {
    if (args.length === 0) {
      io.pushLine(`Usage: /ops scope ${action} <target...> (host, host:port, http(s)://origin[/path], *.domain, IP/CIDR, or /path)`, { error: true });
      return;
    }
    const cur = ensureBaseAuth(io.workspace);
    const added: string[] = [];
    const rejected: string[] = [];
    const list = action === 'add' ? cur.targets : cur.exclude;
    for (const raw of args) {
      const norm = normalizeScopeRule(raw);
      if (!norm) { rejected.push(raw); continue; }
      if (!list.includes(norm)) { list.push(norm); added.push(norm); }
    }
    if (rejected.length) {
      io.pushLine(`Rejected invalid/blocked target(s): ${rejected.join(', ')}`, { error: true });
    }
    if (added.length) {
      writeEngagementAuth(io.workspace, cur);
      io.pushLine(`${action === 'add' ? 'Authorized' : 'Excluded'}: ${added.join(', ')}`, { system: true });
    } else if (!rejected.length) {
      io.pushLine(`Already present in ${action === 'add' ? 'targets' : 'exclude'}.`, { system: true });
    }
    return;
  }
  if (action === 'remove' || action === 'rm' || action === 'unexclude') {
    if (args.length === 0) {
      io.pushLine(`Usage: /ops scope ${action} <target...>`, { error: true });
      return;
    }
    const cur = readEngagementAuth(io.workspace);
    if (!cur) { io.pushLine('No engagement scope configured.', { system: true }); return; }
    const normArgs = new Set(args.map((a) => normalizeScopeRule(a) ?? a.trim()));
    const key = action === 'unexclude' ? 'exclude' : 'targets';
    const before = cur[key].length;
    cur[key] = cur[key].filter((t) => !normArgs.has(t));
    writeEngagementAuth(io.workspace, cur);
    io.pushLine(`Removed ${before - cur[key].length} entry(s) from ${key}.`, { system: true });
    return;
  }
  if (action === 'network' || action === 'local') {
    const val = (args[0] ?? '').toLowerCase();
    if (val !== 'on' && val !== 'off') {
      io.pushLine(`Usage: /ops scope ${action} <on|off>`, { error: true });
      return;
    }
    const cur = ensureBaseAuth(io.workspace);
    if (action === 'network') cur.allowNetwork = val === 'on';
    else cur.allowLocalTargets = val === 'on';
    writeEngagementAuth(io.workspace, cur);
    io.pushLine(`Engagement scope ${action} → ${val}.`, { system: true });
    return;
  }
  if (action === 'note') {
    const text = args.join(' ').trim();
    const cur = ensureBaseAuth(io.workspace);
    cur.notes = text || undefined;
    writeEngagementAuth(io.workspace, cur);
    io.pushLine(text ? `Engagement note updated.` : 'Engagement note cleared.', { system: true });
    return;
  }
  if (action === 'clear' || action === 'reset') {
    const removed = clearEngagementAuth(io.workspace);
    io.pushLine(removed ? 'Cleared workspace engagement scope and auth headers.' : 'No engagement scope was configured.', { system: true });
    return;
  }
  io.pushLine('Usage: /ops scope [show|preset <name>|add <target...>|remove <target...>|exclude <target...>|unexclude <target...>|network <on|off>|local <on|off>|note <text>|clear]', { error: true });
}

function handleAuthSubcommand(rest: string[], io: OpsCommandIo): void {
  const action = (rest[0] ?? 'list').toLowerCase();
  if (action === 'list' || action === 'show') {
    const cur = readEngagementAuth(io.workspace);
    const names = cur ? Object.keys(cur.headers) : [];
    if (!names.length) {
      io.pushLine('No engagement auth headers configured. Add one with: /ops auth set <Header-Name> <value>', { system: true });
      return;
    }
    io.pushLine(`Configured engagement auth headers (values masked, attached only to in-scope http_probe requests): ${names.join(', ')}`, { system: true });
    return;
  }
  if (action === 'set') {
    const headerName = rest[1] ?? '';
    const headerValue = rest.slice(2).join(' ');
    if (!headerName || !headerValue) {
      io.pushLine('Usage: /ops auth set <Header-Name> <value>  (e.g. /ops auth set Authorization Bearer <token>)', { error: true });
      return;
    }
    const v = validateAuthHeader(headerName, headerValue);
    if (!v.ok) { io.pushLine(v.reason, { error: true }); return; }
    const cur = ensureBaseAuth(io.workspace);
    cur.headers[v.name] = v.value;
    writeEngagementAuth(io.workspace, cur);
    // NEVER echo the raw secret back to the transcript.
    io.pushLine(`Saved engagement auth header "${v.name}" (${v.value.length} chars, 0600, masked). Attached automatically on in-scope http_probe calls.`, { system: true });
    return;
  }
  if (action === 'clear' || action === 'remove' || action === 'rm') {
    const cur = readEngagementAuth(io.workspace);
    if (!cur || Object.keys(cur.headers).length === 0) {
      io.pushLine('No engagement auth headers to clear.', { system: true });
      return;
    }
    const target = rest[1];
    if (target) {
      if (!(target in cur.headers)) {
        io.pushLine(`No engagement auth header named "${target}".`, { error: true });
        return;
      }
      delete cur.headers[target];
      writeEngagementAuth(io.workspace, cur);
      io.pushLine(`Removed engagement auth header "${target}".`, { system: true });
      return;
    }
    cur.headers = {};
    writeEngagementAuth(io.workspace, cur);
    io.pushLine('Cleared all engagement auth headers.', { system: true });
    return;
  }
  io.pushLine('Usage: /ops auth [list|set <Header-Name> <value>|clear [Header-Name]]', { error: true });
}

/**
 * Run one `/ops <args>` line. Synchronous by construction; never throws.
 */
export function runOpsCommand(arg: string, io: OpsCommandIo): void {
  const [rawSub = 'status', ...rest] = arg.trim().split(/\s+/).filter(Boolean);
  const sub = rawSub.toLowerCase();
  if (sub === 'help' || sub === '--help' || sub === '-h' || sub === '?') {
    io.pushLine(USAGE, { system: true });
    return;
  }
  // Operator engagement scope & auth work in ANY workspace immediately, before an ops DB exists.
  if (sub === 'scope') {
    try { handleScopeSubcommand(rest, io); }
    catch (e) { io.pushLine(`ops scope error: ${e instanceof Error ? e.message : String(e)}`, { error: true }); }
    return;
  }
  if (sub === 'auth') {
    try { handleAuthSubcommand(rest, io); }
    catch (e) { io.pushLine(`ops auth error: ${e instanceof Error ? e.message : String(e)}`, { error: true }); }
    return;
  }
  let opened: { g: OpsGraph; release: () => void } | undefined;
  try {
    opened = openExisting(io);
    if (!opened) return;
    const { g } = opened;
    const run = latestRun(g);
    if (!run) {
      io.pushLine('Ops store exists but has no runs.', { system: true });
      return;
    }
    switch (sub) {
      case 'status': {
        const c = g.coverage(run.id);
        io.pushLine(opsHudLine(run, c), { system: true });
        io.pushLine(`objective: ${run.objective}`, { system: true });
        const lock = g.getLock(run.id);
        io.pushLine(
          lock
            ? `dispatcher lock: session ${lock.sessionId} (one dispatcher per run${lock.sessionId === io.sessionId ? ' — this session' : ''})`
            : 'dispatcher lock: none held',
          { system: true },
        );
        const goals = g.listNodes(run.id, { kind: 'goal' });
        for (const goal of goals) io.pushLine(`  goal #${goal.id} [${goal.state}] ${String(goal.payload.title ?? goal.payload.text ?? '')}`, { system: true });
        return;
      }
      case 'graph': {
        io.pushLine(g.overview(run.id).text, { system: true });
        return;
      }
      case 'pause': {
        g.setRunStatus(run.id, 'paused', 'operator');
        io.pushLine(`Run ${run.id} paused. Workers already running keep their jobs; new dispatch is refused until resume.`, { system: true });
        return;
      }
      case 'resume': {
        // Same fail-closed authorization re-check as ops_dispatch resume_run.
        const problem = engagementProblem(readEngagement(io.workspace, run.engagementId), run.engagementId);
        if (problem) {
          io.pushLine(`Resume denied: ${problem}`, { error: true });
          return;
        }
        g.setRunStatus(run.id, 'active', 'operator');
        // acquireLock is boolean — a silent failure here would mislead (review R6).
        if (!g.acquireLock(run.id, io.sessionId)) {
          const lock = g.getLock(run.id);
          io.pushLine(`Run ${run.id} resumed, but the dispatcher lock is held by session ${lock?.sessionId ?? 'unknown'} — claim_and_spawn from this session will deny until that session releases it.`, { error: true });
        } else {
          io.pushLine(`Run ${run.id} resumed; dispatcher lock held by this session.`, { system: true });
        }
        return;
      }
      case 'stop': {
        const id = Number(rest[0]);
        if (!Number.isInteger(id) || id <= 0) {
          io.pushLine('Usage: /ops stop <intentId>', { error: true });
          return;
        }
        const node = g.getNode(id);
        if (node.kind !== 'intent' || node.runId !== run.id) {
          io.pushLine(`Node #${id} is not an intent on run ${run.id}.`, { error: true });
          return;
        }
        const intent = node as IntentNode;
        g.markIntent(id, 'stopped', { stopped_by: 'operator' });
        io.pushLine(
          intent.ownerJob
            ? `Intent #${id} stopped. NOTE: the worker job ${intent.ownerJob} keeps running — cancel it via the jobs surface if needed.`
            : `Intent #${id} stopped.`,
          { system: true },
        );
        return;
      }
      case 'recover': {
        const jobs = new JobStore(io.workspace);
        let n: number;
        try {
          n = g.recoverOrphans(run.id, (jobId) => {
            const job = jobs.get(jobId);
            return !!job && (job.status === 'running' || job.status === 'pending');
          });
        } finally {
          jobs.close();
        }
        io.pushLine(`Recovery: ${n} orphaned claim(s) requeued on run ${run.id}.`, { system: true });
        return;
      }
      case 'prove': {
        const id = Number(rest[0]);
        const flagAt = rest.indexOf('--reason');
        const reason = flagAt >= 0 ? rest.slice(flagAt + 1).join(' ').trim() : '';
        if (!Number.isInteger(id) || id <= 0 || !reason) {
          io.pushLine('Usage: /ops prove <goalId> --reason <text> — an operator override needs a recorded reason.', { error: true });
          return;
        }
        // Operator attestation: no evidence anchors, the reason IS the record (§9).
        g.attestGoal(id, [], 'operator', reason);
        io.pushLine(`Goal #${id} attested met by operator override — reason recorded in the goal patch.`, { system: true });
        return;
      }
      case 'complete':
      case 'abort': {
        const status = sub === 'complete' ? 'complete' : 'aborted';
        g.setRunStatus(run.id, status, 'operator');
        g.releaseLock(run.id, io.sessionId);
        const lock = g.getLock(run.id);
        io.pushLine(
          `Run ${run.id} ${status}.` + (lock ? ` Lock row remains (held by session ${lock.sessionId}); harmless — new runs get new ids.` : ''),
          { system: true },
        );
        return;
      }
      default:
        io.pushLine(USAGE, { error: true });
    }
  } catch (e) {
    io.pushLine(e instanceof OpsError ? `ops: ${e.message}` : `ops error: ${e instanceof Error ? e.message : String(e)}`, { error: true });
  } finally {
    try {
      opened?.release();
    } catch {
      /* release is best-effort */
    }
  }
}
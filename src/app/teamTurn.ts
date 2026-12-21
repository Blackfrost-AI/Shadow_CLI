// /team and /conductor turn logic, extracted from app.ts so the Snowfall shell stays under its
// structural line-budget ratchet (test/tui-line-budget.test.ts). Each command takes a minimal
// structural view of the shell; the app passes an object literal (private members are accessible
// there), reusing the shell's single pushLine / picker / turn-lifecycle paths rather than
// duplicating them — same convention as commands.ts.

import type { OverlayHandle, TuiAltScreen } from '@earendil-works/pi-tui';
import { Budget } from '../agent/budget.js';
import { collaborationSchema, type CollaborationInput, type CollaborationResult } from '../agent/collaboration.js';
import { conductorSchema, type ConductorInput, type ConductorResult } from '../agent/conductor.js';
import { BLACKBOX_VERSION, LEGACY_VERSION, blackboxResultSchema } from '../security/blackbox/contract.js';
import { negotiateVersion } from '../security/blackbox/versioning.js';
import type { PreparedWorkflow } from '../workflows/catalog.js';
import type { FlattenItem } from '../tui/flatten.js';
import { GLYPHS } from '../tui/glyphs.js';
import { C } from '../tui/theme.js';
import type { TuiOpts } from '../tui/types.js';
import { approvalText } from '../util/approvalText.js';
import { redactString } from '../util/redact.js';
import { CLI_HOLDER, runLock } from '../web/runLock.js';
import type { ShadowEditor } from './layout.js';
import { ChoicePicker } from './picker.js';

export interface TeamTurnHost {
  opts: TuiOpts;
  tui: TuiAltScreen;
  editor: ShadowEditor;
  terminal: { rows: number };
  /** Live model identity — read at turn start, never snapshotted (a /model switch mid-picker must win). */
  current(): { provider: string; model: string };
  /** running || compacting || modelChecking — command-entry guard. */
  busy(): boolean;
  /** busy || switcher.isSwitching || exiting — turn-start guard. */
  blocked(): boolean;
  pushLine(partial: Partial<FlattenItem> & { text: string }): void;
  closePicker(): void;
  setPickerHandle(handle: OverlayHandle | null): void;
  /** commitBrandLine + running/runStart/controller + ticker + HUD ref, in the shell's order. */
  beginTurn(controller: AbortController): void;
  endTurn(completed: boolean): void;
  postRoomMessage(room: string, jobId: string, body: string): void;
}

export function teamCommand(host: TeamTurnHost, arg: string): void {
  if (!host.opts.runNativeTool) { host.pushLine({ text: '  Collaboration is unavailable in this session.', dimColor: true }); return; }
  if (host.busy()) { host.pushLine({ text: '  Finish or interrupt the current operation first.', dimColor: true }); return; }
  const presets = [
    { name: 'second-opinion', label: 'Second opinion · one read-only reviewer' },
    { name: 'implement-review', label: 'Implement and review · retained worktree, independent reviewer' },
    { name: 'parallel-team', label: 'Parallel team · two independent perspectives and synthesis' },
    { name: 'pipeline', label: 'Pipeline · explicit ordered steps (JSON options)' },
    { name: 'debate', label: 'Debate · evidence, challenge and structured verdict' },
    { name: 'solve', label: 'Plan and solve · bounded research and synthesis' },
  ];
  if (!arg.trim()) {
    host.closePicker();
    host.setPickerHandle(host.tui.showOverlay(new ChoicePicker({ title: 'Collaboration presets', items: presets,
      label: (preset) => preset.label, choose: (preset) => {
        host.closePicker(); host.editor.setText(preset.name === 'pipeline'
          ? '/team --json {"preset":"pipeline","prompt":"","steps":[{"task":""}]}' : `/team ${preset.name} `);
        host.tui.setFocus(host.editor); host.tui.requestRender();
      }, close: () => host.closePicker(), repaint: () => host.tui.requestRender(), rows: () => host.terminal.rows,
    }), { anchor: 'center', width: '90%' }));
    return;
  }
  try {
    let input: CollaborationInput;
    if (arg.startsWith('--json ')) input = collaborationSchema.parse(JSON.parse(arg.slice(7)));
    else {
      const match = arg.match(/^(\S+)\s+([\s\S]+)$/);
      if (!match) throw new Error('/team <preset> <task> or /team --json {"preset":…, "prompt":…, "profiles":[…], "checks":[…]}');
      input = collaborationSchema.parse({ preset: match[1], prompt: match[2] });
    }
    void runTeamTurn(host, input);
  } catch (error) { host.pushLine({ kind: 'error', text: approvalText((error as Error).message), color: C.red }); }
}

export type ConductorCommandInput = ConductorInput | Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Parse legacy input locally, but preserve every explicit version for native negotiation. */
export function parseConductorCommandInput(arg: string): ConductorCommandInput {
  const trimmed = arg.trim();
  if (!trimmed.startsWith('--json ')) return conductorSchema.parse({ prompt: trimmed });
  const raw: unknown = JSON.parse(trimmed.slice(7));
  if (isRecord(raw) && Object.hasOwn(raw, 'version')) return raw;
  return conductorSchema.parse(raw);
}

export function conductorCommand(host: TeamTurnHost, arg: string): void {
  if (!host.opts.runNativeTool) { host.pushLine({ text: '  Conductor is unavailable in this session.', dimColor: true }); return; }
  if (host.busy()) { host.pushLine({ text: '  Finish or interrupt the current operation first.', dimColor: true }); return; }
  const trimmed = arg.trim();
  if (!trimmed) {
    host.pushLine({ text: '  Usage: /conductor <objective>  ·  /conductor --json <legacy-or-versioned-envelope>', dimColor: true });
    host.pushLine({ text: '  Legacy: {"prompt":"…","pool":["preset labels"],"checks":[…],"maxRounds":2}; pool defaults to enabled presets.', dimColor: true });
    host.pushLine({ text: '  Explicit blackbox-v1 requires an available host handler; hardened failures never fall back to legacy.', dimColor: true });
    return;
  }
  try {
    const input = parseConductorCommandInput(trimmed);
    void runConductorTurn(host, input);
  } catch (error) { host.pushLine({ kind: 'error', text: approvalText((error as Error).message), color: C.red }); }
}

export async function runTeamTurn(host: TeamTurnHost, input: CollaborationInput, workflow?: PreparedWorkflow): Promise<void> {
  if (!host.opts.runNativeTool || host.blocked()) return;
  const controller = new AbortController();
  host.beginTurn(controller);
  host.pushLine({ kind: 'user', text: `${GLYPHS.promptPrefix}${input.preset}: ${input.prompt}`, color: C.green, meta: 'you' });
  let completed = false;
  let release: (() => void) | null = null;
  try {
    release = await runLock.acquire(CLI_HOLDER, { priority: true, signal: controller.signal });
    const budget = new Budget({ maxIterations: 0, ...host.opts.cfg.budget }, host.current().model, host.opts.cfg.priceTable, Date.now());
    const result = await host.opts.runNativeTool('collaborate', input, controller.signal, budget);
    const data = result.data as CollaborationResult | undefined;
    if (data && workflow) host.postRoomMessage(data.room, data.jobId,
      redactString(JSON.stringify({ kind: 'workflow_provenance', id: workflow.entry.workflow.id, source: workflow.entry.source,
        sourceDigest: workflow.entry.digest, runDigest: workflow.digest, values: workflow.values, limits: { seconds: input.deadlineSeconds, tokens: input.maxTokens } })));
    host.pushLine({ kind: 'assistant', text: data?.answer ?? result.summary, meta: 'team' });
    if (data) host.pushLine({ text: `${data.jobId} · ${data.status} · acceptance ${data.acceptance.status} · ${data.costConfidence === 'unknown' ? 'cost unknown' : '$' + budget.totalCostUSD.toFixed(4)} · /jobs · /room ${data.room} · /work artifacts`, dimColor: true });
    completed = result.ok;
  } catch (error) {
    if (!controller.signal.aborted) host.pushLine({ kind: 'error', text: approvalText((error as Error).message), color: C.red });
  } finally { release?.(); host.endTurn(completed); }
}

export async function runConductorTurn(host: TeamTurnHost, input: ConductorCommandInput): Promise<void> {
  if (!host.opts.runNativeTool || host.blocked()) return;
  const rawInput = input as Record<string, unknown>;
  const versioned = Object.hasOwn(rawInput, 'version');
  const negotiated = versioned ? negotiateVersion(rawInput.version) : null;
  const legacy = !versioned || (negotiated?.ok === true && negotiated.version === LEGACY_VERSION);
  const blackbox = negotiated?.ok === true && negotiated.version === BLACKBOX_VERSION;
  const requestText = typeof rawInput.prompt === 'string' ? rawInput.prompt
    : typeof rawInput.task === 'string' ? rawInput.task : '(invalid conductor input)';
  const controller = new AbortController();
  host.beginTurn(controller);
  host.pushLine({ kind: 'user', text: `${GLYPHS.promptPrefix}conductor: ${requestText}`, color: C.green, meta: 'you' });
  let completed = false;
  let release: (() => void) | null = null;
  try {
    release = await runLock.acquire(CLI_HOLDER, { priority: true, signal: controller.signal });
    const budget = new Budget({ maxIterations: 0, ...host.opts.cfg.budget }, host.current().model, host.opts.cfg.priceTable, Date.now());
    const result = await host.opts.runNativeTool('conductor', input, controller.signal, budget);
    if (!legacy && !result.ok) {
      host.pushLine({ kind: 'error', text: `${result.error?.code ?? 'conductor_failed'}: ${result.summary}`, color: C.red });
      return;
    }
    if (blackbox) {
      const parsed = blackboxResultSchema.safeParse(result.data);
      if (!parsed.success) {
        host.pushLine({ kind: 'error', text: `invalid_blackbox_result: ${parsed.error.message}`, color: C.red });
        return;
      }
      const data = parsed.data;
      const failed = data.executionStatus === 'failed' || data.executionStatus === 'denied' || data.executionStatus === 'cancelled';
      host.pushLine(failed
        ? { kind: 'error', text: data.answer || result.summary, color: C.red }
        : { kind: 'assistant', text: data.answer, meta: 'blackbox' });
      host.pushLine({ text: `${data.runId} · execution ${data.executionStatus} · verification ${data.verificationStatus} · evidence ${data.evidenceHead ? `head ${data.evidenceHead.headHash.slice(0, 12)}` : 'none'} · receipts ${data.receiptIds.length} · cost ${data.resourceUsage.costConfidence === 'unknown' ? 'unknown' : '$' + (data.resourceUsage.costUSD ?? 0).toFixed(4)}`, dimColor: true });
      if (data.denials.length) host.pushLine({ text: `Denials: ${data.denials.map((denial) => `${denial.code}: ${denial.reason}`).join(' · ')}`, dimColor: true });
      if (data.resourceUsage.survivingSideEffects.length) host.pushLine({ text: `Surviving side effects: ${data.resourceUsage.survivingSideEffects.join(' · ')}`, dimColor: true });
      completed = result.ok && data.executionStatus === 'completed';
      return;
    }
    if (!legacy) {
      host.pushLine({ kind: 'error', text: 'invalid_version_negotiation: explicit version did not select a renderer', color: C.red });
      return;
    }
    const data = result.data as ConductorResult | undefined;
    host.pushLine({ kind: 'assistant', text: data?.answer ?? result.summary, meta: 'conductor' });
    if (data) {
      const routing = data.roster.map((entry) => `${entry.role}:${entry.profile ?? 'current'}`).join(' → ');
      host.pushLine({ text: `${data.jobId} · ${data.status} · acceptance ${data.acceptance.status} · ${data.costConfidence === 'unknown' ? 'cost unknown' : '$' + budget.totalCostUSD.toFixed(4)} · /jobs · /room ${data.room}`, dimColor: true });
      host.pushLine({ text: `Routing: ${routing || '(none)'}`, dimColor: true });
    }
    completed = result.ok;
  } catch (error) {
    if (!controller.signal.aborted) host.pushLine({ kind: 'error', text: approvalText((error as Error).message), color: C.red });
  } finally { release?.(); host.endTurn(completed); }
}
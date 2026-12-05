// src/tui/slash.ts — the `/` command registry and its execution engine (P3-02 / F06-04).
//
// Carved out of tui.tsx: the command table, its lookup helpers, and the big runSlash body all
// live here now. tui.tsx keeps a stable `runSlash` bridge that assembles a live `SlashCtx`
// (setters, callbacks, refs, live objects) and hands it to `runSlashCommand`. The body reads
// ONLY through that ctx + module-scope helpers, so this file has no runtime dependency back on
// tui.tsx (type-only imports, erased at compile) and no cycle.
//
// Invariants the body relies on (kept identical to the pre-extraction code):
//  - `committed` is append-only (pushLine) or replaced wholesale (/clear, context repaint) —
//    never mutated in place. The appendable tool-run cache in flatten.ts depends on it.
//  - Self-recursive dispatches (/local test → /model test) go through runSlashCommand(ctx, …).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Dispatch, SetStateAction } from 'react';
import type { SessionApprovals } from '../agent/approval.js';
import type { ReadTracker } from '../tools/readTracker.js';
import type { Context } from '../agent/context.js';
import { loadAgentDefs } from '../agent/defs.js';
import { cycleEffort, effortDescription, effortSymbol, normalizeEffort } from '../agent/effort.js';
import type { EventBus } from '../agent/events.js';
import type { AgentLoop } from '../agent/loop.js';
import type { PlanSnapshot } from '../agent/planMode.js';
import type { MissionSnapshot } from '../agent/mission.js';
import { missionStatusLines } from './missionHud.js';
import type { TodoItem } from '../agent/todo.js';
import { clearSubAuth, importOfficialCredential, subscriptionAuthLines, type SubProvider } from '../auth/index.js';
import { vaultExists } from '../auth/vault.js';
import { addModelPreset, assertAccountPresetCompatible, defaultModelPatch, findModelPreset, parseModelAddArgs, removeModelPreset, resolveActiveModelPreset, setModelPresetEnabled, splitPresetArgs } from '../config/modelPresets.js';
import { persistPermissionRules, resolveBaseUrl, resolveEntryCredential, type ModelEntry } from '../config.js';
import { formatDoctorReport, runDoctor } from '../doctor.js';
import { runModelCheck } from '../doctor/modelCheck.js';
import { ensureLocalServer, isLocalServedEntry } from '../gguf.js';
import { addLocalModel, formatLocalList, listLocalModels, parseLocalAddArgs, removeLocalModel } from '../local/garage.js';
import { disableMcpServer, enableContextCooler, enablePlaywrightBrowser, loadGlobalMcpServers, mcpListLines, mcpServerLines, saveGlobalMcpServers, type McpServers } from '../mcp/manage.js';
import { PLUGIN_CONTENT_DIRS, displaySafe, enabledPluginDirs, listPlugins, setPluginEnabled } from '../plugins/manager.js';
import { createProvider, entryStreamContract } from '../provider/index.js';
import type { Effort, ImageBlock, Provider } from '../provider/provider.js';
import { egressSummary } from '../safety/egress.js';
import { cycleAutonomy, type AutonomyLevel } from '../safety/permissions.js';
import { applyPermissionCommand } from '../safety/permissionCmd.js';
import { sandboxConfinement, sandboxToolAvailable } from '../safety/sandbox.js';
import { discoverSkills } from '../skills/loader.js';
import { buildSkillInvocationPrompt, listDisabledSkills, resolveSkillByName, setSkillEnabled } from '../skills/control.js';
import { exportSession } from '../state/chatExport.js';
import { forkSession } from '../state/fork.js';
import { GLOBAL_DIR, saveGlobalConfig, vaultUnlocked } from '../state/globalStore.js';
import { ProjectMemory } from '../state/memory.js';
import { listResumableSessions, resolveSessionMatches, resumeSession } from '../state/resume.js';
import { captureSessionState, inProcessResumeHarnessMessage, restoreSessionState } from '../state/sessionState.js';
import { recordSessionHarnessBinding } from '../state/sessionHarnessBinding.js';
import { rewindToTurn, type RewindableTurn } from '../state/rewind.js';
import { SessionLog } from '../state/session.js';
import { normalizeSessionTitle } from '../state/sessionTitle.js';
import { recordWorkCenterSnapshot } from '../state/workCenterPersistence.js';
import { customStyleNames, type OutputStyle } from '../styles.js';
import { imageMediaType, MAX_IMAGE_BYTES } from '../util/image.js';
import { firstSelectableRow, modelEntries, modelRows } from '../util/modelGroups.js';
import { isSecretKey, maskSecret, redactConfig } from '../util/redact.js';
import { categorizeContext, contextSuggestions } from './contextViz.js';
import { expandCommandBody } from './customCommands.js';
import { shortPath } from './format.js';
import { bindingsForDisplay, initKeybindingsFile } from './keybindings/loader.js';
import type { LoadedBindings } from './keybindings/types.js';
import type { SubAgentView } from './subagentPanel.js';
import { updateReset } from './terminalState.js';
import { C, THEMES, THEME_DESCRIPTIONS, THEME_NAMES, applyTheme, backgroundSequence, normalizeThemeName, type CanonicalThemeName } from './theme.js';
import type { ToastKind } from './toast.js';
import { NEWLINE_HINT } from './platform.js';
import type { VimFind, VimMode } from './vim.js';
import type { BannerLine, TranscriptBase } from './rows.js';
import type { TuiOpts } from '../tui.js';
import { commandHandler, findTerminalCommand, terminalCommandsFor } from './commandCatalog.js';
import { SAFE_CONFIG_KEYS, formatTemperature, parseSafeConfig } from '../config/safeInteractiveConfig.js';
import { executeWorkCommand } from './workCommand.js';
import { runOpsSlashCommand, makeOpsAdapter } from '../app/opsCommand.js';
import { harnessDetailLines, harnessInventoryLines, updateHarnessSelection } from '../harness/manage.js';
import {
  activateSkillCandidate,
  inspectSkillCandidateLines,
  pendingSkillLines,
  rejectSkillCandidate,
  rollbackActiveSkill,
  validateSkillCandidateLines,
} from '../skills/manage.js';
export { parseSafeConfig } from '../config/safeInteractiveConfig.js';

export interface SlashCommand {
  name: string;
  desc: string;
  dispatch?: string;
  /** F10-07: a user-defined command loaded from .shadow/commands or .claude/commands. Its body is
   *  a prompt template submitted as a turn (with $ARGUMENTS/$1 substitution), not a builtin action. */
  custom?: { body: string };
  /** F08-04: an @-file candidate row. Accepting it REPLACES the `@partial` token with `@path`,
   *  rather than running a command. `start` is the index of the `@` in the composer. */
  mention?: { start: number; path: string };
}

export const SLASH_COMMANDS: SlashCommand[] = terminalCommandsFor('ink').map(({ name, desc, dispatch }) => ({
  name,
  desc,
  ...(dispatch ? { dispatch } : {}),
}));
export const SLASH_NAME_WIDTH = Math.max(...SLASH_COMMANDS.map((c) => c.name.length)) + 2;

const AUTONOMY_LEVELS: AutonomyLevel[] = ['manual', 'auto-read', 'auto-edit', 'full'];

export function slashDispatchName(cmd: SlashCommand): string {
  const builtin = findTerminalCommand(cmd.name);
  const handler = builtin ? commandHandler(builtin, 'ink') : undefined;
  if (handler) return `/${handler}`;
  return cmd.dispatch ?? cmd.name;
}

export function findSlashCommand(name: string, extra: SlashCommand[] = []): SlashCommand | undefined {
  const lower = name.trim().toLowerCase();
  return (
    SLASH_COMMANDS.find((c) => c.name === lower) ??
    extra.find((c) => c.name.toLowerCase() === lower)
  );
}

function parseSubProvider(value: string | undefined): SubProvider | null {
  return value === 'codex' || value === 'grok' ? value : null;
}

function modelPresetLines(entries: ModelEntry[], current: { provider: string; model: string }): string[] {
  if (!entries.length) {
    return [
      'No model presets configured. Use /model add <label> <provider> <model> [baseUrl] [--self-hosted].',
    ];
  }
  return entries.map((entry) => {
    const active = entry.provider === current.provider && entry.model === current.model;
    const baseUrl = entry.baseUrl ? ` · ${entry.baseUrl}` : '';
    const selfHosted = entry.selfHosted ? ' · self-hosted' : '';
    const disabled = entry.disabled ? ' [disabled]' : '';
    const marker = active ? '* ' : '  ';
    return `${marker}${entry.label}${disabled} — ${entry.provider}/${entry.model}${baseUrl}${selfHosted}`;
  });
}

function listNamedEntries(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() || d.isDirectory())
      .map((d) => `${d.name}${d.isDirectory() ? '/' : ''}`)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function workflowInventory(workspaceRoot: string): string[] {
  const roots = [
    { label: 'workspace', dir: join(workspaceRoot, '.shadow', 'workflows') },
    // Enabled plugins contribute workflow runbooks too (P3-07); the dir is <plugin>/workflows.
    ...enabledPluginDirs('workflows').map((dir) => ({ label: `plugin:${basename(dirname(dir))}`, dir })),
    { label: 'global', dir: join(GLOBAL_DIR, 'workflows') },
  ];
  const lines: string[] = [];
  for (const root of roots) {
    const entries = listNamedEntries(root.dir);
    if (!entries.length) continue;
    lines.push(`${root.label}: ${shortPath(root.dir)}`);
    for (const entry of entries.slice(0, 20)) lines.push(`  ${entry}`);
    if (entries.length > 20) lines.push(`  ... ${entries.length - 20} more`);
  }
  return lines;
}

type HelpTopic = 'overview' | 'keys' | 'all';

/** Progressive help: keep the default useful at a glance; put exhaustive reference one level down. */
function helpLines(topic: HelpTopic): BannerLine[] {
  if (topic === 'all') {
    return [
      { text: 'All commands', color: C.cyan, bold: true },
      { text: 'Type / and a few letters to search this list interactively.', dimColor: true },
      ...SLASH_COMMANDS.map((c) => ({
        text: `  ${c.name.padEnd(SLASH_NAME_WIDTH)} ${c.desc}`,
        dimColor: true,
      })),
      { text: 'Shortcuts: /help keys  ·  quick start: /help overview', dimColor: true },
    ];
  }

  if (topic === 'keys') {
    return [
      { text: 'Keyboard shortcuts', color: C.cyan, bold: true },
      { text: 'Compose', color: C.purple, bold: true },
      { text: `  Enter send  ·  ${NEWLINE_HINT} newline  ·  Ctrl+V paste  ·  Ctrl+R search history`, dimColor: true },
      { text: '  Ctrl+X then C copies the draft without terminal padding or soft-wrap breaks.', dimColor: true },
      { text: '  ↑/↓ move through a multi-line draft; at its edges they browse history.', dimColor: true },
      { text: 'Navigate', color: C.purple, bold: true },
      { text: '  / opens commands  ·  ↑/↓ select  ·  Tab completes  ·  Esc closes', dimColor: true },
      { text: '  Shift+Tab toggles plan mode  ·  Ctrl+X M model picker  ·  Tab cycles mode', dimColor: true },
      { text: '  Ctrl+O activity  ·  Alt+O latest output  ·  Ctrl+T tasks  ·  Alt+C copy answer', dimColor: true },
      { text: 'While Shadow works', color: C.purple, bold: true },
      { text: '  Keep typing and press Enter to steer the active turn  ·  Esc interrupts', dimColor: true },
      { text: '  State-changing slash commands wait until the current turn ends.', dimColor: true },
      { text: 'Approvals: y once · n deny · s session · f shell prefix · a raise autonomy', dimColor: true },
      { text: 'Exit: Ctrl+C twice (or Ctrl+D on an empty composer)', dimColor: true },
      { text: 'Customize bindings with /keybindings init.', dimColor: true },
    ];
  }

  return [
    { text: 'Shadow help', color: C.cyan, bold: true },
    { text: 'Start here', color: C.purple, bold: true },
    { text: '  Type what you want done, then press Enter. You can keep typing while Shadow works.', dimColor: true },
    { text: '  /model switches models  ·  /doctor checks setup  ·  /status explains the current session', dimColor: true },
    { text: 'Everyday commands', color: C.purple, bold: true },
    { text: '  Session    /clear  /resume  /rewind  /fork  /export', dimColor: true },
    { text: '  Model      /model  /local  /provider  /effort', dimColor: true },
    { text: '  Agent      /goal  /autonomy  /permissions  /tasks', dimColor: true },
    { text: '  Workspace  /diff  /files  /branch  /review', dimColor: true },
    { text: '  Display    /activity  /expand  /accessibility  /theme  /logo', dimColor: true },
    { text: `Keys: Enter send · ${NEWLINE_HINT} newline · Shift+Tab plan mode · Ctrl+X M model · Esc interrupt · Ctrl+C twice to quit`, dimColor: true },
    { text: 'Approvals: y once · n deny · s session · f shell prefix · a raise autonomy', dimColor: true },
    { text: 'More: /help keys for shortcuts · /help all for every command · type / to search', dimColor: true },
  ];
}

/**
 * Everything the slash engine needs from the live TuiApp, handed over as one object.
 * Rebuilt on EVERY render by the tui.tsx bridge (stable setters/refs pass through; state values
 * stay fresh), so the engine never sees stale state. Refs are structural (`{ current: T }`) so
 * this file needs no React runtime types beyond Dispatch/SetStateAction.
 */
export interface SlashCtx {
  openActivity?: (id?: number) => boolean;
  resetActivity?: () => void;
  expandAnswer?: (id?: number) => void;
  // ── state setters ──────────────────────────────────────────────────────────
  setLine: (v: string) => void;
  setMenuIndex: Dispatch<SetStateAction<number>>;
  setStreamNow: (v: string) => void;
  setThinkNow: (v: string) => void;
  /** Nulls the live shell-preview line AND drains its throttle refs (an armed flush
   *  timer must never resurrect a wiped preview). */
  clearToolLine: () => void;
  /** Erase queued-but-uncommitted streamed blocks (/clear mid-stream — drain would re-commit). */
  dropStreamedUnits: () => void;
  setCommitted: Dispatch<SetStateAction<TranscriptBase[]>>;
  setShowAllExpanded: Dispatch<SetStateAction<boolean>>;
  setStaticEpoch: Dispatch<SetStateAction<number>>;
  setTodoItems: Dispatch<SetStateAction<TodoItem[]>>;
  setAttachCount: Dispatch<SetStateAction<number>>;
  setStatus: Dispatch<SetStateAction<string>>;
  setPlanMode: Dispatch<SetStateAction<PlanSnapshot>>;
  setPickerIndex: Dispatch<SetStateAction<number>>;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  setAutonomy: (l: AutonomyLevel) => void;
  setEffort: (level: Effort) => void;
  setStyle: Dispatch<SetStateAction<OutputStyle>>;
  setVimEnabled: Dispatch<SetStateAction<boolean>>;
  setVimMode: (m: VimMode) => void;
  setThemeTick: Dispatch<SetStateAction<number>>;
  setCustomStatus: Dispatch<SetStateAction<string>>;
  setComposer: (nextInput: string, nextCursor: number) => void;
  // ── callbacks (defined in tui.tsx, stable across renders) ─────────────────
  pushLine: (l: Omit<TranscriptBase, 'id' | 'kind'> & { kind?: TranscriptBase['kind'] }) => void;
  /** T1: transient one-line ack (never reaches the transcript). Falls back to a dim pushLine
   *  internally when the HUD has no room for a toast row — callers just fire and forget. */
  showToast: (text: string, kind?: ToastKind) => void;
  showBanner: () => void;
  exit: () => void;
  refreshStatusLine: () => void;
  copyLast: (what: 'answer' | 'code') => void;
  refreshRewindTurns: () => void;
  showResumeRecap: () => Promise<void>;
  pushImage: (bytes: string, mediaType: string, alt: string, source: string) => void;
  loadCustomCommands: () => void;
  // ── refs (structural; the component passes its useRefs through) ───────────
  startTurnRef: { current: ((task: string) => void) | null };
  kbLoadedRef: { current: LoadedBindings };
  firstRef: { current: boolean };
  answerOpenRef: { current: boolean };
  committedRef: { current: TranscriptBase[] };
  attachmentsRef: { current: ImageBlock[] };
  pastesRef: { current: { id: number; content: string; lines: number }[] };
  lastUsageRef: { current: { inputTokens: number; outputTokens: number; costUSD: number; contextPct: number } | null };
  sessionCostRef: { current: number };
  prevTurnCostRef: { current: number };
  sessionInTokRef: { current: number };
  sessionOutTokRef: { current: number };
  prevTurnInTokRef: { current: number };
  prevTurnOutTokRef: { current: number };
  sessionTurnsRef: { current: number };
  costWarnedRef: { current: boolean };
  fileListLoadedRef: { current: boolean };
  missionRef: { current: MissionSnapshot | null };
  /** Queue a deferred turn while one runs (the /goal begin-while-running path). */
  queueDeferred: (text: string) => void;
  startTableRef: { current: ((arg: string) => void) | null };
  currentRef: { current: { provider: string; model: string } };
  selectModelRef: { current: ((entry: ModelEntry) => Promise<void>) | null };
  asyncCommandRef: { current: boolean };
  providerRef: { current: Provider };
  activeTargetRef: { current: { baseUrl?: string; selfHosted: boolean } };
  styleRef: { current: OutputStyle };
  autonomyRef: { current: AutonomyLevel };
  loopRef: { current: AgentLoop | null };
  effortRef: { current: Effort };
  runningRef: { current: boolean };
  compactingRef: { current: boolean };
  compactAbortRef: { current: AbortController | null };
  sessionLogRef: { current: SessionLog };
  sessionApprovalsRef: { current: SessionApprovals };
  sessionReadTrackerRef: { current: ReadTracker };
  rewindableTurnsRef: { current: RewindableTurn[] };
  additionalRootsRef: { current: string[] };
  statusLineRef: { current: string };
  vimEnabledRef: { current: boolean };
  vimPendingRef: { current: string };
  vimFindRef: { current: VimFind | null };
  vimCountRef: { current: number };
  vimRegRef: { current: string };
  flushQueueRef: { current: (() => void) | null };
  runOneRef: { current: ((task: string) => void) | null };
  repaintFromContextRef: { current: (() => void) | null };
  // ── live objects ───────────────────────────────────────────────────────────
  context: Context;
  opts: TuiOpts;
  bus: EventBus;
  subAgents: Map<string, SubAgentView>;
  todoItems: TodoItem[];
}

/**
 * Execute one slash command (never sent to the agent). This is the body that lived inline in
 * tui.tsx's `runSlash` useCallback before P3-02; it now reads every component-scoped symbol
 * through `ctx` (destructured once below) and module-scope helpers. Behavior is unchanged.
 */
export function runSlashCommand(ctx: SlashCtx, cmd: SlashCommand, rawLine?: string): void {
  const {
    setLine, setMenuIndex, setStreamNow, setThinkNow, clearToolLine, dropStreamedUnits, setCommitted,
    setShowAllExpanded, setStaticEpoch, setTodoItems, setAttachCount, setStatus,
    setPlanMode, setPickerIndex, setPickerOpen, setAutonomy, setEffort,
    setStyle, setVimEnabled, setVimMode, setThemeTick, setCustomStatus, setComposer,
    pushLine, showBanner, exit, refreshStatusLine, copyLast, refreshRewindTurns,
    showToast,
    showResumeRecap, pushImage, loadCustomCommands,
    startTurnRef, kbLoadedRef, firstRef, answerOpenRef, committedRef, attachmentsRef,
    pastesRef, lastUsageRef, sessionCostRef, prevTurnCostRef, sessionInTokRef,
    sessionOutTokRef, prevTurnInTokRef, prevTurnOutTokRef, sessionTurnsRef,
    costWarnedRef, fileListLoadedRef, missionRef, startTableRef, currentRef,
    selectModelRef, asyncCommandRef, providerRef, activeTargetRef, styleRef,
    autonomyRef, loopRef, effortRef, runningRef, compactingRef, compactAbortRef,
    sessionLogRef, sessionApprovalsRef, sessionReadTrackerRef, rewindableTurnsRef, additionalRootsRef,
    statusLineRef, vimEnabledRef, vimPendingRef, vimFindRef, vimCountRef, vimRegRef,
    flushQueueRef, runOneRef, repaintFromContextRef, queueDeferred,
    context, opts, bus, subAgents, todoItems,
  } = ctx;
  setLine('');
  setMenuIndex(0);
  const dispatch = slashDispatchName(cmd);
  const arg = (rawLine ?? '').slice(cmd.name.length).trim();
  // F10-07: a custom command isn't a builtin action — its body is a prompt template. Expand the
  // arguments and submit it as a normal turn (goes through the same gate/steer path as typing).
  if (cmd.custom) {
    const prompt = expandCommandBody(cmd.custom.body, arg);
    if (prompt.trim()) startTurnRef.current?.(prompt);
    return;
  }
  switch (dispatch) {
    case '/activity':
    case '/expand': {
      if (arg && !/^\d+$/.test(arg)) { showToast(`Use ${dispatch} [number].`, 'warn'); break; }
      const id = arg ? Number(arg) : undefined;
      if (dispatch === '/expand') ctx.expandAnswer?.(id);
      else if (ctx.openActivity?.(id) === false) showToast('No matching activity group.', 'warn');
      break;
    }
    case '/accessibility': {
      if (arg === 'motion off' || arg === 'motion on') {
        opts.cfg.reducedMotion = arg === 'motion off';
        saveGlobalConfig({ reducedMotion: opts.cfg.reducedMotion });
        setThemeTick(n => n + 1);
        showToast(process.env.SHADOW_REDUCED_MOTION === '1' ? 'Animation off (SHADOW_REDUCED_MOTION=1).' : `Animation ${opts.cfg.reducedMotion ? 'off' : 'on'}.`, 'ok');
      } else {
        pushLine({ text: `Animation: ${opts.cfg.reducedMotion || process.env.SHADOW_REDUCED_MOTION === '1' ? 'off' : 'on'}. Use /accessibility motion off|on.\nScreen-reader text mode: start shadow --screen-reader.\nCtrl+O opens activity; arrows navigate; Enter opens; Esc goes back; q returns to your draft.\nThemes: /theme high-contrast, /theme light, /theme mono.`, kind: 'system' });
      }
      break;
    }
    case '/logo': {
      if (arg !== 'on' && arg !== 'off') { showToast('Use /logo on|off.', 'warn'); break; }
      opts.cfg.showLogo = arg === 'on';
      saveGlobalConfig({ showLogo: opts.cfg.showLogo });
      showToast(`Welcome logo ${arg}; applies to the next welcome.`, 'ok');
      break;
    }
    case '/help': {
      const topic = (arg || 'overview').toLowerCase();
      if (topic !== 'overview' && topic !== 'keys' && topic !== 'all') {
        pushLine({
          text: `Unknown help topic "${arg}". Use /help overview, /help keys, or /help all.`,
          color: C.red,
        });
        break;
      }
      pushLine({ kind: 'system', text: 'help', lines: helpLines(topic) });
      break;
    }
    case '/keybindings': {
      const loaded = kbLoadedRef.current;
      if (arg === 'init') {
        const res = initKeybindingsFile();
        if (res.error) {
          pushLine({ text: `Failed to write ${shortPath(res.path)}: ${res.error}`, color: C.red });
          break;
        }
        pushLine({
          text: res.created
            ? `Wrote starter config → ${shortPath(res.path)} (edit it; changes hot-reload).`
            : `Already exists: ${shortPath(res.path)}`,
          color: C.cyan,
        });
        break;
      }
      const rows = bindingsForDisplay(loaded.bindings);
      const lines: BannerLine[] = [
        { text: 'Keybindings (customize: /keybindings init → edit ~/.shadow/keybindings.json):', bold: true },
      ];
      let lastCtx = '';
      for (const r of rows) {
        if (r.context !== lastCtx) {
          lastCtx = r.context;
          lines.push({ text: `  ${r.context}`, color: C.purple });
        }
        lines.push({ text: `    ${r.stroke.padEnd(16)} ${r.action}`, dimColor: true });
      }
      for (const w of loaded.warnings) lines.push({ text: `  ${w.kind}: ${w.message}`, color: C.yellow });
      lines.push({ text: 'Hardcoded (not rebindable): ctrl+c, ctrl+d, ctrl+m.', dimColor: true });
      pushLine({ kind: 'system', text: 'keybindings', lines });
      break;
    }
    case '/new':
    case '/clear':
      if (runningRef.current) {
        pushLine({ text: 'Finish the current turn before starting a new session.', dimColor: true });
        break;
      }
      try {
        const previous = sessionLogRef.current;
        const next = SessionLog.open(opts.workspaceRoot);
        if (opts.harness) {
          recordSessionHarnessBinding(next.path, opts.harness, {
            bindingsDir: opts.harnessBindingsDir,
          });
        }
        sessionLogRef.current = next;
        previous.close?.();
      } catch {
        pushLine({ text: 'Could not start a new session.', color: C.red });
        break;
      }
      ctx.resetActivity?.();
      // isTTY-gated like every sibling escape site (reflow, theme, paste, mouse, startupSequence
      // all are). This one was not, so it leaked 2J/3J into pipes and files — and since several
      // tests drive /clear, `npm test` could wipe the developer's own scrollback.
      if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[3J\x1b[H'); // wipe screen + scrollback
      context.reset();
      firstRef.current = true;
      answerOpenRef.current = false;
      setStreamNow('');
      setThinkNow('');
      clearToolLine();
      dropStreamedUnits(); // queued stream blocks die with the transcript being wiped
      setCommitted([]);
      committedRef.current = [];
      setShowAllExpanded(false);
      setStaticEpoch((n) => n + 1); // remount <Static> so it forgets the wiped scrollback items
      setTodoItems([]); // clear the task list (was persisting stale tasks after /clear)
      opts.todoList?.write([]); // clear the backing source so the agent starts fresh
      opts.workCenter?.clear();
      attachmentsRef.current = []; // drop any queued image attachments
      setAttachCount(0);
      pastesRef.current = []; // F02-06: the draft is gone, so its parked paste contents are too
      // P1B-03: /clear resets the conversation, so reset the session usage readout too — the
      // old code left stale token/cost totals (and the status line) attributed to a new session.
      lastUsageRef.current = null;
      sessionCostRef.current = 0;
      prevTurnCostRef.current = 0;
      sessionInTokRef.current = 0;
      sessionOutTokRef.current = 0;
      prevTurnInTokRef.current = 0;
      prevTurnOutTokRef.current = 0;
      sessionTurnsRef.current = 0;
      costWarnedRef.current = false;
      // A cleared conversation starts a new grant/evidence scope. Keeping either would let a
      // prior approval or read silently authorize work in the fresh context.
      sessionApprovalsRef.current.clear();
      sessionReadTrackerRef.current.clear();
      setStatus('0 tokens');
      loadCustomCommands(); // F10-07: pick up any commands added since launch
      fileListLoadedRef.current = false; // F08-04: re-walk for @-mentions on next use
      // The new conversation has its own log; earlier named sessions remain resumable.
      refreshRewindTurns();
      // Exit plan mode for REAL, not just in React state (D2). setPlanMode alone changed the
      // badge while PlanModeState stayed active — so plan.block() kept going into the system
      // prompt and every write was denied afterwards with NO on-screen explanation, because
      // the UI had already stopped saying plan mode was on. Drive the state object and let its
      // bus event update the UI, so the two can't disagree again.
      if (opts.planMode?.active || opts.cfg.planMode) {
        opts.planMode?.exit();
        void saveGlobalConfig({ planMode: false });
      }
      setPlanMode({ mode: 'implement' }); // drop any stale plan title
      showBanner();
      pushLine({ text: 'Cleared — conversation reset. (mission kept — use /goal clear to drop it)', dimColor: true });
      break;
    case '/ops': {
      // Security ops operator surface (§9). Sync, never throws — shared adapter keeps the
      // two renderers from drifting. Operator origin is real here: this path is typed by
      // the human, unreachable from model tool calls.
      runOpsSlashCommand(opts.opsCommand, arg, makeOpsAdapter(pushLine, { prefix: '', errorColor: C.red }));
      break;
    }
    case '/goal': {
      // Mission mode (8.4): /goal <text> starts a REAL mission — plan mode engages, a
      // kickoff turn runs, and the harness pins the mission + tasks in front of the model
      // every turn until done/failed or /goal clear. No arg = status, 'clear' = end.
      if (!arg) {
        for (const line of missionStatusLines(missionRef.current)) {
          pushLine({ text: line, dimColor: !missionRef.current?.active });
        }
      } else if (arg.toLowerCase() === 'clear') {
        if (!opts.mission) {
          pushLine({ text: 'Mission state unavailable in this session.', color: C.red });
          break;
        }
        const had = missionRef.current?.active === true;
        const hadPlan = opts.planMode?.active === true;
        opts.mission.clear();
        if (hadPlan || opts.cfg.planMode) {
          opts.planMode?.exit();
          void saveGlobalConfig({ planMode: false });
        }
        if (had) pushLine({ text: hadPlan ? 'Mission cleared — plan mode off.' : 'Mission cleared.', dimColor: true });
        else pushLine({ text: hadPlan ? 'No mission active — plan mode off.' : 'No mission active.', dimColor: true });
      } else {
        if (!opts.mission) {
          pushLine({ text: 'Mission state unavailable in this session.', color: C.red });
          break;
        }
        if (!opts.mission.available || (opts.planMode && !opts.planMode.available)) {
          pushLine({
            text: `Mission mode is unavailable because this harness hides required controls (${opts.mission.unavailableReason ?? opts.planMode?.unavailableReason ?? 'mission controls unavailable'}).`,
            color: C.red,
          });
          break;
        }
        opts.mission.begin(arg);
        // Enter plan mode with it: missions start with an approved plan (the plan's tasks
        // become the mission list on approval). Drive the state object — the bus event
        // updates the HUD, so UI and truth cannot disagree (the /plan lesson).
        opts.planMode?.enter();
        pushLine({ text: `Mission started: ${arg}`, color: C.purple });
        pushLine({ text: 'Plan mode on — write the plan (plan_write, include tasks), then exit_plan_mode for approval.', dimColor: true });
        const kickoff = `[mission] ${arg}\nBegin the planning phase: explore as needed, write the plan with plan_write (include a tasks array), then call exit_plan_mode for approval.`;
        if (runningRef.current) {
          queueDeferred(kickoff);
          pushLine({ text: '  ⏳ mission kickoff queued — runs when this turn ends', dimColor: true });
        } else {
          runOneRef.current?.(kickoff);
        }
      }
      break;
    }
    case '/table':
      startTableRef.current?.(arg);
      break;
    case '/model': {
      const parsed = splitPresetArgs(arg);
      if (!parsed.ok) {
        pushLine({ text: parsed.message, color: C.red });
        break;
      }
      const parts = parsed.value;
      const action = parts[0] ?? '';
      const allEntries = opts.cfg.models ?? [];
      if (action === 'list' || action === 'show') {
        pushLine({
          kind: 'system',
          text: 'model',
          lines: modelPresetLines(allEntries, currentRef.current).map((text, i) => ({
            text,
            color: i === 0 && text.startsWith('*') ? C.cyan : undefined,
            dimColor: !text.startsWith('*'),
          })),
        });
        break;
      }
      if (action === 'add') {
        const add = parseModelAddArgs(parts);
        if (!add.ok) {
          pushLine({ text: add.message, color: C.red });
          break;
        }
        const next = addModelPreset(allEntries, add.value);
        if (!next.ok) {
          pushLine({ text: next.message, color: C.red });
          break;
        }
        opts.cfg.models = next.value;
        saveGlobalConfig({ models: next.value });
        pushLine({ text: `Added model preset: ${add.value.label}`, color: C.cyan });
        break;
      }
      if (action === 'remove' || action === 'delete') {
        const next = removeModelPreset(allEntries, parts[1] ?? '');
        if (!next.ok) {
          pushLine({ text: next.message, color: C.red });
          break;
        }
        opts.cfg.models = next.value;
        saveGlobalConfig({ models: next.value });
        pushLine({ text: `Removed model preset: ${parts[1]}`, color: C.cyan });
        break;
      }
      if (action === 'enable' || action === 'disable') {
        const next = setModelPresetEnabled(allEntries, parts[1] ?? '', action === 'enable');
        if (!next.ok) {
          pushLine({ text: next.message, color: C.red });
          break;
        }
        opts.cfg.models = next.value;
        saveGlobalConfig({ models: next.value });
        pushLine({ text: `${action === 'enable' ? 'Enabled' : 'Disabled'} model preset: ${parts[1]}`, color: C.cyan });
        break;
      }
      if (action === 'default' || action === 'set-default') {
        const entry = findModelPreset(allEntries, parts[1] ?? '');
        if (!entry) {
          pushLine({ text: parts[1] ? `No model preset named "${parts[1]}".` : 'Usage: /model default <label>', color: C.red });
          break;
        }
        if (entry.disabled) {
          pushLine({ text: `Cannot make disabled preset "${entry.label}" the default.`, color: C.red });
          break;
        }
        const patch = defaultModelPatch(entry);
        saveGlobalConfig(patch);
        // Saving a default is a next-launch config change. `/model use` owns the live switch so
        // the provider, endpoint, context policy, and status surfaces always move atomically.
        pushLine({ text: `Default model saved for next launch: ${entry.label}`, color: C.cyan });
        break;
      }
      if (action === 'use' || action === 'switch') {
        const entry = findModelPreset(allEntries.filter((m) => !m.disabled), parts[1] ?? '');
        if (!entry) {
          pushLine({ text: parts[1] ? `No enabled model preset named "${parts[1]}".` : 'Usage: /model use <label>', color: C.red });
          break;
        }
        void selectModelRef.current?.(entry);
        break;
      }
      if (action === 'test') {
        // Capability triage: the ACTIVE model (no arg) reuses the live provider;
        // a named preset is resolved + built (incl. gguf auto-serve) without swapping.
        const targetName = parts[1];
        asyncCommandRef.current = true;
        void (async () => {
          try {
            let prov = providerRef.current;
            let model = currentRef.current.model;
            let isLocal = false;
            let label = `${currentRef.current.provider}/${currentRef.current.model}`;
            if (targetName) {
              const entry = findModelPreset(allEntries, targetName);
              if (!entry) {
                pushLine({ text: `No model preset named "${targetName}".`, color: C.red });
                return;
              }
              assertAccountPresetCompatible(entry);
              label = entry.label;
              model = entry.model;
              isLocal = isLocalServedEntry(entry);
              let p = entry.provider;
              let baseUrl = resolveBaseUrl(entry.provider, entry.baseUrl, entry.connection);
              const testCred = resolveEntryCredential(entry, {
                vaultIsLocked: vaultExists() && !vaultUnlocked(),
              });
              let apiKey = testCred.ok ? testCred.apiKey : undefined;
              if (!testCred.ok) {
                pushLine({
                  text: `${entry.label}: vault slot "${testCred.slot}" is ${testCred.reason === 'locked' ? 'locked' : 'empty'} — cannot test.`,
                  color: C.red,
                });
                return;
              }
              if (isLocalServedEntry(entry)) {
                try {
                  const r = await ensureLocalServer(entry, (m) => pushLine({ text: m, dimColor: true }));
                  p = 'openai';
                  baseUrl = r.baseUrl;
                  apiKey = entry.apiKey ?? 'sk-local';
                } catch (e) {
                  pushLine({ text: `Local model failed: ${(e as Error).message}`, color: C.red });
                  return;
                }
              }
              prov = createProvider({
                // F10-01: probe the entry with its real wire contract (idle knobs +
                // capability block) so /model test exercises what a session would use.
                ...entryStreamContract(entry, opts.cfg.stream),
                provider: p,
                model: entry.model,
                apiKey,
                authToken: testCred.authToken,
                baseUrl,
                selfHosted: p === 'openai' ? entry.selfHosted : undefined,
                reasoningRoundtrip: opts.cfg.reasoningRoundtrip,
              });
            }
            if (!prov) {
              pushLine({ text: 'No active provider to test.', color: C.red });
              return;
            }
            pushLine({ text: `Testing ${label} — running capability probes (this can take up to a minute)…`, dimColor: true });
            try {
              const result = await runModelCheck(prov, {
                model,
                providerName: prov.name,
                isLocal,
                temperature: opts.cfg.temperature,
                log: (m) => pushLine({ text: m, dimColor: true }),
              });
              const rows = [
                ...result.probes.map((pr) => ({
                  text: `${pr.status === 'pass' ? '✓' : '✗'} [${pr.status}] ${pr.label}: ${pr.detail}`,
                  color: pr.status === 'pass' ? C.green : C.red,
                })),
                { text: `Verdict: ${result.verdict.toUpperCase()}`, color: result.verdict === 'agentic' ? C.green : result.verdict === 'limited' ? C.cyan : C.red },
                { text: `  ${result.recommendation}`, dimColor: true },
                { text: `  (${(result.elapsedMs / 1000).toFixed(1)}s)`, dimColor: true },
              ];
              pushLine({ kind: 'system', text: 'model test', lines: rows });
            } catch (e) {
              pushLine({ text: `Model test failed: ${(e as Error).message}`, color: C.red });
            }
          } catch (error) {
            pushLine({ text: `Model test failed: ${error instanceof Error ? error.message : String(error)}`, color: C.red });
          } finally {
            asyncCommandRef.current = false;
            flushQueueRef.current?.();
          }
        })();
        break;
      }
      if (action) {
        // Direct `/model <label>` switch (exact before unique prefix) — matches the default Shadow
        // shell and the `/model ` autocomplete menu.
        const requested = parts.join(' ');
        const enabled = allEntries.filter((m) => !m.disabled);
        const exact = enabled.find((m) => m.label.toLowerCase() === requested.toLowerCase());
        const prefix = exact ? [] : enabled.filter((m) => m.label.toLowerCase().startsWith(requested.toLowerCase()));
        const match = exact ?? (prefix.length === 1 ? prefix[0] : undefined);
        if (match) {
          void selectModelRef.current?.(match);
          break;
        }
        if (prefix.length > 1) {
          pushLine({
            text: `Ambiguous model "${requested}" — ${prefix.map((m) => m.label).join(', ')}`,
            color: C.red,
          });
          break;
        }
        pushLine({
          text: 'Usage: /model [<label>|list|add <label> <provider> <model> [baseUrl] [--self-hosted]|remove <label>|enable <label>|disable <label>|default <label>|use <label>|test [name]]',
          dimColor: true,
        });
        break;
      }
      const entries = modelEntries(opts.cfg);
      if (entries.length <= 1) {
        pushLine({
          kind: 'system',
          text: 'model',
          lines: [
            { text: `${currentRef.current.provider} / ${currentRef.current.model}`, color: C.cyan },
            { text: 'Use /model add <label> <provider> <model> [baseUrl] [--self-hosted] to add a preset.', dimColor: true },
          ],
        });
        break;
      }
      const rows = modelRows(opts.cfg);
      const active = rows.findIndex(
        (r) =>
          r.kind === 'model' &&
          r.entry.provider === currentRef.current.provider &&
          r.entry.model === currentRef.current.model,
      );
      setPickerIndex(active >= 0 ? active : firstSelectableRow(rows));
      setPickerOpen(true);
      break;
    }
    case '/local': {
      const parsed = splitPresetArgs(arg);
      if (!parsed.ok) {
        pushLine({ text: parsed.message, color: C.red });
        break;
      }
      const parts = parsed.value;
      const action = parts[0] ?? '';
      const allEntries = opts.cfg.models ?? [];
      if (!action || action === 'list' || action === 'show') {
        pushLine({
          kind: 'system',
          text: 'local',
          lines: formatLocalList(allEntries).map((text) => ({ text, dimColor: true })),
        });
        break;
      }
      // `/local test` is advertised in the argument menu ("Launch it and check it answers") but
      // was never handled — it fell through to the unknown-action branch. `/model test` already
      // does exactly this (including ensureLocalServer for a local-served preset), so route to
      // it rather than growing a second copy that would drift.
      if (action === 'test') {
        const target = parts.slice(1).join(' ').trim();
        runSlashCommand(ctx, findSlashCommand('/model')!, `/model test${target ? ` ${target}` : ''}`);
        break;
      }
      if (action === 'add') {
        const parsedAdd = parseLocalAddArgs(parts.slice(1));
        if (!parsedAdd.ok) {
          pushLine({ text: parsedAdd.message, color: C.red });
          break;
        }
        const res = addLocalModel(allEntries, parsedAdd.value);
        if (!res.ok) {
          pushLine({ text: res.message, color: C.red });
          break;
        }
        opts.cfg.models = res.value.models;
        saveGlobalConfig({ models: res.value.models });
        const e = res.value.entry;
        pushLine({
          kind: 'system',
          text: 'local',
          lines: [
            { text: `Added local model: ${e.label}`, color: C.cyan },
            {
              text: e.autoModel && e.baseUrl
                ? `  ${e.baseUrl}  ·  tracks the served model`
                : e.mlx
                  ? `  ${e.mlx}  ·  mlx`
                  : e.vllm
                    ? `  ${e.vllm}  ·  vllm`
                    : `  ${e.gguf}  ·  ctx ${e.ctx}  ·  gpu-layers ${e.gpuLayers}`,
              dimColor: true,
            },
            { text: `  Switch to it now: /local use ${e.label}`, dimColor: true },
          ],
        });
        break;
      }
      if (action === 'remove' || action === 'delete') {
        const res = removeLocalModel(allEntries, parts[1] ?? '');
        if (!res.ok) {
          pushLine({ text: res.message, color: C.red });
          break;
        }
        opts.cfg.models = res.value;
        saveGlobalConfig({ models: res.value });
        pushLine({ text: `Removed local model: ${parts[1]}`, color: C.cyan });
        break;
      }
      if (action === 'use' || action === 'switch') {
        const entry = findModelPreset(
          listLocalModels(allEntries).filter((m) => !m.disabled),
          parts[1] ?? '',
        );
        if (!entry) {
          pushLine({
            text: parts[1] ? `No local model named "${parts[1]}".` : 'Usage: /local use <name>',
            color: C.red,
          });
          break;
        }
        void selectModelRef.current?.(entry); // reuses /model's switch (server spawn + memory intact)
        break;
      }
      pushLine({
        text: 'Usage: /local [list | add <path-to.gguf | mlx-folder | mlx-community/model> [--name <n>] [--ctx <n>] [--gpu-layers <n>] | add --endpoint <http://<host>:<port>/v1> [--name <n>] [--model <id>] | use <name> | remove <name>]',
        dimColor: true,
      });
      break;
    }
    case '/provider': {
      const target = activeTargetRef.current;
      const baseUrl = target.baseUrl;
      // Entry IDENTITY (`opts.cfg.model`), not `currentRef.current.model` — the latter is the wire
      // model, which an autoModel entry re-reads from its endpoint.
      const matches = (m: ModelEntry) => m.provider === currentRef.current.provider && m.model === opts.cfg.model;
      let entry: ModelEntry | undefined;
      try {
        const namedAccount = !opts.cfg.connection && !opts.cfg.profile?.model
          ? opts.cfg.models?.find((m) => matches(m) && m.connection && m.label === opts.cfg.lastModel)
          : undefined;
        const selected = resolveActiveModelPreset({ ...opts.cfg, models: opts.cfg.models ?? [], provider: currentRef.current.provider as ModelEntry['provider'] }, { lastPicked: namedAccount });
        entry = selected?.connection ? selected
          : opts.cfg.models?.find((m) => matches(m) && !m.connection && m.label === opts.cfg.lastModel)
            ?? opts.cfg.models?.find((m) => matches(m) && !m.connection && resolveBaseUrl(m.provider, m.baseUrl) === baseUrl)
            ?? selected;
      } catch (error) {
        pushLine({ text: `Provider configuration: ${error instanceof Error ? error.message : String(error)}`, color: C.red });
        break;
      }
      const connection = entry ? entry.connection : opts.cfg.connection;
      const credential = resolveEntryCredential(entry ?? { provider: currentRef.current.provider, connection }, { vaultIsLocked: vaultExists() && !vaultUnlocked() });
      const hasApiKey = credential.ok && Boolean(credential.apiKey);
      const hasAuthToken = credential.ok && Boolean(credential.authToken);
      const envName = currentRef.current.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
      const source = !credential.ok ? `model credential ${credential.reason}`
        : credential.source === 'connection' ? connection?.kind === 'chatgpt' ? `ChatGPT account: ${connection.profileId}` : 'official Claude Code subscription'
          : credential.source === 'credRef' ? `model vault slot: ${entry?.credRef}`
          : credential.source === 'inline' ? 'model-specific key'
            : process.env[envName] ? envName : `shared provider slot: ${currentRef.current.provider} (check this key belongs to the endpoint)`;
      const total = opts.cfg.models?.length ?? 0;
      const disabled = opts.cfg.models?.filter((m) => m.disabled).length ?? 0;
      pushLine({
        kind: 'system',
        text: 'provider',
        lines: [
          { text: `${currentRef.current.provider}/${currentRef.current.model}`, color: C.cyan },
          { text: `endpoint: ${connection?.kind === 'claude-code' ? 'official Claude Code account service' : baseUrl || '(provider default)'}`, dimColor: true },
          ...(target.selfHosted
            ? [{ text: `temperature: ${formatTemperature(opts.cfg.temperature)} · self-hosted sampling`, dimColor: true }]
            : []),
          { text: connection ? 'auth: subscription connection configured (sign-in not checked)' : `auth: api key ${hasApiKey ? 'present' : 'missing'} · bearer ${hasAuthToken ? 'present' : 'missing'}`, dimColor: true },
          { text: `configured credential source: ${source}`, dimColor: true },
          { text: `presets: ${total} configured${disabled ? ` · ${disabled} disabled` : ''}`, dimColor: true },
          { text: 'Commands: /model list · /model add · /model use <label> · /model default <label>', dimColor: true },
        ],
      });
      break;
    }
    case '/onboard': {
      pushLine({
        kind: 'system',
        text: 'onboard',
        lines: [
          { text: 'Run `shadow onboard` outside the TUI to edit provider credentials.', color: C.cyan },
          { text: 'Onboarding supports `back`/`b` at prompts and saves only after the final connection check.', dimColor: true },
          { text: 'Model presets can be managed live with /model add, /model remove, /model enable, /model disable, and /model default.', dimColor: true },
        ],
      });
      break;
    }
    case '/style': {
      // No arg: cycle (original behavior). With arg: set directly. F08-12: custom styles from
      // .shadow/.claude output-styles dirs join the built-ins in the cycle + validation.
      const styles: OutputStyle[] = ['proactive', 'explanatory', 'learning', 'procedural', ...(customStyleNames() as OutputStyle[])];
      const req = arg.toLowerCase();
      if (req && !(styles as readonly string[]).includes(req)) {
        pushLine({ text: `Unknown style "${arg}". Styles: ${styles.join(', ')}.`, color: C.red });
        break;
      }
      const next = req
        ? (req as OutputStyle)
        : styles[(styles.indexOf(styleRef.current) + 1) % styles.length] ?? 'proactive';
      styleRef.current = next;
      setStyle(next);
      opts.styleState?.setStyle(next);
      void saveGlobalConfig({ lastStyle: next });
      showToast(`Style → ${next}`, 'ok');
      break;
    }
    case '/autonomy': {
      // No arg: cycle (original behavior). With arg: jump straight to a level.
      const req = arg.toLowerCase();
      if (req && !(AUTONOMY_LEVELS as readonly string[]).includes(req)) {
        pushLine({ text: `Unknown autonomy "${arg}". Levels: ${AUTONOMY_LEVELS.join(', ')}.`, color: C.red });
        break;
      }
      const next = req ? (req as AutonomyLevel) : cycleAutonomy(autonomyRef.current);
      setAutonomy(next);
      loopRef.current?.setAutonomy(next);
      showToast(`Autonomy → ${next}`, 'ok');
      break;
    }
    case '/plan': {
      // Runtime plan-mode toggle (1.2) — Shift+Tab is the key form; this is the explicit form
      // with idempotent on/off/status. Driving PlanModeState (not just React state) keeps the
      // badge, the system-prompt block, and the write gate in agreement (/clear's D2 rule).
      const pm = opts.planMode;
      if (!pm) {
        pushLine({ text: 'Plan mode is not available in this session.', dimColor: true });
        break;
      }
      const req = arg.trim().toLowerCase();
      if (req && req !== 'on' && req !== 'off' && req !== 'status') {
        pushLine({ text: 'Usage: /plan [on|off|status] — no argument toggles.', dimColor: true });
        break;
      }
      if (req === 'status') {
        if (!pm.available && !pm.active) {
          pushLine({ text: `Plan mode unavailable — ${pm.unavailableReason}.`, dimColor: true });
          break;
        }
        const snap = pm.snapshot();
        pushLine({
          text: snap.mode === 'planning'
            ? `Plan mode ON${snap.title ? ` — ${snap.title}` : ''} · reads free, writes held · /plan off to resume`
            : 'Plan mode off · writes allowed · /plan on to start planning',
          dimColor: true,
        });
        break;
      }
      const want = req === 'on' ? true : req === 'off' ? false : !pm.active;
      if (want && !pm.available) {
        pushLine({ text: `Plan mode is unavailable because ${pm.unavailableReason}.`, color: C.red });
        break;
      }
      if (want === pm.active) {
        pushLine({ text: want ? 'Plan mode is already on.' : 'Plan mode is already off.', dimColor: true });
        break;
      }
      if (want) {
        pm.enter();
        showToast('Plan mode on — reads free, writes held (/plan off to resume)', 'ok');
      } else {
        pm.exit();
        void saveGlobalConfig({ planMode: false });
        setAutonomy('manual'); // leaving plan restarts at the cautious end of the ring
        loopRef.current?.setAutonomy('manual');
        showToast('Plan mode off — writes allowed, autonomy → manual', 'ok');
      }
      break;
    }
    case '/fast': {
      // `/fast on` / `/fast off` are documented and were silently ignored — the handler always
      // toggled, so a user scripting "make sure fast is on" turned it OFF half the time.
      const want = arg.trim().toLowerCase();
      if (want && want !== 'on' && want !== 'off') {
        pushLine({ text: 'Usage: /fast [on|off] — no argument toggles.', dimColor: true });
        break;
      }
      const next = want === 'on' ? true : want === 'off' ? false : !opts.cfg.fastMode;
      opts.cfg.fastMode = next;
      void saveGlobalConfig({ fastMode: next });
      showToast(`Fast mode → ${next ? 'on' : 'off'} (applies on the next model turn)`, 'ok');
      break;
    }
    case '/effort': {
      // No arg: cycle. With arg: set (validated). Live-applies next turn + persists.
      // A garbage argument used to fall through to the CYCLE, so `/effort hgih` silently set
      // some unrelated level and reported success. Only a bare /effort cycles.
      const parsed = normalizeEffort(arg);
      if (arg.trim() && !parsed) {
        pushLine({ text: `Unknown effort "${arg.trim()}". Use: low, medium, high, xhigh, max — or /effort alone to cycle.`, color: C.red });
        break;
      }
      const next = parsed ?? cycleEffort(effortRef.current);
      setEffort(next);
      showToast(`Effort → ${next} ${effortSymbol(next)} — ${effortDescription(next)} (applies next turn)`, 'ok');
      break;
    }
    case '/compact': {
      if (runningRef.current) {
        pushLine({ text: 'Finish the current turn before compacting.', dimColor: true });
        break;
      }
      if (compactingRef.current) {
        pushLine({ text: 'Already compacting — Esc to cancel.', dimColor: true });
        break;
      }
      pushLine({ text: 'Compacting context… (Esc cancels)', dimColor: true });
      compactingRef.current = true;
      compactAbortRef.current = new AbortController();
      void (async () => {
        const ctl = compactAbortRef.current;
        try {
          const did = await context.maybeSummarize(
            providerRef.current,
            currentRef.current.model,
            true,
            ctl?.signal,
            { temperature: opts.cfg.temperature },
          );
          if (ctl?.signal.aborted) {
            pushLine({ text: 'Compaction cancelled — context unchanged.', dimColor: true });
          } else if (did === 'summarized') {
            pushLine({ text: 'Context compacted — earlier turns summarized.', color: C.cyan });
          } else if (did === 'truncated') {
            sessionLogRef.current.record({ kind: 'compaction_degraded', mode: 'truncated', source: 'manual' });
            const reason = context.takeFailureReason();
            pushLine({
              text:
                `Summarizer unavailable${reason ? ` (${reason})` : ''} — context reclaimed by dropping the oldest tool results ` +
                '(re-read any file you still need).',
              color: C.yellow,
            });
          } else if (did === 'failed' || did === 'failed-short-history') {
            sessionLogRef.current.record({ kind: 'compaction_degraded', mode: did, source: 'manual' });
            if (did === 'failed-short-history') {
              // No model call happened; the remedy is a smaller active turn, not a different model.
              pushLine({
                text:
                  'Nothing to summarize — every message is pinned or part of the turn being answered. ' +
                  'Finish or /clear this turn first.',
                color: C.yellow,
              });
            } else {
              const reason = context.takeFailureReason();
              pushLine({
                text: `Compaction failed${reason ? ` — ${reason}` : ''}. Nothing left to reclaim. Try /clear.`,
                color: C.red,
              });
            }
          } else {
            pushLine({ text: 'Nothing to compact yet.', dimColor: true });
          }
        } catch (e) {
          pushLine(
            ctl?.signal.aborted
              ? { text: 'Compaction cancelled — context unchanged.', dimColor: true }
              : { text: `Compact failed: ${(e as Error).message}`, color: C.red },
          );
        } finally {
          compactingRef.current = false;
          compactAbortRef.current = null;
          // Anything typed while the lock was held is queued but has no turn-end to flush it —
          // compaction finishing IS that moment.
          flushQueueRef.current?.();
        }
      })();
      break;
    }
    case '/cost':
    case '/usage': {
      const u = lastUsageRef.current;
      const sIn = sessionInTokRef.current;
      const sOut = sessionOutTokRef.current;
      if (!u && sIn === 0 && sOut === 0) {
        pushLine({ text: 'No usage recorded yet this session.', dimColor: true });
        break;
      }
      // P1B-03: SESSION totals (summed across every turn + sub-agents) are the headline; the
      // last turn is a separate line. The old readout showed only the last turn but labeled it
      // "(session)" — a mislabel that undercounted multi-turn sessions.
      const lines: BannerLine[] = [
        { text: `Session (${sessionTurnsRef.current} turn${sessionTurnsRef.current === 1 ? '' : 's'}): ${sIn.toLocaleString()} in · ${sOut.toLocaleString()} out · ${(sIn + sOut).toLocaleString()} total` },
        // Local / unpriced models never accrue cost — say so instead of a fake-precision
        // $0.0000 (founder decision 2026-07-16: no dollar readouts on local models).
        sessionCostRef.current > 0
          ? { text: `Session cost: $${sessionCostRef.current.toFixed(4)}`, color: C.cyan }
          : { text: 'Session cost: none — local/unpriced model', dimColor: true },
      ];
      if (u) {
        lines.push({ text: `Last turn:    ${u.inputTokens.toLocaleString()} in · ${u.outputTokens.toLocaleString()} out${u.costUSD > 0 ? ` · $${u.costUSD.toFixed(4)}` : ''}`, dimColor: true });
      }
      pushLine({ kind: 'system', text: 'cost', lines });
      break;
    }
    case '/connections': {
      // P2-01: the session-scoped view of the egress receipt (`shadow egress` reads the
      // persistent log from a fresh process; this shows the live in-memory aggregate).
      const rows = egressSummary();
      if (rows.length === 0) {
        pushLine({ text: 'No egress recorded yet this session — nothing has left the box.', dimColor: true });
        break;
      }
      const lines: BannerLine[] = [
        { text: `Connections this session (${rows.length} host${rows.length === 1 ? '' : 's'}) — full receipt: \`shadow egress\``, bold: true },
      ];
      for (const r of rows) {
        const counts = [
          r.allowed > 0 ? `${r.allowed} allowed` : '',
          r.denied > 0 ? `${r.denied} denied` : '',
          // P3-08 Phase 2: tool fetches made OUTSIDE the egress allowlist (quarantine).
          r.flagged > 0 ? `${r.flagged} ⚑ outside allowlist` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const seen = new Date(r.lastSeen).toLocaleTimeString();
        lines.push({
          text: `  ${r.host}  —  ${counts} · ${[...r.purposes].sort().join(', ')} · ${seen}`,
          color: r.denied > 0 || r.flagged > 0 ? C.yellow : undefined,
          dimColor: r.denied === 0 && r.flagged === 0,
        });
      }
      lines.push({ text: 'Every outbound request flows the egress broker; --offline denies all non-local egress.', dimColor: true });
      pushLine({ kind: 'system', text: 'connections', lines });
      break;
    }
    case '/resume': {
      if (runningRef.current) {
        pushLine({ text: 'Finish the current turn before resuming.', dimColor: true });
        break;
      }
      const sessions = listResumableSessions(opts.workspaceRoot);
      if (!sessions.length) {
        pushLine({ text: 'No resumable sessions found.', dimColor: true });
        break;
      }
      // F02-04: bare /resume used to silently auto-pick the newest session — with several
      // candidates that is a coin flip the user never sees. Auto-pick ONLY when there is
      // exactly one; otherwise open the picker menu (the same one typing `/resume ` opens) so
      // the choice is explicit.
      if (!arg && sessions.length > 1) {
        setComposer('/resume ', '/resume '.length);
        pushLine({
          text: `${sessions.length} resumable sessions — pick one below (Esc closes the menu).`,
          dimColor: true,
        });
        break;
      }
      const matches = resolveSessionMatches(sessions, arg);
      if (matches.length > 1) {
        setComposer(`/resume ${arg}`, `/resume ${arg}`.length);
        pushLine({ text: `${matches.length} matching sessions — choose one below.`, dimColor: true });
        break;
      }
      const pick = matches[0];
      if (!pick) {
        pushLine({ text: `No session matching "${arg}".`, dimColor: true });
        break;
      }
      try {
        const { context: resumed, state } = resumeSession(pick.path, {
          contextBudget: opts.cfg.contextBudget,
          triggerRatio: opts.cfg.summarizeTriggerRatio,
          keepLastTurns: opts.cfg.keepLastTurns,
          bindingsDir: opts.harnessBindingsDir,
        });
        const harnessBoundary = inProcessResumeHarnessMessage(opts.harness, state.harness, pick.id);
        if (harnessBoundary) {
          pushLine({ text: harnessBoundary, color: C.red });
          break;
        }
        const previous = sessionLogRef.current;
        const log = SessionLog.open(opts.workspaceRoot);
        if (opts.harness) {
          recordSessionHarnessBinding(log.path, opts.harness, {
            bindingsDir: opts.harnessBindingsDir,
          });
        }
        log.setTitle(SessionLog.titleFor(pick.path));
        log.bindSessionState(context, () => captureSessionState(opts));
        sessionLogRef.current = log;
        previous.close?.();
        context.loadState(resumed.exportState());
        restoreSessionState(opts, state);
        firstRef.current = context.messages().length === 0;
        // Repaint BEFORE the confirmation line, so the notice sits at the bottom of the
        // conversation it is describing rather than above a stale one.
        repaintFromContextRef.current?.();
        // Seed THIS session's log with the restored context. `/export` reads the CURRENT log
        // file, which is brand new after a resume — so exporting a resumed session produced a
        // file containing nothing but frontmatter, silently losing the very conversation the
        // user had just restored in order to keep working on it.
        try {
          sessionLogRef.current.recordSnapshot(context, 0);
          sessionLogRef.current.record({ kind: 'resumed_from', sessionId: pick.id, path: pick.path });
          opts.consultations?.adopt(sessionLogRef.current, pick.path);
        } catch {
          /* a log that cannot be written must not fail the resume itself */
        }
        // The seeded turn-0 snapshot appended to the log — re-list so a /rewind right after
        // the resume sees the resumed lineage (the size-keyed gate makes this cheap).
        refreshRewindTurns();
        pushLine({
          text: `Resumed ${pick.title} · ${pick.id} (${context.messages().length} messages).`,
          color: C.cyan,
        });
        // A different session is a different grant scope: "approve run_shell for this session"
        // must not silently carry into the one just loaded.
        sessionApprovalsRef.current.clear();
        sessionReadTrackerRef.current.clear();
        // F08-11: "While you were away" recap — one non-streaming summary of the restored
        // conversation via the CURRENT provider. Opt-in (cfg.resumeRecap), silent on any error
        // or if there's too little to summarize; never blocks the resume itself.
        if (opts.cfg.resumeRecap && context.messages().length >= 6) void showResumeRecap();
      } catch (e) {
        pushLine({ text: `Resume failed: ${(e as Error).message}`, color: C.red });
      }
      break;
    }
    case '/rename': {
      const title = normalizeSessionTitle(arg);
      if (!title) {
        pushLine({ text: 'Usage: /rename <session name>', dimColor: true });
      } else if (!sessionLogRef.current.setTitle(title)) {
        pushLine({ text: 'Could not save the session name.', color: C.red });
      } else {
        pushLine({ text: `Session named ${title}`, color: C.cyan });
      }
      break;
    }
    case '/rewind': {
      if (runningRef.current) {
        pushLine({ text: 'Finish the current turn before rewinding.', dimColor: true });
        break;
      }
      // F08-07: /rewind [turn-index] [--code-only|--chat-only]. Bare /rewind opens the picker.
      const rwParts = (arg ?? '').split(/\s+/).filter(Boolean);
      const rwFlags = rwParts.filter((p) => p.startsWith('--'));
      const badFlag = rwFlags.find((f) => f !== '--code-only' && f !== '--chat-only');
      if (badFlag) {
        pushLine({
          text: `Unknown flag ${badFlag}. Usage: /rewind <turn-index> [--code-only|--chat-only]`,
          color: C.red,
        });
        break;
      }
      if (new Set(rwFlags).size === 2) {
        pushLine({ text: '--code-only and --chat-only are mutually exclusive.', color: C.red });
        break;
      }
      const rwScope: 'code' | 'chat' | undefined = rwFlags.includes('--code-only')
        ? 'code'
        : rwFlags.includes('--chat-only')
          ? 'chat'
          : undefined;
      const rwTurnArg = rwParts.find((p) => !p.startsWith('--'));
      refreshRewindTurns(); // the list must reflect anything appended since the last turn end
      const rwTurns = rewindableTurnsRef.current;
      if (!rwTurnArg) {
        if (!rwTurns.length) {
          pushLine({ text: 'Nothing to rewind to yet — no turns this session.', dimColor: true });
          break;
        }
        // The /resume pattern: auto-pick ONLY when there is exactly one candidate; otherwise
        // open the picker menu (the same one typing `/rewind ` opens) so the choice is
        // explicit — each row names the turn by the prompt that produced it.
        if (rwTurns.length > 1) {
          const stem = rwScope ? `/rewind --${rwScope}-only ` : '/rewind ';
          setComposer(stem, stem.length);
          pushLine({
            text: `${rwTurns.length} turns to rewind to — pick one below (Esc closes the menu).`,
            dimColor: true,
          });
          break;
        }
      }
      const turnIndex = rwTurnArg ? Number(rwTurnArg) : (rwTurns[0]?.turn ?? NaN);
      // STRICT validation: an explicit turn must be an integer AND one the log actually has a
      // snapshot for. The old path silently clamped any number (3.7, 999) to the nearest
      // known turn, so "/rewind 12" could land on turn 2 with no word about it.
      if (!Number.isInteger(turnIndex) || turnIndex < 0) {
        pushLine({
          text: 'Usage: /rewind <turn-index> [--code-only|--chat-only] (0 = first assistant turn).',
          dimColor: true,
        });
        break;
      }
      if (!rwTurns.some((t) => t.turn === turnIndex)) {
        const avail = rwTurns.map((t) => t.turn).sort((a, b) => a - b).join(', ');
        pushLine({
          text: `No snapshot for turn ${turnIndex}. Rewindable turns: ${avail || 'none yet'}.`,
          color: C.red,
        });
        break;
      }
      try {
        const { context: rewound, restoredFiles, deletedFiles, partialFiles, turn, snapshotOffset } = rewindToTurn(
          sessionLogRef.current.path,
          turnIndex,
          opts.workspaceRoot,
          {
            contextBudget: opts.cfg.contextBudget,
            triggerRatio: opts.cfg.summarizeTriggerRatio,
            keepLastTurns: opts.cfg.keepLastTurns,
            scope: rwScope,
          },
        );
        if (rewound) {
          context.loadState(rewound.exportState());
          // Chat rewind can remove the read that justified a later edit. Drop all read evidence
          // so the next mutation must establish it again in the surviving conversation.
          sessionReadTrackerRef.current.clear();
          // F08-07: make the REWOUND state durable — append a snapshot for the rewound turn so
          // a later /resume resurrects the post-rewind conversation instead of the pre-rewind
          // one (rewindToTurn's pick is latest-append-wins). This also makes the rewind itself
          // a rewind target. --code-only leaves the conversation untouched → no snapshot.
          const liveLog = sessionLogRef.current;
          try {
            const durableSnapshotOffset = statSync(liveLog.path).size;
            liveLog.recordSnapshot(rewound, turn);
            if (statSync(liveLog.path).size > durableSnapshotOffset) {
              liveLog.record({
                kind: 'rewound_to',
                turn,
                sourceSnapshotOffset: snapshotOffset,
                durableSnapshotOffset,
              });
            }
          } catch {
            /* rewind succeeded; a log write failure is already tracked by SessionLog */
          }
          firstRef.current = context.messages().length === 0;
          repaintFromContextRef.current?.();
          refreshRewindTurns(); // the appended snapshot changed the turn's backing state
        }
        pushLine({
          kind: 'system',
          text: 'rewind',
          lines: [
            {
              text:
                rwScope === 'code'
                  ? `Rewound workspace files to turn ${turn} (conversation untouched).`
                  : rwScope === 'chat'
                    ? `Rewound conversation to turn ${turn} (${context.messages().length} messages; files untouched).`
                    : `Rewound to turn ${turn} (${context.messages().length} messages).`,
              color: C.cyan,
            },
            ...(rwScope !== 'chat' && restoredFiles.length
              ? [{ text: `Restored ${restoredFiles.length} file(s): ${restoredFiles.join(', ')}`, dimColor: true }]
              : []),
            ...(rwScope !== 'chat' && deletedFiles.length
              ? [{ text: `Removed ${deletedFiles.length} file(s) created after that turn: ${deletedFiles.join(', ')}`, dimColor: true }]
              : []),
            ...(rwScope !== 'chat' && partialFiles.length
              ? [{
                  text: `${partialFiles.length} file(s) only PARTIALLY restored (oldest backup missing — they stay at a newer state): ${partialFiles.join(', ')}`,
                  color: C.yellow,
                }]
              : []),
            ...(rwScope !== 'chat' && !restoredFiles.length && !deletedFiles.length && !partialFiles.length
              ? [{ text: 'No file checkpoints to restore for that turn.', dimColor: true }]
              : []),
          ],
        });
        // F08-07: prefill the composer with the prompt of the first UNDONE turn — the one just
        // after the rewind point — so it can be tweaked and re-sent, which is the point of
        // rewinding. Skipped for --code-only (the conversation did not move).
        if (rwScope !== 'code') {
          const redo = rwTurns.filter((t) => t.turn > turn).sort((a, b) => a.turn - b.turn)[0];
          if (redo?.prompt) setComposer(redo.prompt, redo.prompt.length);
        }
      } catch (e) {
        pushLine({ text: `Rewind failed: ${(e as Error).message}`, color: C.red });
      }
      break;
    }
    case '/fork': {
      if (runningRef.current) {
        pushLine({ text: 'Finish the current turn before forking.', dimColor: true });
        break;
      }
      try {
        const source = sessionLogRef.current;
        const sourceId = SessionLog.sessionIdFromPath(source.path);
        const { log, forkId } = forkSession(source, opts.workspaceRoot);
        if (opts.harness) {
          recordSessionHarnessBinding(log.path, opts.harness, {
            bindingsDir: opts.harnessBindingsDir,
          });
        }
        sessionLogRef.current = log;
        if (opts.workCenter) recordWorkCenterSnapshot(log, opts.workCenter.snapshot());
        // A different session id is a different grant scope — /resume parity: "approve for
        // this session" must not silently carry into the fork.
        sessionApprovalsRef.current.clear();
        sessionReadTrackerRef.current.clear();
        // New log path → the /rewind menu must now list the FORK's lineage (not the source's).
        refreshRewindTurns();
        pushLine({
          kind: 'system',
          text: 'fork',
          lines: [
            { text: `Forked → session ${forkId} (source ${sourceId} left untouched).`, color: C.cyan },
            { text: 'New turns and /rewind now live in the fork.', dimColor: true },
          ],
        });
      } catch (e) {
        pushLine({ text: `Fork failed: ${(e as Error).message}`, color: C.red });
      }
      break;
    }
    case '/init': {
      const target = join(opts.workspaceRoot, 'SHADOW.md');
      if (existsSync(target)) {
        pushLine({ text: 'SHADOW.md already exists — not overwritten.', dimColor: true });
        break;
      }
      const seed =
        'You are Shadow working in this project.\n\n' +
        'Add project-specific conventions, build commands, and hard rules here.\n';
      // An unwritable workspace (read-only mount, permissions, a full disk) threw straight out
      // of the slash dispatcher and took the whole TUI down — losing the session over a failed
      // file write. Report it like every other command failure instead.
      try {
        writeFileSync(target, seed, 'utf8');
        pushLine({ text: `Created ${target}`, color: C.cyan });
      } catch (e) {
        pushLine({ text: `Could not create ${shortPath(target)}: ${(e as Error).message}`, color: C.red });
      }
      break;
    }
    case '/agents': {
      // `/agents kill <id|all>` cancels a running BACKGROUND sub-agent (F10-02 cancellation);
      // bare `/agents` lists LIVE agents (running now) then the available definitions.
      const parts = arg.split(/\s+/).filter(Boolean);
      if (parts[0] === 'kill') {
        const target = parts[1];
        const live = [...subAgents.values()].filter((a) => a.background && !a.done);
        if (!live.length) {
          pushLine({ text: 'No background agents are running.', dimColor: true });
          break;
        }
        if (!target) {
          pushLine({ text: 'Usage: /agents kill <id|all>. Running: ' + live.map((a) => a.taskId).join(', '), dimColor: true });
          break;
        }
        if (target === 'all') {
          bus.emit({ type: 'cancel_subagent', taskId: '*' });
          pushLine({ text: `Cancelling ${live.length} background agent${live.length === 1 ? '' : 's'}…`, color: C.yellow });
          break;
        }
        const match = live.find((a) => a.taskId === target || a.taskId.endsWith(target));
        if (!match) {
          pushLine({ text: `No running background agent matches "${target}".`, color: C.red });
          break;
        }
        bus.emit({ type: 'cancel_subagent', taskId: match.taskId });
        pushLine({ text: `Cancelling ${match.subagentType} (${match.taskId})…`, color: C.yellow });
        break;
      }
      const live = [...subAgents.values()];
      const defs = loadAgentDefs(opts.workspaceRoot);
      const lines: BannerLine[] = [];
      if (live.length) {
        lines.push({ text: 'Running now:', color: C.cyan });
        for (const a of live) {
          // F06-10: a queued agent is NOT running — it holds no slot and runs no tools.
          const state = a.done
            ? a.ok === false ? 'failed' : 'done'
            : a.queued
              ? 'queued (waiting for a slot)'
              : a.tool
                ? `${a.tool}`
                : 'running';
          lines.push({ text: `  ${a.subagentType.padEnd(14)} ${a.taskId}${a.background ? ' [bg]' : ''} · ${state}`, dimColor: true });
        }
        lines.push({ text: `  (/agents kill <id|all> to cancel a background agent)`, dimColor: true });
        lines.push({ text: 'Definitions:', color: C.cyan });
      }
      for (const d of defs) {
        lines.push({ text: `  ${d.name.padEnd(14)} ${d.description}${d.builtin ? ' (built-in)' : ''}`, dimColor: true });
      }
      pushLine({ kind: 'system', text: 'agents', lines });
      break;
    }
    case '/work': {
      if (!opts.workCenter || !opts.bgRegistry) {
        pushLine({ text: 'Work Center is unavailable in this session.', color: C.red });
        break;
      }
      const result = executeWorkCommand(arg, {
        workCenter: opts.workCenter,
        bus,
        bgRegistry: opts.bgRegistry,
        workHistory: opts.workHistory,
      });
      if (result.error) {
        pushLine({ text: result.error, color: C.red });
      } else {
        pushLine({
          kind: 'system',
          text: 'work',
          lines: result.lines.map((text) => ({ text, dimColor: true })),
        });
      }
      break;
    }
    case '/skills': {
      const [sub = '', name = '', ...rest] = arg.trim().split(/\s+/);
      try {
        if (sub === 'pending') {
          pushLine({ kind: 'system', text: 'skill candidates', lines: pendingSkillLines().map((text) => ({ text: `  ${text}`, dimColor: true })) });
          break;
        }
        if (sub === 'show' || sub === 'validate') {
          if (!name) throw new Error(`usage: /skills ${sub} <name>`);
          const rows = sub === 'show' ? inspectSkillCandidateLines(name) : validateSkillCandidateLines(name);
          pushLine({ kind: 'system', text: `skill ${sub}`, lines: rows.map((text) => ({ text: `  ${text}`, dimColor: true })) });
          break;
        }
        if (sub === 'activate') {
          if (!name) throw new Error('usage: /skills activate <name>');
          pushLine({ text: activateSkillCandidate(name), color: C.green });
          break;
        }
        if (sub === 'reject') {
          if (!name) throw new Error('usage: /skills reject <name> <reason>');
          pushLine({ text: rejectSkillCandidate(name, rest.join(' ')), color: C.yellow });
          break;
        }
        if (sub === 'rollback') {
          const generation = Number(rest[0]);
          if (!name || !Number.isSafeInteger(generation) || generation < 1) {
            throw new Error('usage: /skills rollback <name> <generation>');
          }
          pushLine({ text: rollbackActiveSkill(name, generation), color: C.yellow });
          break;
        }
        // W2: per-skill enable/disable (global-only config, next-session effect).
        if (sub === 'enable' || sub === 'disable') {
          if (!name) throw new Error(`usage: /skills ${sub} <name>`);
          try {
            pushLine({ text: setSkillEnabled(name, sub === 'enable'), color: sub === 'enable' ? C.green : C.yellow });
          } catch (error) {
            pushLine({ text: (error as Error).message, color: C.red });
          }
          break;
        }
        // W3: explicit operator invocation of a skill from the session snapshot.
        if (sub === 'run') {
          if (!name) throw new Error('usage: /skills run <name>');
          const catalog = opts.skills ?? discoverSkills(opts.workspaceRoot);
          const resolved = resolveSkillByName(catalog, name);
          if ('error' in resolved) {
            pushLine({ text: resolved.error, color: C.red });
            break;
          }
          if (resolved.disabled) {
            pushLine({ text: `skill "${resolved.entry.name}" is operator-disabled — re-enable with /skills enable ${resolved.entry.name} first.`, color: C.red });
            break;
          }
          if (resolved.entry.userInvocation === false) {
            pushLine({ text: `skill "${resolved.entry.name}" declares user-invocable: false — model-only skill; ask it to load the skill instead.`, color: C.red });
            break;
          }
          const prompt = buildSkillInvocationPrompt(resolved.entry);
          if (runningRef.current) queueDeferred(prompt);
          else startTurnRef.current?.(prompt);
          break;
        }
        if (sub && sub !== 'list') {
          throw new Error('usage: /skills [list|run <name>|enable <name>|disable <name>|pending|show <name>|validate <name>|activate <name>|reject <name> <reason>|rollback <name> <generation>]');
        }
      } catch (error) {
        pushLine({ text: (error as Error).message, color: C.red });
        break;
      }
      const skills = opts.skills ?? discoverSkills(opts.workspaceRoot);
      const disabledList = listDisabledSkills();
      pushLine({
        kind: 'system',
        text: 'skills',
        lines: [
          ...(skills.length
            ? skills.slice(0, 30).map((s) => ({
                text: `  ${s.name.padEnd(18)} ${shortPath(s.path)} — ${s.description}`,
                dimColor: true,
              }))
            : [{ text: 'No repo skills found under skills/ or .shadow/skills/.', dimColor: true }]),
          ...(disabledList.length ? [{ text: `  Operator-disabled (hidden from model + user until re-enabled): ${disabledList.join(', ')}`, dimColor: true }] : []),
        ],
      });
      break;
    }
    case '/learn': {
      if (!opts.registry.get('skill_manage')) {
        pushLine({ text: 'Learning is unavailable because this harness hides skill_manage.', color: C.red });
        break;
      }
      const focus = arg.trim() || 'the reusable workflow that just succeeded in this session';
      const prompt =
        `Review ${focus}. Extract only reusable procedure supported by local session/artifact/test evidence. ` +
        'Separate observations, operator choices, inferences, and untested claims. If the evidence is sufficient, ' +
        'use skill_manage to draft or update a concise SKILL.md candidate with evidence-backed claims and a real ' +
        'validation or replay receipt. Do not activate it; activation belongs to the user through /skills activate. ' +
        'If evidence is insufficient, state what validation is still needed instead of inventing a skill.';
      if (runningRef.current) queueDeferred(prompt);
      else startTurnRef.current?.(prompt);
      break;
    }
    case '/workflows': {
      const lines = workflowInventory(opts.workspaceRoot);
      pushLine({
        kind: 'system',
        text: 'workflows',
        lines: lines.length
          ? lines.map((text, i) => ({ text, color: i === 0 ? C.cyan : undefined, dimColor: i !== 0 }))
          : [{ text: 'No workflow files found under .shadow/workflows or ~/.shadow/workflows.', dimColor: true }],
      });
      break;
    }
    case '/plugins': {
      const sub = arg.trim().split(/\s+/);
      if (sub[0] === 'enable' || sub[0] === 'disable') {
        const name = sub[1] ?? '';
        if (!name) {
          pushLine({ text: `usage: /plugins ${sub[0]} <name>`, dimColor: true });
          break;
        }
        try {
          const info = setPluginEnabled(name, sub[0] === 'enable');
          pushLine({
            text:
              sub[0] === 'enable'
                ? `enabled plugin "${info.name}" — start a new session (or restart) to load its content.`
                : `disabled plugin "${info.name}" — start a new session (or restart) to unload its content.`,
            color: sub[0] === 'enable' ? C.green : C.yellow,
          });
        } catch (err) {
          pushLine({ text: (err as Error).message, color: C.red });
        }
        break;
      }
      const plugins = listPlugins();
      const lines: BannerLine[] = [];
      if (!plugins.length) {
        lines.push({ text: 'No plugins installed. `shadow plugin add <git-url | path>` installs one (disabled until enabled).', dimColor: true });
      }
      for (const p of plugins) {
        const counts =
          PLUGIN_CONTENT_DIRS.filter((k) => p.counts[k] > 0)
            .map((k) => `${p.counts[k]} ${k}`)
            .join(' · ') || 'no content';
        const prov =
          p.meta.source.kind === 'git'
            ? `${p.meta.source.url}${p.meta.source.commit ? ` @ ${p.meta.source.commit.slice(0, 12)}` : ''}`
            : p.meta.source.path;
        lines.push({
          text: `${p.meta.enabled ? '●' : '○'} ${p.name} v${displaySafe(p.manifest.version, 64)} [${p.meta.enabled ? 'enabled' : 'disabled'}] — ${displaySafe(p.manifest.description, 300)}`,
          color: p.meta.enabled ? C.green : C.yellow,
        });
        lines.push({ text: `    ${counts} · from ${displaySafe(prov, 320)}`, dimColor: true });
      }
      const offers = listNamedEntries(join(opts.workspaceRoot, '.shadow', 'plugins'));
      if (offers.length) {
        lines.push({
          text: `workspace offers: ${offers.join(', ')} — a repo can only OFFER a plugin; install it with \`shadow plugin add <path>\`.`,
          dimColor: true,
        });
      }
      lines.push({ text: 'plugins are DATA-only bundles: commands · output-styles · skills · agents · workflows (never hooks/MCP).', dimColor: true });
      lines.push({ text: '/plugins enable <name> · /plugins disable <name> · CLI: shadow plugin add|list|remove|search', dimColor: true });
      pushLine({ kind: 'system', text: 'plugins', lines });
      break;
    }
    case '/harness': {
      const [sub = 'list', id = ''] = arg.trim().split(/\s+/, 2);
      try {
        if (sub === 'enable' || sub === 'disable' || sub === 'use') {
          const next = updateHarnessSelection(sub, id);
          pushLine({
            text:
              `Harness add-ons for new sessions: ${next.join(', ') || '(Security foundation only)'}. ` +
              'The current session is unchanged.',
            color: C.green,
          });
          break;
        }
        if (sub !== 'list' && sub !== 'show') {
          throw new Error('usage: /harness [list|show <id>|enable <id>|disable <id>|use <id|security>]');
        }
        const rows = sub === 'show'
          ? harnessDetailLines(id)
          : harnessInventoryLines(opts.harness?.addons.map((addon) => addon.id) ?? []);
        pushLine({
          kind: 'system',
          text: 'harness',
          lines: rows.map((text) => ({ text: `  ${text}`, dimColor: true })),
        });
      } catch (error) {
        pushLine({ text: (error as Error).message, color: C.red });
      }
      break;
    }
    case '/memory': {
      const mem = ProjectMemory.load(opts.workspaceRoot);
      const [action = '', key = '', ...value] = arg.trim().split(/\s+/).filter(Boolean);
      try {
        if (action === 'set' && key && value.length) {
          mem.set(key, value.join(' '), { author: 'user', source: 'terminal /memory' });
        } else if (action === 'delete' && key) {
          mem.delete(key);
        } else if (action && !['list', 'show'].includes(action)) {
          pushLine({ text: 'Usage: /memory [list|show <key>|set <key> <value>|delete <key>]', dimColor: true });
          break;
        }
      } catch (error) {
        pushLine({ text: (error as Error).message, color: C.red });
        break;
      }
      const entries = mem.entries().filter((entry) => action !== 'show' || !key || entry.key === key);
      if (!entries.length) {
        pushLine({ text: 'No memory facts stored yet.', dimColor: true });
        break;
      }
      pushLine({
        kind: 'system',
        text: 'memory',
        lines: entries.flatMap((entry) => [
          { text: `  ${entry.key}: ${entry.value}`, dimColor: true },
          {
            text: `    ${entry.author} · ${entry.source ?? 'source unspecified'} · ${entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : 'date unknown'}`,
            dimColor: true,
          },
        ]),
      });
      break;
    }
    case '/tasks': {
      if (arg.toLowerCase() === 'clear') {
        opts.todoList?.write([]);
        setTodoItems([]);
        pushLine({ text: 'Task list cleared.', dimColor: true });
        break;
      }
      const items = opts.todoList?.snapshot() ?? todoItems;
      if (!items.length) {
        pushLine({ text: 'No live tasks. The agent will create a task list for larger jobs.', dimColor: true });
        break;
      }
      const mark = (status: TodoItem['status']) => (status === 'completed' ? 'done' : status === 'in_progress' ? 'active' : 'todo');
      pushLine({
        kind: 'system',
        text: 'tasks',
        lines: items.map((item, i) => ({
          text: `${String(i + 1).padStart(2)}. [${mark(item.status)}] ${item.subject}${item.description ? ` — ${item.description}` : ''}`,
          color: item.status === 'in_progress' ? C.yellow : undefined,
          dimColor: item.status === 'completed',
        })),
      });
      break;
    }
    case '/permissions': {
      const argLine = arg;
      const result = applyPermissionCommand(opts.cfg.permissionRules ?? [], argLine);
      if (!result.ok) {
        pushLine({ text: result.message, color: C.red });
        break;
      }
      if (result.rules !== opts.cfg.permissionRules && argLine.trim() && argLine.trim().toLowerCase() !== 'list') {
        try {
          persistPermissionRules(opts.workspaceRoot, result.rules);
          opts.cfg.permissionRules = result.rules;
          loopRef.current?.setPermissionRules(result.rules);
        } catch (error) {
          pushLine({ text: `Could not save permissions: ${(error as Error).message}`, color: C.red });
          break;
        }
      }
      pushLine({
        kind: 'system',
        text: 'permissions',
        lines: result.message.split('\n').map((line) => ({ text: `  ${line}`, dimColor: true })),
      });
      break;
    }
    case '/context': {
      // Category breakdown of the context window: which message type is
      // consuming tokens, plus actionable token-saving suggestions.
      const total = context.estimateTokens(providerRef.current);
      const breakdown = categorizeContext(context.messages(), total, opts.cfg.contextBudget);
      const pct = Math.round(breakdown.pct * 100);
      const barLen = 24;
      const filled = Math.min(barLen, Math.round(breakdown.pct * barLen));
      const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);
      const fmt = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);
      const tips = contextSuggestions(breakdown);
      pushLine({
        kind: 'system',
        text: 'context',
        lines: [
          { text: `Context  ${bar}  ${pct}% · ${fmt(breakdown.total)} / ${fmt(opts.cfg.contextBudget)} tokens`, color: breakdown.pct > 0.75 ? C.yellow : C.cyan },
          ...breakdown.categories.map((c) => ({
            text: `  ${c.label.padEnd(14)} ${fmt(c.tokens)}`.trimEnd(),
            dimColor: true,
          })),
          ...(breakdown.overheadTokens > 0
            ? [{ text: `  ${'system + tools'.padEnd(14)} ${fmt(breakdown.overheadTokens)}`, dimColor: true }]
            : []),
          ...tips.map((t) => ({
            text: `${t.severity === 'critical' ? '✖' : t.severity === 'warn' ? '⚠' : '›'} ${t.title}${t.savings ? ` — save ~${fmt(t.savings)}` : ''}`,
            color: t.severity === 'critical' ? C.red : t.severity === 'warn' ? C.yellow : undefined,
            dimColor: t.severity === 'info',
          })),
        ],
      });
      break;
    }
    case '/export': {
      // `/export [path]` → markdown (existing); `/export html [path]` → standalone HTML.
      const [first, ...rest] = arg.split(/\s+/);
      const html = first?.toLowerCase() === 'html';
      const outArg = html ? rest.join(' ') : arg;
      try {
        const { path, bytes } = exportSession({
          sessionPath: sessionLogRef.current.path,
          workspaceRoot: opts.workspaceRoot,
          outPath: outArg || undefined,
          format: html ? 'html' : 'markdown',
          meta: {
            version: opts.version,
            workspaceRoot: opts.workspaceRoot,
            provider: currentRef.current.provider,
            model: currentRef.current.model,
            style: styleRef.current,
            autonomy: autonomyRef.current,
            sessionPath: sessionLogRef.current.path,
            exportedAt: new Date().toISOString(),
          },
        });
        pushLine({ text: `Exported ${bytes} bytes → ${shortPath(path)}`, color: C.cyan });
      } catch (e) {
        pushLine({ text: `Export failed: ${(e as Error).message}`, color: C.red });
      }
      break;
    }
    case '/copy': {
      const req = arg.trim().toLowerCase();
      if (req && req !== 'code') {
        pushLine({ text: 'Usage: /copy [code]', dimColor: true });
        break;
      }
      // Copy the last assistant answer (or `/copy code` → its last fenced code
      // block) to the system clipboard. Read-only and safe mid-turn. Also on
      // Alt+C.
      copyLast(req === 'code' ? 'code' : 'answer');
      break;
    }
    case '/sessions': {
      // F02-04: an INVENTORY of what /resume can load — the picker menu is only reachable by
      // typing `/resume ` and waiting for a completion, and there was no way to just look.
      const sessions = listResumableSessions(opts.workspaceRoot);
      if (!sessions.length) {
        pushLine({ text: 'No resumable sessions in this workspace yet.', dimColor: true });
        break;
      }
      const currentId = sessionLogRef.current.path ? SessionLog.sessionIdFromPath(sessionLogRef.current.path) : '';
      const SHOWN = 50;
      pushLine({
        kind: 'system',
        text: 'sessions',
        lines: [
          { text: `Resumable sessions (${sessions.length}) — /resume <id> to load one`, bold: true },
          ...sessions.slice(0, SHOWN).map((s) => ({
            text: `  ${s.id === currentId ? '▸ ' : '  '}${s.title} · ${s.id}`,
            color: s.id === currentId ? C.cyan : undefined,
            dimColor: s.id !== currentId,
          })),
          ...(sessions.length > SHOWN
            ? [{ text: `  …and ${sessions.length - SHOWN} more — /resume <id-prefix> reaches them`, dimColor: true }]
            : []),
        ],
      });
      break;
    }
    case '/session': {
      const messages = context.messages().length;
      const id = sessionLogRef.current.path ? SessionLog.sessionIdFromPath(sessionLogRef.current.path) : 'unknown';
      pushLine({
        kind: 'system',
        text: 'session',
        lines: [
          { text: `name: ${sessionLogRef.current.title || 'New session'}`, color: C.cyan },
          { text: `id: ${id}`, color: C.cyan },
          { text: `messages: ${messages.toLocaleString()} · style ${styleRef.current} · autonomy ${autonomyRef.current}`, dimColor: true },
          { text: `log: ${sessionLogRef.current.path ? shortPath(sessionLogRef.current.path) : 'not available'}`, dimColor: true },
          { text: 'Use /export to save a markdown or HTML transcript, /resume to load an earlier session.', dimColor: true },
        ],
      });
      break;
    }
    case '/doctor': {
      // `/doctor model` is advertised in the argument menu ("Probe the active model: tools,
      // vision, context window") and its argument was silently ignored — you got the generic
      // environment report and no indication the probe had not run. The real implementation is
      // `/model test`, so route to it rather than shipping a second copy.
      if (arg.trim().toLowerCase() === 'model') {
        runSlashCommand(ctx, findSlashCommand('/model')!, '/model test');
        break;
      }
      if (arg.trim()) {
        pushLine({ text: `Unknown /doctor argument "${arg.trim()}". Use /doctor or /doctor model.`, color: C.red });
        break;
      }
      const report = runDoctor(opts.workspaceRoot);
      pushLine({
        kind: 'system',
        text: 'doctor',
        lines: formatDoctorReport(report, opts.version)
          .split('\n')
          .map((text) => ({ text, dimColor: !text.startsWith('  ✗') && !text.includes('failed') })),
      });
      break;
    }
    case '/status': {
      const u = lastUsageRef.current;
      const pct = u ? Math.round(u.contextPct * 100) : 0;
      const target = activeTargetRef.current;
      pushLine({
        kind: 'system',
        text: 'status',
        lines: [
          { text: `${currentRef.current.provider}/${currentRef.current.model} · ${autonomyRef.current}${opts.bypass ? ' (yolo)' : ''} · style ${styleRef.current}`, color: C.cyan },
          // An entry that tracks its endpoint shows BOTH ids: the preset it was selected as, and the
          // model actually on the wire. Without this the two would silently differ and the only
          // visible id would be the one that is not being requested.
          ...(opts.cfg.model !== currentRef.current.model
            ? [{ text: `preset ${opts.cfg.model} · endpoint serves ${currentRef.current.model}`, dimColor: true }]
            : []),
          // P2-11 — the active named profile is part of the session's identity; show exactly
          // which keys it contributed so a surprise model/effort is never invisible.
          ...(opts.cfg.activeProfile
            ? [{
                text: `profile ${opts.cfg.activeProfile}${
                  Object.entries(opts.cfg.profile ?? {}).length > 0
                    ? ` (${Object.entries(opts.cfg.profile ?? {})
                        .map(([k, v]) => `${k}=${v}`)
                        .join(', ')})`
                    : ''
                }`,
                color: C.cyan,
              }]
            : []),
          // The `· $…` tail only when real cost accrued — local/unpriced sessions stay clean
          // (same rule as formatUsage in the status strip).
          { text: `context ${pct}% of ${opts.cfg.contextBudget.toLocaleString()} · ${u ? (u.inputTokens + u.outputTokens).toLocaleString() : 0} tokens${u && u.costUSD > 0 ? ` · $${u.costUSD.toFixed(4)}` : ''}`, dimColor: true },
          ...(target.selfHosted
            ? [{ text: `temperature ${formatTemperature(opts.cfg.temperature)} · self-hosted only`, dimColor: true }]
            : []),
          { text: `workspace ${opts.workspaceRoot}`, dimColor: true },
          // P2-12 — the confinement state is session-critical security context; keep it visible.
          sandboxConfinement(opts.cfg.sandbox) === 'unconfined'
            ? {
                text: `sandbox UNAVAILABLE on this host — run_shell ${
                  opts.cfg.sandboxFailurePolicy === 'warn'
                    ? 'runs UNCONFINED (policy: warn)'
                    : `gates at approval (policy: ${opts.cfg.sandboxFailurePolicy})`
                }`,
                color: C.yellow,
              }
            : { text: `sandbox ${sandboxConfinement(opts.cfg.sandbox)}`, dimColor: true },
          ...(missionRef.current?.active
            ? [{ text: `mission: ${missionRef.current.mission} (${missionRef.current.phase})`, color: C.purple }]
            : []),
        ],
      });
      break;
    }
    case '/diff': {
      try {
        const out = execFileSync('git', ['-C', opts.workspaceRoot, 'diff', '--stat'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        pushLine({
          kind: 'system',
          text: 'diff',
          lines: out ? out.split('\n').map((text) => ({ text, dimColor: true })) : [{ text: 'No uncommitted changes.', dimColor: true }],
        });
      } catch (e) {
        pushLine({ text: `git diff failed: ${(e as Error).message.split('\n')[0]}`, color: C.red });
      }
      break;
    }
    case '/files': {
      try {
        const out = execFileSync('git', ['-C', opts.workspaceRoot, 'status', '--short'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        pushLine({
          kind: 'system',
          text: 'files',
          lines: out
            ? out.split('\n').slice(0, 40).map((text) => ({ text, dimColor: true }))
            : [{ text: 'No changed files.', dimColor: true }],
        });
      } catch (e) {
        pushLine({ text: `git status failed: ${(e as Error).message.split('\n')[0]}`, color: C.red });
      }
      break;
    }
    case '/branch': {
      try {
        const branch = execFileSync('git', ['-C', opts.workspaceRoot, 'branch', '--show-current'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        const status = execFileSync('git', ['-C', opts.workspaceRoot, 'status', '--short', '--branch'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        pushLine({
          kind: 'system',
          text: 'branch',
          lines: [
            { text: branch ? `branch: ${branch}` : 'branch: detached HEAD', color: C.cyan },
            ...(status ? status.split('\n').slice(0, 20).map((text) => ({ text, dimColor: true })) : [{ text: 'Working tree clean.', dimColor: true }]),
          ],
        });
      } catch (e) {
        pushLine({ text: `git branch failed: ${(e as Error).message.split('\n')[0]}`, color: C.red });
      }
      break;
    }
    case '/config': {
      const c = opts.cfg;
      const parts = arg.split(/\s+/).filter(Boolean);
      if (parts[0] === 'set') {
        const key = parts[1] ?? '';
        const valueRaw = parts[2] ?? '';
        if (!key || !valueRaw) {
          pushLine({ text: `Usage: /config set <${SAFE_CONFIG_KEYS.join('|')}> <value>`, dimColor: true });
          break;
        }
        const parsed = parseSafeConfig(key, valueRaw);
        if (!parsed.ok) {
          pushLine({ text: parsed.message, color: C.red });
          break;
        }
        try {
          saveGlobalConfig({ [parsed.key]: parsed.value });
          (opts.cfg as unknown as Record<string, unknown>)[parsed.key] = parsed.value;
          if (parsed.key === 'effort') {
            setEffort(parsed.value as Effort);
            loopRef.current?.setEffort(parsed.value as Effort);
          }
          pushLine({
            text: `Config saved: ${parsed.key} = ${parsed.key === 'temperature' ? formatTemperature(parsed.value as number) : String(parsed.value)}${parsed.key === 'temperature' ? ' (self-hosted models only)' : ''}`,
            color: C.cyan,
          });
        } catch (error) {
          pushLine({ text: `Config save failed: ${(error as Error).message}`, color: C.red });
        }
        break;
      }
      if (parts[0] === 'get') {
        const key = parts[1] ?? '';
        if (!key) {
          pushLine({ text: 'Usage: /config get <key>', dimColor: true });
          break;
        }
        const value = (opts.cfg as unknown as Record<string, unknown>)[key];
        // The command advertises "API keys hidden", and it did not hide them: `/config get
        // models` printed every inline apiKey/authToken verbatim onto a screen that gets
        // screen-shared and recorded. Mask by KEY NAME (deep, so nested models[] and
        // mcpServers[].env are covered) — a locally-served key has no recognisable SHAPE, so
        // the pattern scrubber alone returned it untouched.
        const shown = isSecretKey(key) && value != null && value !== ''
          ? maskSecret(value)
          : JSON.stringify(redactConfig(value));
        pushLine({ text: `${key}: ${value === undefined ? '(unset)' : shown}`, dimColor: true });
        break;
      }
      if (parts.length && parts[0] !== 'show' && parts[0] !== 'list') {
        pushLine({ text: 'Usage: /config [show|list|get <key>|set <key> <value>]', dimColor: true });
        break;
      }
      pushLine({
        kind: 'system',
        text: 'config',
        lines: [
          { text: `provider/model: ${c.provider}/${c.model}`, color: C.cyan },
          { text: `autonomy ${autonomyRef.current} · autoClassifier ${c.autoClassifier ? 'on' : 'off'} · fastMode ${c.fastMode ? 'on' : 'off'}`, dimColor: true },
          { text: `effort ${c.effort} · cacheTtl ${c.cacheTtl} · parallelTools ${c.parallelTools ? 'on' : 'off'}${c.costWarnUSD != null ? ` · costWarn $${c.costWarnUSD}` : ''}`, dimColor: true },
          { text: `temperature ${formatTemperature(c.temperature)} · self-hosted models only`, dimColor: true },
          { text: `maxIterations ${c.maxIterations || 'unlimited'} · contextBudget ${c.contextBudget.toLocaleString()}`, dimColor: true },
          { text: `${c.models?.length ?? 0} models configured · edit ~/.shadow/config.json (API keys hidden)`, dimColor: true },
          { text: `Editable here: ${SAFE_CONFIG_KEYS.join(', ')}`, dimColor: true },
        ],
      });
      break;
    }
    case '/login': {
      const parts = arg.split(/\s+/).filter(Boolean);
      const action = parts[0] ?? 'status';
      if (action === 'codex') {
        // Shadow does not serve the OAuth callback, so printing an authorize URL would promise a
        // flow that cannot complete. The import path reaches the same credential without
        // impersonating the first-party client, so point there instead.
        pushLine({
          kind: 'system',
          text: 'login',
          lines: [
            { text: 'Codex: Shadow does not run the interactive ChatGPT OAuth exchange.', color: C.cyan },
            { text: 'Import the credential your official Codex CLI already minted:', dimColor: true },
            { text: '  /login import codex   (then restart with SHADOW_ALLOW_IMPORT=1)', dimColor: true },
            { text: 'The token is bound to its ChatGPT backend and is never sent elsewhere; it refreshes automatically.', dimColor: true },
          ],
        });
        break;
      }
      if (action === 'import') {
        const target = parts[1] ?? 'all';
        const providers: SubProvider[] = target === 'all' ? ['codex', 'grok'] : parseSubProvider(target) ? [parseSubProvider(target)!] : [];
        if (!providers.length) {
          pushLine({ text: 'Usage: /login import codex|grok|all', dimColor: true });
          break;
        }
        const outcomes = providers.map((p) => importOfficialCredential(p));
        const lines = outcomes.map((o) => ({
          text: o.imported
            ? `${o.provider}: imported ${o.kind}${o.hasRefresh ? ' with refresh token' : ''}`
            : `${o.provider}: no official CLI credential found`,
          color: o.imported ? C.cyan : undefined,
          dimColor: !o.imported,
        }));
        // Importing is only half the step: the credential stays inert until the opt-in gate is open,
        // and a user who has just imported one is exactly the person who needs to be told that.
        if (outcomes.some((o) => o.imported) && process.env.SHADOW_ALLOW_IMPORT !== '1') {
          lines.push({
            text: 'Not in use yet: restart with SHADOW_ALLOW_IMPORT=1 (the ToS acknowledgement for reusing a subscription here).',
            color: C.yellow,
            dimColor: false,
          });
        }
        pushLine({ kind: 'system', text: 'login', lines });
        break;
      }
      if (action !== 'status' && action !== 'show') {
        pushLine({ text: 'Usage: /login [status|codex|import codex|grok|all]', dimColor: true });
        break;
      }
      const statusLines = subscriptionAuthLines(Math.floor(Date.now() / 1000));
      pushLine({
        kind: 'system',
        text: 'login',
        lines: [
          { text: 'API keys: run `shadow onboard` to save provider credentials.', color: C.cyan },
          // One line per fact, straight from the shared descriptor, so this and `shadow login
          // status` can never disagree about the same store.
          ...statusLines.map((t) => ({
            text: t,
            dimColor: !t.trimStart().startsWith('⚠'),
            color: t.trimStart().startsWith('⚠') ? C.yellow : undefined,
          })),
          { text: 'Subscriptions: `shadow login chatgpt|claude|status|logout <profile-id>` (or `shadow onboard`)', dimColor: true },
          { text: 'Legacy CLI import: /login import codex|grok|all', dimColor: true },
          { text: 'Grok: use an xAI API key through `shadow onboard`; consumer OAuth is not supported.', dimColor: true },
        ],
      });
      break;
    }
    case '/logout': {
      const target = arg.trim();
      if (target) {
        const providers: SubProvider[] = target === 'all' ? ['codex', 'grok'] : parseSubProvider(target) ? [parseSubProvider(target)!] : [];
        if (!providers.length) {
          pushLine({ text: 'Usage: /logout codex|grok|all', dimColor: true });
          break;
        }
        for (const provider of providers) clearSubAuth(provider);
        pushLine({ text: `Cleared subscription credentials: ${providers.join(', ')}`, color: C.cyan });
        break;
      }
      pushLine({
        kind: 'system',
        text: 'logout',
        lines: [
          { text: 'Shadow stores provider API credentials in ~/.shadow/credentials.json.', color: C.cyan },
          { text: 'Subscription credentials, when used, live in ~/.shadow/subscription-auth.json.', dimColor: true },
          { text: 'Remove the relevant file or rerun `shadow onboard` to replace credentials.', dimColor: true },
        ],
      });
      break;
    }
    case '/hooks': {
      const hooks = (opts.cfg.hooks ?? {}) as Record<string, unknown[]>;
      const phases = Object.keys(hooks).filter((k) => Array.isArray(hooks[k]) && hooks[k].length > 0);
      pushLine({
        kind: 'system',
        text: 'hooks',
        lines: phases.length
          ? phases.map((p) => ({ text: `  ${p}: ${hooks[p].length} hook(s)`, dimColor: true }))
          : [{ text: 'No hooks configured (set "hooks" in ~/.shadow/config.json).', dimColor: true }],
      });
      break;
    }
    case '/version': {
      pushLine({ text: `Shadow ${opts.version}`, color: C.cyan });
      break;
    }
    case '/mcp': {
      const parts = arg.split(/\s+/).filter(Boolean);
      const action = parts[0] ?? 'list';
      const effectiveServers = (opts.cfg.mcpServers ?? {}) as McpServers;
      if (action === 'get') {
        const name = parts[1] ?? '';
        const server = effectiveServers[name];
        if (!name || !server) {
          pushLine({ text: name ? `No MCP server "${name}" configured.` : 'Usage: /mcp get <name>', dimColor: true });
          break;
        }
        pushLine({
          kind: 'system',
          text: 'mcp',
          // P3-08: report the EFFECTIVE jail state (session sandbox flag × host tooling), never just the config.
          lines: mcpServerLines(name, server, {
            requested: (opts.cfg.sandbox ?? 'auto') !== 'off',
            toolAvailable: sandboxToolAvailable(),
          }).map((text, i) => ({ text, color: i === 0 ? C.cyan : undefined, dimColor: i !== 0 })),
        });
        break;
      }
      if (action === 'enable') {
        const preset = parts[1];
        if (preset !== 'browser' && preset !== 'context-cooler') {
          pushLine({ text: 'Usage: /mcp enable <browser | context-cooler [--path <dir|server.js>]>', dimColor: true });
          break;
        }
        const servers = loadGlobalMcpServers();
        const pathIndex = parts.indexOf('--path');
        const pathArg = pathIndex >= 0 ? parts[pathIndex + 1] : undefined;
        const change = preset === 'browser'
          ? enablePlaywrightBrowser(servers)
          : enableContextCooler(servers, pathArg);
        if (change.ok) {
          saveGlobalMcpServers(change.servers);
          opts.cfg.mcpServers = change.servers;
        }
        const restart = preset === 'browser'
          ? ' Restart Shadow to load browser tools. Uses an isolated Chrome profile; requires Node.js, npm, and npx.'
          : ' Restart Shadow to load new MCP tools.';
        pushLine({
          text: `${change.message}${change.ok ? restart : ''}`,
          color: change.ok ? C.cyan : C.red,
        });
        break;
      }
      if (action === 'disable') {
        const servers = loadGlobalMcpServers();
        const change = disableMcpServer(servers, parts[1] ?? '');
        if (change.ok) {
          saveGlobalMcpServers(change.servers);
          opts.cfg.mcpServers = change.servers;
        }
        pushLine({ text: change.message, color: change.ok ? C.cyan : C.red });
        break;
      }
      if (action !== 'list' && action !== 'show') {
        pushLine({ text: 'Usage: /mcp [list|get <name>|enable browser|enable context-cooler [--path <path>]|disable <name>]', dimColor: true });
        break;
      }
      pushLine({
        kind: 'system',
        text: 'mcp',
        lines: [
          ...mcpListLines(effectiveServers).map((text) => ({ text, dimColor: true })),
          { text: 'Browser: /mcp enable browser (isolated Chrome; requires Node/npm+npx)', dimColor: true },
          { text: 'Commands: /mcp get <name> · /mcp enable context-cooler --path <path> · /mcp disable <name>', dimColor: true },
        ],
      });
      break;
    }
    case '/review': {
      if (runningRef.current) {
        pushLine({ text: 'Finish the current turn before /review.', dimColor: true });
        break;
      }
      runOneRef.current?.(
        'Review the current uncommitted changes for bugs, regressions, and issues. Run git diff yourself to see them, then report concrete findings (file:line) and any fixes you recommend.',
      );
      break;
    }
    case '/theme': {
      const themeArg = arg.toLowerCase();
      const parts = themeArg.split(/\s+/).filter(Boolean);
      const currentTheme = normalizeThemeName(opts.cfg.lastTheme as string | undefined) ?? 'og';
      if (parts[0] === 'list' || parts[0] === 'show') {
        pushLine({
          kind: 'system',
          text: 'themes',
          lines: [
            { text: 'Themes:', bold: true },
            ...THEME_NAMES.map((name) => ({
              text: `  ${name.padEnd(12)} ${THEME_DESCRIPTIONS[name]}${name === currentTheme ? ' (current)' : ''}`,
              color: name === currentTheme ? C.cyan : undefined,
              dimColor: name !== currentTheme,
            })),
            { text: 'Aliases: dark → og, pink → coder-chick. Use /theme preview <name> to sample.', dimColor: true },
          ],
        });
        break;
      }
      if (parts[0] === 'preview') {
        const preview = normalizeThemeName(parts[1]);
        if (!preview) {
          pushLine({ text: `Usage: /theme preview <${THEME_NAMES.join('|')}>`, dimColor: true });
          break;
        }
        const palette = THEMES[preview];
        pushLine({
          kind: 'system',
          text: 'theme preview',
          lines: [
            { text: `Theme preview: ${preview}`, color: palette.cyan, bold: true },
            { text: 'Foreground text: readable transcript body', color: palette.fg },
            { text: 'Success/action: tool completed or model switched', color: palette.green },
            { text: 'Warning: approval, budget, or attention needed', color: palette.yellow },
            { text: 'Error: failed command or blocked operation', color: palette.red },
            { text: 'Accent: goals, modes, and selected controls', color: palette.purple },
            { text: `Use /theme ${preview} to apply.`, dimColor: true },
          ],
        });
        break;
      }
      let next: CanonicalThemeName;
      if (!themeArg) {
        next = THEME_NAMES[(THEME_NAMES.indexOf(currentTheme) + 1) % THEME_NAMES.length] ?? 'og';
      } else {
        const resolved = normalizeThemeName(parts[0]);
        if (!resolved) {
          pushLine({ text: `Unknown theme "${themeArg}". Available: ${THEME_NAMES.join(', ')}.`, color: C.red });
          break;
        }
        next = resolved;
      }
      applyTheme(next);
      // Push (or release) the terminal background the theme asserts. Switching AWAY from a
      // background theme resets to the user's own — the palette is swapped in place, so this
      // has to fire on every switch, not just when the new theme has a bg.
      if (process.stdout.isTTY) {
        process.stdout.write(backgroundSequence(THEMES[next].bg, true));
        // Keep the EXIT reset in step with the live theme. runTui captured the launch theme in
        // a const, so `/theme shadow` mid-session pushed OSC 11 with no matching OSC 111 — a
        // clean exit then left the terminal permanently black, while the confirmation line
        // promised it would be "restored on exit".
        updateReset('theme-bg', THEMES[next].bg ? backgroundSequence(null, true) : null);
      }
      opts.cfg.lastTheme = next; // keep the in-memory cfg in sync for the next cycle
      saveGlobalConfig({ lastTheme: next });
      setThemeTick((t) => t + 1); // repaint with the new palette
      // T1: theme apply is a fire-and-forget ack — toast it (falls back to the transcript
      // internally when the HUD can't fit a row) so it doesn't clutter /rewindable history.
      showToast(
        THEMES[next].bg
          ? `Theme: ${next} — the terminal background is now ${THEMES[next].bg} (restored on exit; SHADOW_NO_BG=1 opts out).`
          : `Theme: ${next}`,
        'ok',
      );
      break;
    }
    case '/add-dir': {
      if (!arg) {
        const roots = additionalRootsRef.current;
        pushLine({
          kind: 'system',
          text: 'add-dir',
          lines: roots.length
            ? roots.map((d) => ({ text: `  ${d}`, dimColor: true }))
            : [{ text: 'No extra directories granted. Use /add-dir <path> to grant one.', dimColor: true }],
        });
        break;
      }
      const abs = isAbsolute(arg) ? arg : resolve(opts.workspaceRoot, arg);
      try {
        if (!statSync(abs).isDirectory()) {
          pushLine({ text: `Not a directory: ${abs}`, color: C.red });
          break;
        }
      } catch {
        pushLine({ text: `No such directory: ${abs}`, color: C.red });
        break;
      }
      if (abs === opts.workspaceRoot || additionalRootsRef.current.includes(abs)) {
        pushLine({ text: `Already accessible: ${abs}`, dimColor: true });
        break;
      }
      additionalRootsRef.current = [...additionalRootsRef.current, abs];
      pushLine({ text: `Granted (this session): ${abs}`, color: C.green });
      break;
    }
    case '/image': {
      if (!arg) {
        const n = attachmentsRef.current.length;
        pushLine({
          text: n ? `${n} image(s) queued for the next message. /image clear to drop them.` : 'Usage: /image <path> — attaches an image to your next message (png/jpg/gif/webp).',
          dimColor: true,
        });
        break;
      }
      if (/^(clear|none|off)$/i.test(arg)) {
        attachmentsRef.current = [];
        setAttachCount(0);
        pushLine({ text: 'Image attachments cleared.', dimColor: true });
        break;
      }
      const abs = isAbsolute(arg) ? arg : resolve(opts.workspaceRoot, arg);
      const mediaType = imageMediaType(abs);
      if (!mediaType) {
        pushLine({ text: `Unsupported image type: ${arg} (use png/jpg/gif/webp).`, color: C.red });
        break;
      }
      try {
        const info = statSync(abs);
        if (!info.isFile()) {
          pushLine({ text: `Not a file: ${abs}`, color: C.red });
          break;
        }
        if (info.size > MAX_IMAGE_BYTES) {
          pushLine({ text: `Image is too large: ${arg} (${(info.size / 1024 / 1024).toFixed(1)} MiB; max 20 MiB).`, color: C.red });
          break;
        }
        const data = readFileSync(abs).toString('base64');
        attachmentsRef.current = [...attachmentsRef.current, { type: 'image', mediaType, data }];
        setAttachCount(attachmentsRef.current.length);
        pushLine({ text: `Attached ${arg} — sent with your next message (${attachmentsRef.current.length} queued).`, color: C.green });
        // Echo the attached image inline so the user sees what they're sending.
        pushImage(data, mediaType, arg, 'attach');
      } catch (e) {
        pushLine({ text: `Cannot read ${abs}: ${(e as Error).message.split('\n')[0]}`, color: C.red });
      }
      break;
    }
    case '/statusline': {
      if (!arg) {
        pushLine({
          text: statusLineRef.current ? `Status line: ${statusLineRef.current}` : 'No status line set. Use /statusline <shell command>, /statusline none to clear.',
          dimColor: true,
        });
        break;
      }
      if (/^(none|off|clear|remove)$/i.test(arg)) {
        statusLineRef.current = '';
        opts.cfg.statusLine = '';
        saveGlobalConfig({ statusLine: '' });
        setCustomStatus('');
        pushLine({ text: 'Status line cleared.', dimColor: true });
        break;
      }
      statusLineRef.current = arg;
      opts.cfg.statusLine = arg;
      saveGlobalConfig({ statusLine: arg });
      refreshStatusLine();
      pushLine({ text: `Status line set: ${arg}`, color: C.cyan });
      break;
    }
    case '/terminal-setup': {
      // Terminal.app, iTerm2 and the VS Code terminal all send a BARE \r for Shift+Enter, so
      // no application can distinguish it from Enter. Shadow understands the CSI-u and
      // modifyOtherKeys encodings; this tells you how to make your terminal send one.
      // Deliberately PRINTS rather than writes: these are files outside the workspace
      // (iTerm2 prefs, VS Code keybindings.json) and silently editing them is not something a
      // CLI should do on its own.
      const tp = process.env.TERM_PROGRAM ?? '';
      const term = process.env.TERM ?? '';
      const native = /kitty|wezterm|ghostty|foot/i.test(term) || /WezTerm|ghostty/i.test(tp);
      const lines: { text: string; color?: string; dimColor?: boolean }[] = [];
      lines.push({ text: 'Shift+Enter — insert a newline instead of sending', color: C.cyan });
      lines.push({ text: '' });
      if (native) {
        lines.push({ text: `Your terminal (${tp || term}) speaks CSI-u natively — Shift+Enter should already work.`, dimColor: true });
        lines.push({ text: 'If it does not, check that no keybinding overrides it.', dimColor: true });
      } else if (tp === 'iTerm.app') {
        lines.push({ text: 'iTerm2:', color: C.green });
        lines.push({ text: '  Settings → Profiles → Keys → Key Mappings → +', dimColor: true });
        lines.push({ text: '  Shortcut: Shift+Enter   Action: Send Escape Sequence', dimColor: true });
        lines.push({ text: '  Esc+:  [13;2u', dimColor: true });
      } else if (tp === 'vscode') {
        lines.push({ text: 'VS Code — add to keybindings.json (⌘⇧P → "Open Keyboard Shortcuts (JSON)"):', color: C.green });
        lines.push({ text: '  {', dimColor: true });
        lines.push({ text: '    "key": "shift+enter",', dimColor: true });
        lines.push({ text: '    "command": "workbench.action.terminal.sendSequence",', dimColor: true });
        lines.push({ text: '    "when": "terminalFocus",', dimColor: true });
        lines.push({ text: '    "args": { "text": "\\u001b[13;2u" }', dimColor: true });
        lines.push({ text: '  }', dimColor: true });
      } else if (tp === 'Apple_Terminal') {
        lines.push({ text: 'Terminal.app cannot send CSI-u — it has no per-key escape mapping.', color: C.yellow });
        lines.push({ text: 'Use Option+Enter (works today), or switch to iTerm2/WezTerm/kitty.', dimColor: true });
      } else {
        lines.push({ text: `Terminal not recognised (TERM_PROGRAM=${tp || 'unset'}, TERM=${term || 'unset'}).`, dimColor: true });
        lines.push({ text: 'Bind Shift+Enter to send the escape sequence:  ESC [ 1 3 ; 2 u', dimColor: true });
      }
      lines.push({ text: '' });
      lines.push({ text: `Working today with no setup: ${NEWLINE_HINT}, Ctrl+J, or a trailing \\ then Enter.`, dimColor: true });
      pushLine({ kind: 'system', text: 'terminal-setup', lines });
      break;
    }
    case '/vim': {
      const vimArg = arg.toLowerCase();
      const next = vimArg === 'on' ? true : vimArg === 'off' ? false : !vimEnabledRef.current;
      vimEnabledRef.current = next;
      setVimEnabled(next);
      opts.cfg.vimMode = next;
      saveGlobalConfig({ vimMode: next });
      if (next) setVimMode('insert'); // enable starts in INSERT so typing works at once
      else {
        vimPendingRef.current = '';
        vimFindRef.current = null;
        vimCountRef.current = 0;
        vimRegRef.current = '';
      }
      showToast(
        next
          ? 'Vim mode ON — Esc for NORMAL, i/a to insert. Motions: h l 0 $ w b e j k f F t T ; , · edits: x s d c y D C p o O r J · counts work (3w, d2w, 2dd).'
          : 'Vim mode OFF — standard composer editing restored.',
        'info',
      );
      break;
    }
    case '/exit':
    case '/quit':
      exit();
      break;
  }
}

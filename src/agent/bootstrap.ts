import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  normalizeBaseUrl,
  resolveBaseUrl,
  resolveEntryCredential,
  resolveProviderCredential,
  type ShadowConfig,
  type ModelEntry,
} from '../config.js';
import { subProviderFor } from '../auth/spec.js';
import { ensureFreshSubscriptionCredential } from '../auth/refresh.js';
import { assertAccountPresetCompatible, resolveActiveModelPreset } from '../config/modelPresets.js';
import { applyBootModelSync, BOOT_SYNC_TIMEOUT_MS, syncModelCatalogs } from '../config/modelSync.js';
import { resolveAutoModel } from '../local/autoEndpoint.js';
import { vaultExists } from '../auth/vault.js';
import { vaultUnlocked } from '../state/globalStore.js';
import { createProvider, discoverLocalThinking, entryStreamContract, type ProviderOptions } from '../provider/index.js';
import { capabilityTargetFromProviderOptions, type CapabilityTarget } from '../doctor/capabilityRecords.js';
import { ToolRegistry } from '../tools/registry.js';
import { BgRegistry } from '../tools/bgShell.js';
import { WatcherRegistry } from './watcher.js';
import { attachProjectChecks, checksForRegistry } from '../checks/registry.js';
import { makeSecurityFindingsTool } from '../tools/securityFindings.js';
import { makeOpsGraphTool, makeOpsWritebackTool, makeOpsEnrichTool } from '../tools/opsTools.js';
import { makeOpsDispatchTool } from '../tools/opsDispatch.js';
import { OpsRuntime } from '../security/ops/runtime.js';
import type { OpsToolDeps } from '../tools/opsTools.js';
import { OPS_DB_PATH } from '../security/ops/types.js';
import { renderOpsFeed, opsHudLine } from '../security/ops/feed.js';
import {
  makeAskUserQuestionTool,
  makeEnterPlanModeTool,
  makeMissionUpdateTool,
  makeExitPlanModeTool,
  makePlanWriteTool,
  makeSkillTool,
  makeSkillManageTool,
  makeRepositoryContextTool,
  makeToolSearch,
  makeDeferredInvokeTool,
  makeRunCodeTool,
  registerBuiltinTools,
} from '../tools/index.js';
import { CapabilityWindow } from './capabilityWindow.js';
import { registerMcpServers } from '../mcp/client.js';
import { configuredContextWindow, detectServerContextWindow, mlxOfflineReady } from '../gguf.js';
import { discoverSkills, skillsIndexBlock, type SkillEntry } from '../skills/loader.js';
import { WakeupScheduler } from './wakeup.js';
import { Context } from './context.js';
import {
  evaluateOffline,
  isLocalBaseUrl,
  OFFLINE_BANNER,
  OFFLINE_UNENFORCED_WARNING,
  offlineEgressClaim,
  offlineEgressEnforced,
} from '../safety/offline.js';
import { osSandboxStatus, sandboxToolAvailable } from '../safety/sandbox.js';
import { setOfflineMode, setEgressPolicy } from '../safety/egress.js';
import { registerSecret } from '../util/redact.js';
import { lc } from '../util/lc.js';
import { ProjectMemory } from '../state/memory.js';
import { SessionLog } from '../state/session.js';
import { readSessionState, resumeSession } from '../state/resume.js';
import { applyRetention } from '../state/retention.js';
import { makeMemoryTool } from '../tools/memory.js';
import { TodoList } from './todo.js';
import { PlanModeState } from './planMode.js';
import { MissionState } from './mission.js';
import {
  captureSessionState,
  restoreSessionState,
  type SessionHarnessSnapshot,
  type SessionStateSnapshot,
} from '../state/sessionState.js';
import { buildStyledSystem } from './system.js';
import { setCustomStyles } from './styles.js';
import { discoverCustomStyles } from './outputStyles.js';
import {
  clampLocalContextBudget,
  keepLastTurnsForBudget,
  triggerRatioForBudget,
} from '../util/contextBudget.js';
import { makeTodoTool } from '../tools/todo.js';
import { type OutputStyle } from './styles.js';
import {
  promptCapabilitiesWithout,
  resolveSystem,
  type PromptCapabilityView,
} from '../system/resolveSystem.js';
import { runHookPhaseDetached } from '../hooks/runner.js';
import type { Flags } from '../cli/flags.js';
import {
  assertHarnessRuntimeReady,
  evaluateHarnessRuntimeReadiness,
  plannedSessionHarnessTools,
  resolveHarnessStack,
  type HarnessRuntimeReadiness,
  type ResolvedHarnessStack,
} from '../harness/index.js';

/**
 * Assembling an agent session: provider, tools, memory, prompt, context, session log.
 *
 * Lifted verbatim out of `main()` in index.ts, where it was trapped between argv parsing and
 * the TUI launch — which meant no HTTP handler could construct a `LoopDeps` even though
 * `buildLoopDeps()` and `AgentLoop` were already clean and transport-agnostic. `main()` is now
 * a caller of this, and so is the web server.
 *
 * This was moved with deliberately ZERO behaviour changes — including preserving a latent
 * inconsistency: `buildEnvBlock` reads `flags.noSandbox` before index.ts forces it true under
 * `--yolo`, so the env block can describe the sandbox as on while it is off. Fixing that here
 * would have made the move unverifiable. It is worth fixing separately.
 *
 * Two things stay with the caller on purpose:
 *  - `launchLocalServer`, because the gguf/MLX path offers an interactive `brew install` and
 *    its helpers have call sites elsewhere in the CLI;
 *  - `fail`, so the CLI can `process.exit` while a server caller throws instead. Today every
 *    caller passes an exiting implementation, which is exactly the old behaviour.
 */

export interface CreateAgentSessionOptions {
  cfg: ShadowConfig;
  flags: Flags;
  /** Package root, resolved by the entrypoint — never recomputed here, since this file sits
   *  at a different depth than index.ts and would resolve to `src/`. */
  installDir: string;
  cwd: string;
  workspaceRoot: string;
  additionalRoots: string[];
  activeStyle: OutputStyle;
  unrestricted: boolean;
  /** The model entry chosen by a prior `/model` pick, if any. */
  lastPicked?: ModelEntry;
  resumeSessionPath?: string;
  write: (s: string) => void;
  /** Fatal startup failure. The CLI exits; a server caller can throw. */
  fail: (message: string) => never;
  /** Hook session id passed to session_start. Defaults to 'main'; the web server passes the
   *  WebSession id so a browser session's hooks aren't all fired under the same literal. */
  sessionId?: string;
  /**
   * Trusted native tool names this host registers after shared bootstrap. Unknown names are
   * rejected before hooks/provider work; these promises are verified against the real registry
   * before the host accepts a turn.
   */
  deferredHarnessTools?: readonly string[];
  /**
   * Start a local gguf/MLX server for `entry` and return the connection overrides. Returns
   * null when the entry is not locally served. Supplied by the caller because the CLI path
   * offers an interactive install prompt.
   */
  launchLocalServer: (
    entry: ModelEntry | undefined,
    offline: boolean,
  ) => Promise<{ provider: 'openai'; baseUrl: string; apiKey: string; ctxWindow: number } | null>;
}

export interface AgentSession {
  /** Possibly adjusted from the input — the local-model and gguf paths lower contextBudget. */
  cfg: ShadowConfig;
  /** Unclamped user policy, retained so switching models can derive a fresh per-model policy. */
  baseContextPolicy: { contextBudget: number; triggerRatio: number; keepLastTurns: number };
  provider: ReturnType<typeof createProvider>;
  registry: ToolRegistry;
  bg: BgRegistry;
  /** Detached watchers — registered with the tool registry and surfaced by Work Center. */
  watchers: WatcherRegistry;
  memory: ProjectMemory;
  todoList: TodoList;
  planMode: PlanModeState;
  /** Session /goal mission (lead loop only — sub-agents never receive it). */
  mission: MissionState;
  wakeup: WakeupScheduler;
  skills: SkillEntry[];
  /** Immutable Security foundation + local add-ons selected before this session started. */
  harness: ResolvedHarnessStack;
  /** Compact identity persisted with every coherent session snapshot. */
  harnessState: SessionHarnessSnapshot;
  /** Evaluate required capabilities against this host's registry as it exists now. */
  harnessRuntimeReadiness: () => HarnessRuntimeReadiness;
  /** Fail closed after this host has registered its complete runtime tool surface. */
  assertHarnessRuntimeReady: () => void;
  /**
   * LIVE workspace-facts index, capability-gated (11.6.0 B4). Called per provider request by the
   * LEAD loop via LoopDeps.factsProvider; '' when the store is empty or the memory tool was
   * removed. Never baked into `system` — the loop owns placement (system vs. uncached tail).
   */
  factsProvider: () => string;
  /**
   * LIVE ops trigger feed (§7), capability-gated like facts: '' unless ops_graph survived
   * harness.tools.remove AND the ops DB exists (a render path never creates the store).
   * Lead loop only — passed at the lead buildLoopDeps site, never to sub-agent factories.
   */
  opsFeed: () => string;
  /** One-line ops HUD summary for the TUIs; '' when no run/DB. Existence-checked, best-effort. */
  opsHud: () => string;
  system: string;
  systemForStyle: (style: OutputStyle) => string;
  sessionLog: SessionLog;
  context: Context;
  offline: boolean;
  activeModelEntry: ModelEntry | undefined;
  /**
   * The model id that goes ON THE WIRE. Normally the active entry's `model`, but an entry marked
   * `autoModel` re-reads it from the endpoint, so the entry keeps a stable IDENTITY (used by the
   * /model picker and by `cfg.models.find(m => m.model === cfg.model)`) while the wire follows
   * whatever the box is actually serving.
   */
  wireModel: string;
  startProvider: string;
  startBaseUrl: string | undefined;
  /** Authoritative sampling classification for the provider created at startup. */
  startSelfHosted: boolean;
  capabilityTarget: Readonly<CapabilityTarget>;
  /**
   * The jail this session was built for — the SAME value that must reach buildLoopDeps. Added so
   * "one source of truth for the jail" is typecheckable rather than conventional: a web turn reads
   * these off the built AgentSession instead of re-deriving from a display path.
   */
  workspaceRoot: string;
  additionalRoots: string[];
  /**
   * Connect configured MCP servers and register their tools. Separate from construction
   * because the CLI must capture piped stdin BEFORE this runs — MCP startup disturbs fd 0 and
   * swallows piped task lines. Returns the clients so the caller can stop them on shutdown.
   */
  connectMcp: () => Promise<Array<{ stop(): void }>>;
  /** Build and activate a complete model entry for automatic fallback. */
  activateModel: (entry: ModelEntry, signal?: AbortSignal) => Promise<{ provider: ReturnType<typeof createProvider>; model: string; capabilityTarget: Readonly<CapabilityTarget> }>;
  /** Ops-graph swarm runtime: per-call store handles + session-lived enricher pool. Dispose at shutdown. */
  opsRuntime: OpsRuntime;
  /** Refcounted per-call graph handles — the /ops UI path shares the tools' pool. */
  opsDeps: OpsToolDeps;
  /** Opt-in session-lifetime PR 1D projection; undefined preserves legacy request behavior. */
  capabilityWindow?: CapabilityWindow;
}

/**
 * Classify the endpoint that will back the startup provider. Local/LAN URLs prove themselves.
 * Public endpoints require a trusted config marker, and a one-run --base-url override deliberately
 * discards that marker because it refers to a different endpoint. An explicit preset `false`
 * clears a stale top-level `true`; an omitted preset marker inherits the top-level declaration.
 */
export function resolveStartSelfHosted(input: {
  provider: string;
  baseUrl?: string;
  baseUrlOverridden?: boolean;
  entrySelfHosted?: boolean;
  entryBaseUrl?: string;
  entrySelected?: boolean;
  configSelfHosted?: boolean;
}): boolean {
  if (input.provider !== 'openai') return false;
  if (isLocalBaseUrl(input.baseUrl)) return true;
  if (input.baseUrlOverridden) return false;

  // A remembered/picked preset is authoritative, including an omitted marker clearing a stale
  // top-level true. An automatically matched provider/model entry may contribute its marker only
  // when its endpoint is the endpoint being used; matching on names alone is not enough because
  // duplicate presets routinely share both names while targeting cloud and self-hosted servers.
  let scopedEntryMarker: boolean | undefined;
  if (input.entrySelected) {
    scopedEntryMarker = input.entrySelfHosted === true;
  } else if (sameBaseUrl(input.entryBaseUrl, input.baseUrl)) {
    scopedEntryMarker = input.entrySelfHosted;
  }
  return (scopedEntryMarker ?? input.configSelfHosted) === true;
}

function sameBaseUrl(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const normalize = (value: string): string => {
      const url = new URL(value);
      url.hash = '';
      // Query parameters can select a tenant/backend on an OpenAI-compatible gateway, so they
      // are part of endpoint identity. Only fragments are safe to ignore (they are never sent).
      url.pathname = url.pathname.replace(/\/+$/, '') || '/';
      return url.toString();
    };
    return normalize(a) === normalize(b);
  } catch {
    return false;
  }
}

/**
 * The environment block injected into the system prompt each session. The model
 * is amnesiac — it knows nothing about the machine unless the harness tells it.
 * cwd/OS/shell/date (+ git branch, best-effort) so it acts with context.
 */
export function buildEnvBlock(
  workspaceRoot: string,
  additionalRoots: string[] = [],
  guard: {
    yolo?: boolean;
    noSandbox?: boolean;
    unrestricted?: boolean;
    offline?: boolean;
    /** Injectable OS-sandbox tool presence so both offline prompt states are testable. */
    sandboxToolPresent?: boolean;
  } = {},
  capabilities: PromptCapabilityView = { has: () => true },
): string {
  const canShell = capabilities.has('run_shell');
  const canGlob = capabilities.has('glob');
  const canRead = capabilities.has('read_file');
  const canWrite = ['write_file', 'edit_file', 'apply_patch'].some((name) => capabilities.has(name));
  const canAgent = capabilities.has('agent');
  const canTodo = capabilities.has('todo_write');
  const lines = [
    canShell
      ? `- **working directory (cwd): ${workspaceRoot}** — run_shell runs here, relative paths resolve here, and scratch/output files belong here (NOT /tmp).`
      : `- **working directory (cwd): ${workspaceRoot}** — relative paths resolve here, and scratch/output files belong here (NOT /tmp).`,
    `- os: ${process.platform} (${process.arch})`,
    ...(canShell
      ? [process.platform === 'win32'
          ? `- shell: PowerShell — use PowerShell syntax.`
          : `- shell: ${process.env.SHELL ?? '/bin/sh'} — a POSIX shell. Use bash/sh syntax (ls, cat, grep), NOT PowerShell/pwsh or cmdlets. Quote any path that contains spaces.`]
      : []),
    `- date: ${new Date().toISOString()}`,
  ];
  if (additionalRoots.length) lines.push(`- also readable/writable (outside cwd): ${additionalRoots.join(', ')}`);
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: workspaceRoot,
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    if (branch) lines.push(`- git branch: ${branch}`);
  } catch {
    // not a git repo, or git not installed — fine.
  }
  if (canGlob && canShell) {
    lines.push(`- paths: the cwd above is your filesystem scope (plus any "also readable/writable" path). Before reading or writing any path you have NOT seen this session, confirm it exists with glob or run_shell ls/find — never guess a path or invent a /tmp location.`);
  } else {
    const operations = [canRead ? 'reading' : '', canWrite ? 'writing' : ''].filter(Boolean).join(' or ');
    const discovery = [canGlob ? 'glob' : '', canShell ? 'the available shell discovery commands' : ''].filter(Boolean).join(' or ');
    if (discovery) {
      lines.push(`- paths: the cwd above is your filesystem scope (plus any "also readable/writable" path). Before ${operations || 'using'} any path you have NOT seen this session, confirm it exists with ${discovery} — never guess a path or invent a /tmp location.`);
    } else {
      lines.push(`- paths: the cwd above is your filesystem scope (plus any "also readable/writable" path). Use only paths supplied by the user or shown in available tool results — never guess a path or invent a /tmp location.`);
    }
  }
  // TUI renders GFM tables as a real grid and folds large ones; charts only look good as fenced ASCII.
  lines.push(
    `- Tables & charts (terminal): prefer GFM tables (\`| col | … |\` + separator) with ≤4 short columns; for trends use a fenced ASCII/Unicode bar chart (≤72 cols) or sparklines — not wide tab-separated walls or Mermaid/SVG.`,
  );

  // Shadow harness capabilities — tell the model how to drive the full system
  if (canAgent && canTodo && canWrite) {
    lines.push(`- Shadow harness features: Use 'agent' tool with isolation:"worktree" for safe/parallel sub-work (auto-cleaned). Set run_in_background:true for long tasks; receive <task-notification> results. Externalize with todo_write (pinned fresh every turn in system) + plans/*.md + research/*.md. Call reviewer (agent type "reviewer") before major changes, when stuck, or before declaring done. Harness manages hooks (pre/post tool, compact, subagent_stop, notifications, session), permissions/classifier, compaction, and state. Follow disciplines in your profile to drive reliably.`);
  } else {
    const features: string[] = [];
    if (canAgent) {
      features.push(`Use the 'agent' tool with isolation:"worktree" for safe/parallel sub-work, background long tasks when useful, and call its reviewer before major changes or declaring done.`);
    } else if (canShell) {
      features.push('Long shell tasks may run in the background and report completion through task notifications.');
    }
    if (canTodo) features.push('Use todo_write to pin a live checklist for multi-step work.');
    if (canWrite) features.push('Keep durable plans and research notes in the workspace.');
    features.push('Harness permissions, classification, compaction, hooks, and session state remain active.');
    lines.push(`- Shadow harness features: ${features.join(' ')}`);
  }

  // Guardrails / sandbox status — model must know the boundaries. The filesystem jail + OS
  // sandbox are dropped under --yolo (and aliases) OR full autonomy; --yolo additionally bypasses
  // the catastrophic-command denylist + all permission gating.
  const yoloOn = !!guard.yolo;
  const sandboxOff = !!guard.noSandbox || yoloOn || !!guard.unrestricted;
  const jailOff = !!guard.unrestricted;
  if (canShell) {
    lines.push(
      `- Guardrails: filesystem jail ${jailOff ? 'OFF (root granted via --yolo or full autonomy)' : 'ON'}. ` +
      `OS sandbox for run_shell: ${osSandboxStatus(!sandboxOff)}. ` +
      `Classifier and permission gates apply per autonomy level; the catastrophic-command denylist is active unless --yolo. The filesystem jail + OS sandbox are dropped under --yolo or full autonomy — outside either, writes stay inside the workspace.`
    );
  } else {
    lines.push(
      `- Guardrails: filesystem jail ${jailOff ? 'OFF (root granted via --yolo or full autonomy)' : 'ON'}. ` +
      `No shell execution capability is exposed in this session. ` +
      `Classifier and permission gates apply per autonomy level; the catastrophic-command denylist is active unless --yolo. Outside full autonomy, file writes stay inside the workspace.`,
    );
  }

  if (guard.offline) {
    // F07-04: the egress denial rides on the OS sandbox, which fails open when bwrap/seatbelt
    // are missing (and is dropped under --yolo / --no-sandbox / full autonomy) — never claim a
    // boundary the host cannot bind.
    if (canShell) {
      const egress = offlineEgressClaim(
        offlineEgressEnforced(guard, guard.sandboxToolPresent ?? sandboxToolAvailable()),
      );
      lines.push(
        `- Offline Shadow Mode: ACTIVE. No provider network beyond the local model server. ` +
        `web_fetch, web_search, and MCP tools are NOT registered this session, and ${egress} ` +
        `Do not attempt to reach the internet — those tools do not exist here. Work entirely from local files and the local model.`,
      );
    } else {
      lines.push(
        `- Offline Shadow Mode: ACTIVE. No provider network beyond the local model server. ` +
        `web_fetch, web_search, MCP tools, and shell execution are NOT exposed in this session. ` +
        `Do not attempt to reach the internet — work entirely from local files and the local model.`,
      );
    }
  }

  return `## Environment\n${lines.join('\n')}`;
}

/**
 * Validate persisted/configured control state before hooks, provider construction, or network
 * work. Tool removal is allowed while a control is inactive, but an already-active plan or
 * mission must retain the tools required to make forward progress.
 */
export function sessionControlCapabilityIssue(input: {
  capabilities: PromptCapabilityView;
  initialPlanMode: boolean;
  resumedState?: SessionStateSnapshot;
}): string | undefined {
  const planActive = input.initialPlanMode || input.resumedState?.plan.mode === 'planning';
  const missingPlan = ['plan_write', 'exit_plan_mode'].filter((name) => !input.capabilities.has(name));
  if (planActive && missingPlan.length > 0) {
    return `active plan mode requires available controls: ${missingPlan.join(', ')}`;
  }
  const mission = input.resumedState?.mission;
  const missionNeedsUpdates = mission?.active && mission.phase !== 'done' && mission.phase !== 'failed';
  if (missionNeedsUpdates && !input.capabilities.has('mission_update')) {
    return 'active mission requires available control: mission_update';
  }
  if (mission?.active && mission.phase === 'planning' && missingPlan.length > 0) {
    return `planning mission requires available controls: ${missingPlan.join(', ')}`;
  }
  return undefined;
}

/** Skills are useful to the model only when its immutable session schema includes `skill`. */
export function capabilityAwareSkillsIndex(
  skills: SkillEntry[],
  capabilities: PromptCapabilityView = { has: () => true },
): string {
  return capabilities.has('skill') ? skillsIndexBlock(skills) : '';
}

/** A facts index explicitly tells the model to call `memory`; hide it with that capability. */
export function capabilityAwareFactsIndex(
  facts: string,
  capabilities: PromptCapabilityView = { has: () => true },
): string {
  return capabilities.has('memory') ? facts : '';
}

export async function createAgentSession(opts: CreateAgentSessionOptions): Promise<AgentSession> {
  const { flags, cwd, workspaceRoot, additionalRoots, activeStyle, unrestricted, write } = opts;
  // Explicitly annotated: TypeScript only narrows past a never-returning call when the
  // callee's type is written out, which destructuring loses.
  const fail: (message: string) => never = opts.fail;
  let cfg = opts.cfg;
  const baseContextPolicy = {
    contextBudget: cfg.contextBudget,
    triggerRatio: cfg.summarizeTriggerRatio,
    keepLastTurns: cfg.keepLastTurns,
  };

  // A resumed session reuses the exact package identities and digests it started with. Legacy
  // snapshots predate harnesses and resume on the built-in Security foundation alone. This is
  // resolved before provider construction, hooks, or any network work.
  const persistedState = opts.resumeSessionPath ? readSessionState(opts.resumeSessionPath) : undefined;
  const persistedHarness = persistedState?.harness;
  const requestedHarnesses = persistedHarness
    ? persistedHarness.addons.map((addon) => addon.id)
    : opts.resumeSessionPath
      ? []
      : cfg.harnesses;
  let harness: ResolvedHarnessStack;
  try {
    harness = resolveHarnessStack(requestedHarnesses, {
      // No executable adapter is dynamically loaded from a dropped package. Internal builds may
      // replace this registry with IDs compiled into that build.
      adapterRegistry: { has: () => false },
      // Tool implementations are verified against the actual registry below. Supplying a
      // permissive discovery view here lets prompt/skill composition happen before registration.
      availableTools: { has: () => true },
    });
  } catch (error) {
    fail(`Cannot load harness add-ons: ${(error as Error).message}\n`);
  }
  if (harness.adapters.missing.length > 0) {
    fail(`Cannot load harness add-ons: missing compiled adapters: ${harness.adapters.missing.join(', ')}\n`);
  }
  if (harness.tools.conflicts.length > 0) {
    fail(`Cannot load harness add-ons: tools are both required and removed: ${harness.tools.conflicts.join(', ')}\n`);
  }
  const promptCapabilities = promptCapabilitiesWithout(harness.tools.remove);
  // Resume owns its recorded control state. The ordinary config/style default only seeds a brand
  // new session; applying it before restore can reject a perfectly valid inactive saved plan.
  const initialPlanMode = !persistedState &&
    (!!flags.planMode || !!cfg.planMode || activeStyle === 'procedural');
  const controlIssue = sessionControlCapabilityIssue({
    capabilities: promptCapabilities,
    initialPlanMode,
    resumedState: persistedState,
  });
  if (controlIssue) fail(`Cannot load harness add-ons: ${controlIssue}\n`);
  // Fail unknown or conditionally unavailable requirements before session_start hooks, provider
  // construction, or network work. The CLI may name only its fixed late-native tools here; the
  // actual registry is still verified after those tools are registered and before the first turn.
  const plannedHarnessRuntime = evaluateHarnessRuntimeReadiness(harness, {
    availableTools: plannedSessionHarnessTools({
      offline: !!flags.offline,
      deferred: opts.deferredHarnessTools,
    }),
  });
  if (plannedHarnessRuntime.tools.missing.length > 0) {
    fail(
      `Cannot load harness add-ons: required tools are unavailable in this host: ` +
        `${plannedHarnessRuntime.tools.missing.join(', ')}\n`,
    );
  }
  const harnessState: SessionHarnessSnapshot = {
    foundation: {
      id: harness.foundation.id,
      version: harness.foundation.version,
      digest: harness.foundation.digest,
    },
    addons: harness.addons.map((addon) => ({
      id: addon.id,
      version: addon.manifest.version,
      digest: addon.digest,
    })),
    digest: harness.digest,
  };
  if (persistedHarness && JSON.stringify(persistedHarness) !== JSON.stringify(harnessState)) {
    fail(
      'Cannot resume this session because its harness package changed or is missing. ' +
        'Restore the recorded add-on version/digest, or start a new session with the current package.\n',
    );
  }

  const skills = discoverSkills(workspaceRoot, {
    harnessSkills: harness.skills.map((skill) => ({
      name: skill.name,
      path: skill.absolutePath,
      root: skill.root,
      body: skill.body,
    })),
    // Opt-in scoping: unset means every skill is indexed, exactly as before.
    mode: process.env.SHADOW_SKILLS_MODE?.trim() || undefined,
    // W2: operator-disabled skills are filtered at the catalog choke point — this covers
    // the index block, the skill tool, /skills run, and /skills listing uniformly.
    disabled: Array.isArray(cfg.skillsDisabled) ? cfg.skillsDisabled : undefined,
  });
  const skillsBlock = capabilityAwareSkillsIndex(skills, promptCapabilities);
  const baseSystem = [
    resolveSystem(cwd, {
      installDir: opts.installDir,
      homedir: homedir(),
      systemPromptPath: cfg.systemPromptPath,
      model: cfg.model,
      harnessInstructions: harness.instructions
        .filter((instruction) => instruction.source === 'addon')
        .map((instruction) => instruction.text),
      capabilities: promptCapabilities,
    }),
    buildEnvBlock(workspaceRoot, additionalRoots, {
      yolo: !!flags.yolo,
      noSandbox: !!flags.noSandbox,
      unrestricted,
      offline: !!flags.offline,
    }, promptCapabilities),
    skillsBlock,
  ]
    .filter(Boolean)
    .join('\n\n');

  // session_start hook (init). F06-09: detached fire-and-forget — session_start is not a DENY
  // phase (nothing reads its verdict), so it must not gate first paint behind init scripts.
  if (cfg.hooks?.session_start?.length) {
    runHookPhaseDetached('session_start', cfg.hooks.session_start, { workspaceRoot, sessionId: opts.sessionId ?? 'main' });
  }

  const allowImport = process.env.SHADOW_ALLOW_IMPORT === '1';
  const offline = flags.offline ?? false;

  // P2-01 / P3-08 Phase 2: arm the egress broker's offline wall and tool-fetch quarantine BEFORE
  // anything can touch the network (including opt-in autoSyncModels or subscription refresh).
  setOfflineMode(offline);
  setEgressPolicy(cfg.egress ?? { mode: 'observe', allow: [] });

  // Opt-in live model catalog sync (`autoSyncModels: true`): refresh onboarded API presets from
  // their live `/models` endpoints BEFORE resolving activeModelEntry/credentials so a retired
  // remembered `lastModel` atomically retargets the active session to its replacement while
  // preserving explicit CLI/env/profile overrides (`opts.lastPicked` is undefined when overridden).
  let effectiveLastPicked = opts.lastPicked;
  if (cfg.autoSyncModels && !offline) {
    try {
      const synced = await syncModelCatalogs({ timeoutMs: BOOT_SYNC_TIMEOUT_MS, offline: false });
      if (synced.changed) {
        const applied = applyBootModelSync(cfg, effectiveLastPicked, synced);
        cfg = applied.cfg;
        effectiveLastPicked = applied.lastPicked;
        for (const o of synced.outcomes) {
          if (o.status !== 'synced') continue;
          const parts: string[] = [];
          if (o.added.length) parts.push(`+${o.added.length}`);
          if (o.removed.length) parts.push(`-${o.removed.length}`);
          write(lc.gray(`Synced ${o.endpoint} (${parts.join(' / ')} model(s)).\n`));
        }
        if (synced.lastModelUpdated && effectiveLastPicked) {
          write(lc.gray(`Active model switched from retired preset → ${effectiveLastPicked.label}.\n`));
        }
      }
    } catch {
      /* fail-closed: boot never stalls or aborts on a catalog refresh error */
    }
  }

  // Per-model credentials: a model entry may carry its own apiKey/authToken so each
  // cloud model in the picker uses its OWN key; fall back to provider-level resolution.
  const activeModelEntry = resolveActiveModelPreset(cfg, { lastPicked: effectiveLastPicked });
  // Both endpoint override forms are the same trusted one-run choice. A subscription owns its
  // backend, so neither the CLI flag nor SHADOW_BASE_URL may be silently ignored while an account
  // token continues to the account service. The canonical ChatGPT URL is harmlessly equivalent.
  const explicitBaseUrl = normalizeBaseUrl(flags.baseUrl ?? process.env.SHADOW_BASE_URL);
  if (activeModelEntry?.connection && explicitBaseUrl &&
      (activeModelEntry.connection.kind !== 'chatgpt' || explicitBaseUrl.replace(/\/+$/, '') !== 'https://api.openai.com/v1')) {
    fail('The selected subscription connection cannot use --base-url or SHADOW_BASE_URL. Choose a separate API endpoint preset instead.\n');
  }
  const activeCred = resolveEntryCredential(activeModelEntry, {
    vaultIsLocked: vaultExists() && !vaultUnlocked(),
  });
  if (!activeCred.ok) {
    fail(
      lc.red(
        `✗ "${activeModelEntry?.label ?? cfg.model}" needs the vault slot "${activeCred.slot}", which is ` +
          (activeCred.reason === 'locked'
            ? 'locked. Unlock it, or set SHADOW_VAULT_PASSWORD.'
            : 'empty. Re-add the key with `shadow onboard --web`.'),
      ) + '\n',
    );
  }
  // The base URL the operator configured (flag / config / env / store). Computed BEFORE the
  // credential because the resolver needs to see it: a subscription token is valid at exactly one
  // host, and pairing it with a different baseUrl would disclose it. See resolveProviderCredential.
  const configuredBaseUrl = resolveBaseUrl(cfg.provider, flags.baseUrl ?? cfg.baseUrl, activeModelEntry?.connection);

  // Rotate an imported subscription access token BEFORE resolving it, so a session started after
  // the token aged out still works (these tokens live about an hour, and the refresh path had no
  // caller at all). Best-effort by design: a failure leaves the stored credential in place and is
  // reported as a warning rather than blocking boot.
  if (allowImport && !activeModelEntry?.connection) {
    const subForModel = subProviderFor(cfg.provider, cfg.model);
    if (subForModel) {
      const refreshed = await ensureFreshSubscriptionCredential(subForModel, {
        nowSec: Math.floor(Date.now() / 1000),
        // Refreshing is egress, so --offline skips it rather than having the broker deny the call.
        allowNetwork: !offline,
      });
      if (refreshed.refreshed) write(lc.gray(`Subscription token for ${subForModel} refreshed.\n`));
      if (refreshed.error) write(lc.yellow(`⚠ subscription token: ${refreshed.error}\n`));
    }
  }

  const providerCred =
    activeCred.source === 'provider'
      ? resolveProviderCredential(cfg.provider, { model: cfg.model, allowImport, configuredBaseUrl })
      : { bearer: activeCred.apiKey, source: 'store' as const };
  // A subscription credential refused because it belongs elsewhere is the one case where silence
  // would be actively confusing ("my imported login stopped working"), so it is always announced.
  if (providerCred.conflict) write(lc.yellow(`⚠ ${providerCred.conflict}\n`));

  const apiKey = providerCred.bearer;
  const authToken = activeCred.authToken;
  registerSecret(apiKey); // mask the resolved key/token in all logs + surfaced errors
  registerSecret(authToken);
  // A subscription credential carries its own endpoint (base URL + identity headers + wire); an
  // ordinary key leaves the configured base URL in force.
  let resolvedBaseUrl = providerCred.baseUrl ?? configuredBaseUrl;

  // ── Offline Shadow Mode: hard no-cloud, no-web. Requires a LOCAL model (a gguf
  // preset, or a baseUrl whose host is localhost/LAN). Fail fast + friendly when the
  // active model is a cloud provider — BEFORE resolveAutoModel or anything else can touch
  // the network. (`setOfflineMode` and `setEgressPolicy` are already armed above.)
  if (offline) {
    const decision = evaluateOffline({
      label: activeModelEntry?.label ?? `${cfg.provider}/${cfg.model}`,
      gguf: activeModelEntry?.gguf,
      // A repo-id MLX target only counts as local once its weights are CACHED — otherwise the
      // first serve would download from huggingface.co mid-"offline" session.
      mlx: activeModelEntry?.mlx && mlxOfflineReady(activeModelEntry.mlx) ? activeModelEntry.mlx : undefined,
      vllm: activeModelEntry?.vllm,
      baseUrl: resolvedBaseUrl,
    });
    if (!decision.ok) fail(lc.red(decision.error!) + '\n');
    write(lc.bold(OFFLINE_BANNER) + '\n');
    // F07-04: say out loud when the "no run_shell egress" half of the banner is not actually
    // enforceable here — same predicate the env block uses, so prompt and banner agree.
    if (!offlineEgressEnforced({ yolo: flags.yolo, noSandbox: flags.noSandbox, unrestricted }, sandboxToolAvailable())) {
      write(lc.yellow('⚠ ' + OFFLINE_UNENFORCED_WARNING) + '\n');
    }
  }

  // Auto endpoint (`autoModel`): ask the endpoint what it is serving RIGHT NOW and use that id.
  // Runs AFTER the offline wall is armed so a remote autoModel preset cannot leak an outbound
  // HTTP probe under `--offline`, while local/LAN autoModel boxes still probe cleanly.
  const auto = await resolveAutoModel(activeModelEntry);
  if (auto.error && activeModelEntry?.autoModel) {
    write(lc.yellow(`⚠ ${auto.error}\n`));
  }
  if (auto.baseUrl && auto.baseUrl !== resolvedBaseUrl) resolvedBaseUrl = auto.baseUrl;
  const wireModel = auto.model ?? cfg.model;
  if (auto.detected && auto.model !== activeModelEntry?.model) {
    write(lc.gray(`Endpoint serves ${auto.model}${auto.models.length > 1 ? ` (of ${auto.models.length})` : ''}.\n`));
  }
  // Local endpoints: ALWAYS clamp soft budget to the real server window (or a 32k default).
  // Config contextBudget:128000 on a 32k llama.cpp is a no-op for capacity — without this clamp
  // auto-compact never fires and the server 400s ("request exceeds available context size").
  // Explicit --context-budget still wins as a *ceiling*, but never above the server window.
  let startProvider: string = cfg.provider;
  let startBaseUrl = resolvedBaseUrl;
  let startApiKey = apiKey;

  // Treat default 128k (including configInit's stock seed) as auto-scalable unless explicitly passed via CLI or set to a custom ceiling.
  const explicitContextBudget =
    flags.contextBudget != null ||
    ((cfg.explicitKeys?.includes('contextBudget') ?? false) && cfg.contextBudget !== 128_000);
  const selfHostedPreLaunch = resolveStartSelfHosted({
    provider: startProvider,
    baseUrl: startBaseUrl,
    baseUrlOverridden: flags.baseUrl != null,
    entrySelfHosted: activeModelEntry?.selfHosted,
    entryBaseUrl: activeModelEntry?.baseUrl,
    entrySelected: effectiveLastPicked != null,
    configSelfHosted: cfg.selfHosted,
  });

  // Local .gguf/MLX model: the caller launches the server (the CLI path offers an interactive
  // `brew install`), then we connect to it.
  const local = await opts.launchLocalServer(activeModelEntry, offline);
  if (local) {
    startProvider = local.provider;
    startBaseUrl = local.baseUrl;
    startApiKey = local.apiKey;
    const budget = clampLocalContextBudget(cfg.contextBudget, local.ctxWindow, { explicit: explicitContextBudget });
    cfg = {
      ...cfg,
      contextBudget: budget,
      keepLastTurns: keepLastTurnsForBudget(budget, cfg.keepLastTurns),
      summarizeTriggerRatio: triggerRatioForBudget(budget, cfg.summarizeTriggerRatio),
    };
  } else if (resolvedBaseUrl && (isLocalBaseUrl(resolvedBaseUrl) || (startProvider === 'openai' && selfHostedPreLaunch))) {
    // OpenAI-compatible local or self-hosted URL without a managed launcher: ask the running server
    // instead of locking 256k/1M servers to a 128k default. Explicit preset metadata is the fallback.
    const ctxWindow =
      auto.contextWindow ??
      (await detectServerContextWindow(resolvedBaseUrl, {
        apiKey: startApiKey,
        extraHeaders: providerCred.extraHeaders,
        model: wireModel,
      })) ??
      configuredContextWindow(activeModelEntry);
    cfg = {
      ...cfg,
      contextBudget: clampLocalContextBudget(cfg.contextBudget, ctxWindow, { explicit: explicitContextBudget }),
    };
    cfg.keepLastTurns = keepLastTurnsForBudget(cfg.contextBudget, cfg.keepLastTurns);
    cfg.summarizeTriggerRatio = triggerRatioForBudget(cfg.contextBudget, cfg.summarizeTriggerRatio);
  } else if (activeModelEntry?.contextWindow) {
    const budget = clampLocalContextBudget(cfg.contextBudget, activeModelEntry.contextWindow, { explicit: explicitContextBudget });
    cfg = {
      ...cfg,
      contextBudget: budget,
      keepLastTurns: keepLastTurnsForBudget(budget, cfg.keepLastTurns),
      summarizeTriggerRatio: triggerRatioForBudget(budget, cfg.summarizeTriggerRatio),
    };
  }

  const startSelfHosted = resolveStartSelfHosted({
    provider: startProvider,
    baseUrl: startBaseUrl,
    baseUrlOverridden: flags.baseUrl != null,
    entrySelfHosted: activeModelEntry?.selfHosted,
    entryBaseUrl: activeModelEntry?.baseUrl,
    entrySelected: effectiveLastPicked != null,
    configSelfHosted: cfg.selfHosted,
  });
  // P1A-04: the operator escape hatch beats any per-entry config — a rescue env must apply
  // to a live wedged session without editing config.json. Strict positive-int only; a bogus
  // value is ignored so a typo cannot silently disable the watchdog.
  const importedSubForRefresh =
    allowImport && !activeModelEntry?.connection && !local && providerCred.source === 'subscription'
      ? subProviderFor(startProvider, wireModel)
      : undefined;
  const providerOptions: ProviderOptions = {
    // P1A-04 knobs + P1A-06 capability block, SHADOW_IDLE_MS env override included (F10-01:
    // one shared helper with the TUI rebuild sites so the contract can't drift between them).
    ...entryStreamContract(activeModelEntry ?? undefined, cfg.stream),
    provider: startProvider as 'anthropic' | 'openai' | 'mock',
    model: wireModel,
    apiKey: startApiKey,
    authToken,
    baseUrl: startBaseUrl,
    // Credential-borne endpoint contract. A local launcher rewrites startBaseUrl, in which case
    // these no longer describe the endpoint being called — so they are dropped rather than sent
    // somewhere they were not issued for.
    extraHeaders: local ? undefined : providerCred.extraHeaders,
    wire: local ? undefined : providerCred.wire,
    selfHosted: startSelfHosted,
    reasoningRoundtrip: activeModelEntry?.reasoningRoundtrip ?? cfg.reasoningRoundtrip,
    ...(importedSubForRefresh
      ? {
          refreshApiKey: async (signal?: AbortSignal) => {
            const res = await ensureFreshSubscriptionCredential(importedSubForRefresh, {
              nowSec: Math.floor(Date.now() / 1000),
              signal,
              allowNetwork: !offline,
            });
            return res.refreshed ? res.cred?.token : undefined;
          },
        }
      : {}),
  };
  await discoverLocalThinking(providerOptions, activeModelEntry);
  const provider = createProvider(providerOptions, activeModelEntry);
  const capabilityTarget = capabilityTargetFromProviderOptions(providerOptions, cfg.activeProfile);

  const registry = new ToolRegistry();
  // Own the background-shell registry so we can kill orphaned children on shutdown (killAll had no
  // call site — quitting left dev servers holding their ports across sessions).
  const bg = new BgRegistry();
  // Detached watchers outlive the session by design, so their registry is workspace-scoped: the
  // durable state (.shadow/watchers.json) belongs to the project, not to this process.
  const watchers = new WatcherRegistry(workspaceRoot);
  // Reap at session start, before the first render can report a stale "running". This cannot be
  // left to shutdown: the cases that leak are precisely the ones with no clean shutdown — SIGKILL,
  // a closed terminal, a crash. Doing it here means every entry point (TUI, headless, ACP, web)
  // inherits the cleanup without each one remembering to call it. Cost is one syscall per record,
  // bounded by MAX_WATCHERS.
  const reaped = watchers.reap();
  if (reaped.length > 0) {
    // stderr, not stdout: headless/ACP modes parse stdout, and this must not corrupt a response.
    process.stderr.write(
      `shadow: reaped ${reaped.length} orphaned watcher(s): ${reaped.map((w) => w.name).join(', ')}\n`,
    );
  }
  registerBuiltinTools(registry, {
    bg,
    shellEnvAllowlist: cfg.shellEnvAllowlist,
    shellTimeoutMs: cfg.shellTimeoutMs,
    sandbox: cfg.sandbox,
    // Offline mode: deny run_shell network egress (when the OS sandbox is active) so the
    // only outbound traffic is to the local model server.
    sandboxNetwork: offline ? false : cfg.sandboxNetwork,
    // Offline mode: do NOT register the web tools (web_fetch / web_search). They are simply
    // absent from the registry — the model can't choose what it doesn't have.
    network: !offline,
    vision: activeModelEntry?.capabilities?.vision !== false,
    watchers,
  }); // M1 tools + M5 web tools (web tools gated off when offline)

  // M4: project memory (known facts) — load, expose as a tool. The prompt INDEX is rendered
  // LIVE per provider request via `factsProvider` below (11.6.0 B4 — single facts render site),
  // so mid-session memory writes are visible next turn instead of frozen at bootstrap.
  // F08-05: the index is one line per fact — the model recalls full values on demand via the
  // memory tool, so prompt cost stays flat as facts accumulate.
  const memory = ProjectMemory.load(workspaceRoot);
  registry.register(makeMemoryTool(memory));

  // Agent-maintained todo list — externalizes "what's done / what's next" into a
  // tool. The loop renders the live list into the system prompt each turn (pinned,
  // summarization-proof) so a weak model never loses the plot. The bus event lets
  // the TUI render live progress.
  const todoList = new TodoList();
  registry.register(makeTodoTool(todoList));
  const planMode = new PlanModeState(
    initialPlanMode,
    promptCapabilities,
  );
  registry.register(makePlanWriteTool(planMode, {
    missionUpdatesAvailable: promptCapabilities.has('mission_update'),
  }));
  registry.register(makeExitPlanModeTool(planMode));
  registry.register(makeEnterPlanModeTool(planMode));
  // /goal mission state (Sprint 3 item 3.2): the lead agent's orchestrator view. The
  // loop pins mission.block() into the system prompt; mission_update is the only writer.
  // Registry-shared into sub-agent loops, but the ctx.nestedAgent guard makes it inert there.
  const mission = new MissionState(promptCapabilities);
  registry.register(makeMissionUpdateTool(mission));
  registry.register(makeAskUserQuestionTool());
  // Bind discovery to this session's immutable package selection. A package added/removed on disk
  // takes effect in a new session; it cannot leak new instructions into a running context.
  registry.register(makeSkillTool(skills));
  registry.register(makeSkillManageTool());
  registry.register(makeRepositoryContextTool(cfg.lsp, { isPathExcluded: (path) => context.isSourceExcluded(path) }));
  attachProjectChecks(registry);
  registry.register(makeSecurityFindingsTool((workspace) => checksForRegistry(registry, workspace)));
  // Ops-graph swarm surface (§7): deferred tools, harness-derived origin, deterministic gate.
  // The runtime owns per-call handles + the session-lived enricher pool; disposed at shutdown.
  const opsRuntime = new OpsRuntime();
  const opsDeps = opsRuntime.deps();
  registry.register(makeOpsGraphTool(opsDeps));
  registry.register(makeOpsWritebackTool(opsDeps));
  registry.register(makeOpsEnrichTool(opsDeps));
  // The dispatcher needs the host's real `agent` tool, which the terminal registers later.
  // Late-bound by name at call time; hosts without it (web/ACP) fail closed at dispatch.
  registry.register(makeOpsDispatchTool(opsDeps, () => registry.get('agent')));
  registry.setDenied(harness.tools.remove);
  // Frozen declarations require the non-promoting discovery mode; otherwise legacy reveal would
  // silently reintroduce the exact tools[] mutation the window is meant to prevent.
  const toolSearchMode =
    cfg.capabilityWindow === 'frozen' ? 'schema-in-result' : cfg.toolSearchMode;
  if (toolSearchMode === 'schema-in-result') registry.register(makeDeferredInvokeTool());
  registry.register(makeToolSearch(registry, { mode: toolSearchMode }));
  if (cfg.ptcReadOnly) registry.register(makeRunCodeTool());

  // Runtime readiness is host-specific. The terminal registers agent/jobs/collaboration later;
  // web has a deliberately smaller native surface and connects MCP before finalizing. Keep the
  // structural package immutable here, then let each host fail closed once its registry is done.
  const runtimeCapabilities = {
    availableTools: { has: (name: string) => registry.get(name) !== undefined },
  };
  const harnessRuntimeReadiness = (): HarnessRuntimeReadiness =>
    evaluateHarnessRuntimeReadiness(harness, runtimeCapabilities);
  const assertSessionHarnessRuntimeReady = (): void =>
    assertHarnessRuntimeReady(harness, runtimeCapabilities);

  const wakeup = new WakeupScheduler();
  // F08-12: register user-defined output styles so buildStyledSystem + the /style picker resolve
  // them by name. Jailed loader; failures are non-fatal (a bad styles dir must not break startup).
  try {
    setCustomStyles(discoverCustomStyles(opts.workspaceRoot, homedir()));
  } catch {
    setCustomStyles([]);
  }
  // Facts are NO LONGER baked into the system prompt (11.6.0 B4). `factsProvider` renders the
  // LIVE index per provider request — asIndex() re-reads the store — through the SAME capability
  // gate (a removed memory tool hides the index that tells the model to call it). The loop places
  // the rendered section in the system prompt on non-caching providers and in the uncached message
  // tail on prompt-caching ones. Lead loops only: the sub-agent factory never receives it.
  const factsProvider = (): string => {
    const index = capabilityAwareFactsIndex(memory.asIndex(), promptCapabilities);
    // adj1: a store-level warning (quarantine / refused overwrite) rides EVERY request as a
    // one-line banner until an explicit memory op consumes it — never silently swallowed by
    // the per-turn render. Flattened: a notice must not forge extra prompt sections.
    const notice = memory.peekNotice();
    if (!notice) return index;
    const banner = `⚠ ${notice.replace(/\s+/g, ' ').trim()}`;
    return index ? `${banner}\n${index}` : banner;
  };
  const systemForStyle = (style: OutputStyle): string => buildStyledSystem(baseSystem, style);
  const system = systemForStyle(activeStyle);
  const capabilityWindow =
    cfg.capabilityWindow === 'frozen'
      ? new CapabilityWindow({ registry, stableSystem: system })
      : undefined;

  // Ops trigger feed + HUD (§7/§9). Capability-gated exactly like facts: if ops_graph was
  // removed by the harness, the feed must not instruct the lead to call a missing tool.
  // Existence-checked: a render path NEVER creates the ops DB (review R5) — no ops usage,
  // no store, zero cost. Handles come from the session runtime's refcounted pool; every
  // failure is swallowed (the feed is best-effort context, never turn-blocking).
  const opsDbExists = (): boolean => existsSync(join(opts.workspaceRoot, OPS_DB_PATH));
  const opsEnabled = (): boolean => runtimeCapabilities.availableTools.has('ops_graph') && opsDbExists();
  const opsFeed = (): string => {
    if (!opsEnabled()) return '';
    try {
      const g = opsDeps.graph(opts.workspaceRoot);
      try {
        const run = g.activeRun();
        if (!run) return '';
        // Oldest-100 window (graph default); through_seq = max seq OF THE WINDOW — dropped
        // lines are consumed unseen with a visible omitted-counter (feed.ts documents why).
        const triggers = g.pendingTriggers(run.id);
        return renderOpsFeed(run, triggers, (id) => {
          try {
            return g.getNode(id);
          } catch {
            return undefined;
          }
        });
      } finally {
        opsDeps.release(opts.workspaceRoot);
      }
    } catch {
      return '';
    }
  };
  const opsHud = (): string => {
    if (!opsDbExists()) return '';
    try {
      const g = opsDeps.graph(opts.workspaceRoot);
      try {
        const run = g.activeRun() ?? g.listRuns().sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        return run ? opsHudLine(run, g.coverage(run.id)) : '';
      } finally {
        opsDeps.release(opts.workspaceRoot);
      }
    } catch {
      return '';
    }
  };

  // P2-13: opt-in retention sweep — runs BEFORE this session's log is opened so a sweep can
  // never archive the very session that is starting (even with sessionRetentionKeep: 0), and
  // the explicit --resume target is excluded by id so hydration never reads a moved file.
  // ARCHIVE only (never delete), one-line notice so the move is visible where it happens.
  // Best-effort: a retention failure must never block startup. The dry-run twin lives in
  // `/doctor` (see doctor.ts), surfaced BEFORE any pruning.
  try {
    const ret = flags.ephemeral ? { archived: [], archiveDir: '' } : applyRetention(workspaceRoot, cfg, {
      excludeIds: opts.resumeSessionPath ? [SessionLog.sessionIdFromPath(opts.resumeSessionPath)] : undefined,
    });
    if (ret.archived.length) {
      write(lc.gray(`Retention: archived ${ret.archived.length} session log(s) to ${ret.archiveDir} (recoverable — never deleted).`) + '\n');
    }
  } catch {
    /* best-effort */
  }

  // M4: append-only, redacted session log for this process.
  const sessionLog = flags.ephemeral ? SessionLog.ephemeral(workspaceRoot) : SessionLog.open(workspaceRoot);

  const contextOpts = {
    contextBudget: cfg.contextBudget,
    triggerRatio: cfg.summarizeTriggerRatio,
    keepLastTurns: cfg.keepLastTurns,
    // P1B-02: microcompaction (clear stale tool-result bodies before the summarizer fires). ON by
    // default; this wires the disable switch so `microcompact: false` actually takes effect.
    microcompact: cfg.microcompact,
    microcompactRatio: cfg.microcompactTriggerRatio,
  };
  let context: Context;
  if (opts.resumeSessionPath) {
    const resumed = resumeSession(opts.resumeSessionPath, contextOpts);
    context = resumed.context;
    sessionLog.setTitle(SessionLog.titleFor(opts.resumeSessionPath));
    restoreSessionState({ mission, planMode, todoList }, resumed.state);
    if (mission.active) write(`Mission resumed: ${mission.snapshot().mission} (${mission.snapshot().phase}, ${mission.snapshot().tasks.length} task(s)).\n`);
    write(`Resumed session ${opts.resumeSessionPath} (${context.messages().length} messages in context).\n`);
    // Background sub-agent recovery note (tasks captured via extended snapshot)
    const recoveredTasks = (context as any)._subAgentTasks || [];
    if (recoveredTasks.length) {
      write(` (recovered ${recoveredTasks.length} sub-agent bg task record(s) from prior snapshot)\n`);
      const note = `Recovered bg sub-agent tasks from snapshot: ${JSON.stringify(recoveredTasks)}`;
      context.append({ role: 'user', synthetic: true, content: [{ type: 'text', text: note }] });
    }
  } else {
    context = new Context(contextOpts);
  }
  sessionLog.bindSessionState(context, () => captureSessionState({ mission, planMode, todoList, harness: harnessState }));

  // Provenance: record once, up front, which model/provider/harness/version produced this
  // session. Written for new sessions only — a resumed session keeps the header it was born
  // with, so `/model` switches across a resume never rewrite history.
  if (!opts.resumeSessionPath) {
    sessionLog.recordProvenance({
      model: cfg.model,
      provider: cfg.provider,
      baseUrl: configuredBaseUrl,
      cwd: workspaceRoot,
    });
  }

  const connectMcp = async (): Promise<Array<{ stop(): void }>> => {
    // Offline mode: skip MCP servers entirely — they are outbound connectors (another egress
    // vector), so an offline session keeps nothing but the local model.
    if (offline) {
      const mcpCount = Object.keys(cfg.mcpServers ?? {}).length;
      if (mcpCount > 0) write(lc.gray(`Offline: skipping ${mcpCount} MCP server(s).`) + '\n');
      return [];
    }
    // P3-08 Phase 3: stdio children get the OS jail (network off unless granted per server).
    return await registerMcpServers(registry, cfg.mcpServers, workspaceRoot, undefined, {
      // The session's RESOLVED granted roots — same list run_shell receives (jails agree).
      additionalRoots,
      enabled: (cfg.sandbox ?? 'auto') !== 'off',
      failurePolicy: cfg.sandboxFailurePolicy ?? 'auto',
    });
  };

  const activateModel = async (
    entry: ModelEntry,
    signal?: AbortSignal,
  ): Promise<{ provider: ReturnType<typeof createProvider>; model: string; capabilityTarget: Readonly<CapabilityTarget> }> => {
    signal?.throwIfAborted();
    assertAccountPresetCompatible(entry);
    let nextProvider = entry.provider;
    const configuredBaseUrl = resolveBaseUrl(entry.provider, entry.baseUrl, entry.connection);
    let baseUrl = configuredBaseUrl;
    const cred = resolveEntryCredential(entry, { vaultIsLocked: vaultExists() && !vaultUnlocked() });
    if (!cred.ok) {
      throw new Error(
        `fallback "${entry.label}" needs vault slot "${cred.slot}", which is ${cred.reason === 'locked' ? 'locked' : 'empty'}`,
      );
    }
    // Same credential resolution as boot, including the endpoint binding: a live switch onto a
    // model that has an imported subscription credential must carry that credential's base URL,
    // headers and wire, or it would send the token to the previous model's endpoint.
    if (allowImport && !entry.connection) {
      const subForEntry = subProviderFor(entry.provider, entry.model);
      if (subForEntry) {
        await ensureFreshSubscriptionCredential(subForEntry, {
          nowSec: Math.floor(Date.now() / 1000),
          allowNetwork: !offline,
          signal,
        });
      }
    }
    const entryCred =
      cred.source === 'provider'
        ? resolveProviderCredential(entry.provider, { model: entry.model, allowImport, configuredBaseUrl })
        : { bearer: cred.apiKey, source: 'store' as const };
    if (entryCred.conflict) write(lc.yellow(`⚠ ${entryCred.conflict}\n`));
    if (entryCred.baseUrl) baseUrl = entryCred.baseUrl;
    let apiKey = entryCred.bearer;
    // Auto endpoint: same contract as boot — the box's current load wins over the preset's id.
    const auto = await resolveAutoModel(entry);
    if (auto.baseUrl) baseUrl = auto.baseUrl;
    const wireModel = auto.model ?? entry.model;
    let hardWindow = auto.contextWindow ?? configuredContextWindow(entry);
    const local = await opts.launchLocalServer(entry, offline);
    signal?.throwIfAborted();
    if (local) {
      nextProvider = local.provider;
      baseUrl = local.baseUrl;
      apiKey = local.apiKey;
      hardWindow = local.ctxWindow;
    } else if (offline && !isLocalBaseUrl(baseUrl)) {
      throw new Error(`offline mode refused cloud fallback "${entry.label}"`);
    } else if (isLocalBaseUrl(baseUrl) && baseUrl) {
      hardWindow = (await detectServerContextWindow(baseUrl)) ?? hardWindow;
      signal?.throwIfAborted();
    }

    const budget = hardWindow
      ? clampLocalContextBudget(baseContextPolicy.contextBudget, hardWindow)
      : baseContextPolicy.contextBudget;
    const policy = {
      contextBudget: budget,
      triggerRatio: triggerRatioForBudget(budget, baseContextPolicy.triggerRatio),
      keepLastTurns: keepLastTurnsForBudget(budget, baseContextPolicy.keepLastTurns),
    };
    const nextOptions: ProviderOptions = {
      // P1A-04 knobs + P1A-06 capability block (F10-01 shared helper — see entryStreamContract).
      ...entryStreamContract(entry, cfg.stream),
      provider: nextProvider,
      model: wireModel,
      apiKey,
      authToken: cred.authToken,
      baseUrl,
      // A local launcher rewrote baseUrl, so the credential's endpoint contract no longer applies.
      extraHeaders: local ? undefined : entryCred.extraHeaders,
      wire: local ? undefined : entryCred.wire,
      selfHosted: entry.selfHosted,
      reasoningRoundtrip: entry.reasoningRoundtrip ?? cfg.reasoningRoundtrip,
    };
    await discoverLocalThinking(nextOptions, entry, signal);
    const next = createProvider(nextOptions, entry);
    // All awaited construction/probing is complete. Keep activation atomic: an obsolete turn may
    // have warmed a local server, but it must not switch the live model, config, or context policy.
    signal?.throwIfAborted();
    context.setPolicy(policy, true);
    cfg.provider = nextProvider;
    cfg.connection = entry.connection;
    cfg.model = entry.model;
    cfg.baseUrl = baseUrl;
    cfg.contextBudget = policy.contextBudget;
    cfg.summarizeTriggerRatio = policy.triggerRatio;
    cfg.keepLastTurns = policy.keepLastTurns;
    // The WIRE model is what callers must propagate to sub-agents and the loop, while
    // `cfg.model` stays the entry's identity (see AgentSession.wireModel).
    return { provider: next, model: wireModel, capabilityTarget: capabilityTargetFromProviderOptions(nextOptions, cfg.activeProfile) };
  };

  return {
    cfg,
    baseContextPolicy,
    provider,
    registry,
    bg,
    watchers,
    memory,
    todoList,
    planMode,
    mission,
    wakeup,
    skills,
    harness,
    harnessState,
    harnessRuntimeReadiness,
    assertHarnessRuntimeReady: assertSessionHarnessRuntimeReady,
    factsProvider,
    opsFeed,
    opsHud,
    system,
    systemForStyle,
    sessionLog,
    context,
    offline,
    activeModelEntry,
    wireModel,
    startProvider,
    startBaseUrl,
    startSelfHosted,
    capabilityTarget,
    workspaceRoot,
    additionalRoots,
    connectMcp,
    activateModel,
    opsRuntime,
    opsDeps,
    capabilityWindow,
  };
}

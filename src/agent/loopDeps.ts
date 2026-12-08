import type { LoopDeps } from './loop.js';
import type { ShadowConfig } from '../config.js';
import type { Provider, ToolCall } from '../provider/provider.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ApprovalGate, SessionApprovals } from './approval.js';
import type { ReadTracker } from '../tools/readTracker.js';
import type { EventBus } from './events.js';
import type { Budget } from './budget.js';
import type { Context } from './context.js';
import type { TodoList } from './todo.js';
import type { PlanModeState } from './planMode.js';
import type { MissionState } from './mission.js';
import type { PendingNotifications } from './busListeners.js';
import type { SessionLog as SessionLogType } from '../state/session.js';
import { resolveParallelTools } from '../config/familyProfiles.js';
import { sandboxToolAvailable } from '../safety/sandbox.js';
import { checksForRegistry } from '../checks/registry.js';

/**
 * The parts of `LoopDeps` that genuinely differ per call site. Everything else is
 * derived from `cfg` and was, until this factory existed, copy-pasted at three sites
 * (the headless CLI run, the TUI turn, and the sub-agent tool) where it had already
 * begun to drift.
 */
export interface LoopDepsInput {
  cfg: ShadowConfig;
  provider: Provider;
  registry: ToolRegistry;
  gate: ApprovalGate;
  bus: EventBus;
  budget: Budget;
  context: Context;
  signal: AbortSignal;
  /**
   * The LIVE model, not `cfg.model` — a `/model` switch changes the family mid-session
   * and `parallelTools` is resolved against whatever is passed here.
   */
  model: string;
  /** Fully composed system prompt (style, standing goal, sub-agent prefix already applied).
   *  Facts-free by contract (11.6.0 B4): live facts render per turn via `factsProvider`. */
  system: string;
  workspaceRoot: string;
  additionalRoots?: string[];
  forceConfirm?: (call: ToolCall, risk: string) => string | null;
  todoList?: TodoList;
  planMode?: PlanModeState;
  /** Lead-loop only — the sub-agent factory deliberately omits it (delegates don't see the mission). */
  mission?: MissionState;
  /** TUI streams shell output; headless and sub-agents do not. */
  streamShell: boolean;
  sessionLog?: SessionLogType;
  /**
   * SESSION-lifetime "approve for session/prefix" grants. Call sites that build a loop PER USER
   * MESSAGE must pass one shared instance — grants stored on the loop itself die with it.
   */
  approvals?: SessionApprovals;
  /**
   * SESSION-lifetime read-before-edit tracker, for the same reason as `approvals`: a new loop is
   * built per user message, so a per-loop tracker forgot every file read in an earlier turn and
   * refused the next edit with "read it in this conversation first" — which the model had, one
   * message ago. It also silently dropped the stale-file (mtime) protection between turns.
   */
  readTracker?: ReadTracker;
  continuityState?: string;
  /**
   * LIVE facts index for the LEAD loop (11.6.0 B4). The sub-agent factory deliberately omits it
   * (like `mission`) — delegates must not inherit the lead session's facts.
   */
  factsProvider?: LoopDeps['factsProvider'];
  /** LIVE ops trigger feed — LEAD loop only (sub-agent factories omit it, like facts). */
  opsFeed?: LoopDeps['opsFeed'];
  /** Queued background sub-agent notifications — LEAD loop only, drained at paired tool boundaries. */
  pendingNotifications?: PendingNotifications;
  resolveFallback?: LoopDeps['resolveFallback'];
  /** The previous run's stop reason when the caller tracks it (honest empty-response diagnosis — P1A-08). */
  priorStopReason?: LoopDeps['priorStopReason'];
}

/**
 * Assemble `LoopDeps` from the live objects plus config. The cfg-derived fields are
 * identical at every call site by construction, so a new consumer (e.g. the web server)
 * cannot silently miss one.
 */
export function buildLoopDeps(input: LoopDepsInput): LoopDeps {
  const { cfg } = input;
  const activePreset = cfg.models?.find((m) => m.model === input.model && m.provider === input.provider.name)
    ?? cfg.models?.find((m) => m.model === input.model);
  return {
    provider: input.provider,
    registry: input.registry,
    gate: input.gate,
    bus: input.bus,
    budget: input.budget,
    context: input.context,
    checks: input.registry.get('project_checks') ? checksForRegistry(input.registry, input.workspaceRoot) : undefined,
    signal: input.signal,
    model: input.model,
    system: input.system,
    workspaceRoot: input.workspaceRoot,
    additionalRoots: input.additionalRoots,
    forceConfirm: input.forceConfirm,
    todoList: input.todoList,
    planMode: input.planMode,
    mission: input.mission,
    streamShell: input.streamShell,
    sessionLog: input.sessionLog,
    approvals: input.approvals,
    readTracker: input.readTracker,
    continuityState: input.continuityState,
    factsProvider: input.factsProvider,
    opsFeed: input.opsFeed,
    pendingNotifications: input.pendingNotifications,
    resolveFallback: input.resolveFallback,
    priorStopReason: input.priorStopReason,

    // --- derived from cfg; identical at every call site ---
    maxOutputTokens: cfg.maxOutputTokens,
    temperature: activePreset?.temperature ?? cfg.temperature,
    topP: activePreset?.topP ?? cfg.topP,
    presencePenalty: activePreset?.presencePenalty ?? cfg.presencePenalty,
    repetitionPenalty: activePreset?.repetitionPenalty ?? cfg.repetitionPenalty,
    effort: cfg.effort,
    cacheTtl: cfg.cacheTtl,
    fastMode: cfg.fastMode,
    dryRun: cfg.dryRun,
    maxToolResultChars: cfg.maxToolResultChars,
    contextBudget: cfg.contextBudget,
    permissionRules: cfg.permissionRules,
    autoClassifier: cfg.autoClassifier,
    hooks: cfg.hooks,
    diagnostics: cfg.diagnostics,
    // Auto-format after writes (plan 2.1): config block threaded to the file tools. Sub-agents
    // inherit it via agentTool's `...base` spread.
    formatters: cfg.formatters,
    // LSP diagnostics after writes (plan 3.1): config block for the loop-level fold-in. The
    // servers themselves are cached per workspace root (src/agent/lsp/index.ts), so this block
    // seeds the service once and every later call reuses the warmed children.
    lsp: cfg.lsp,
    // Spend guardrails (plan 2.3): the soft step/cost budget, when configured. Derived here so
    // headless, TUI, and sub-agent call sites all get it identically.
    spendGuard: cfg.budget,
    // Loop guard v2 (frosty-spark incident): cumulative per-(tool,args) failure limits, derived
    // here so headless, TUI, and sub-agent call sites all get it identically. 0/0 disables.
    loopGuard2: { nudge: cfg.loopGuardNudge, fatal: cfg.loopGuardFatal },
    // P2-12 — confinement-aware approval escalation. `sandbox: 'off'` is set by index.ts for
    // --no-sandbox/--yolo/unrestricted/full-autonomy (an EXPLICIT waiver → undefined, no
    // escalation). Otherwise the truth is whether this host has the tool to confine with.
    sandboxFailurePolicy: cfg.sandboxFailurePolicy,
    shellConfined: cfg.sandbox === 'off' ? undefined : sandboxToolAvailable(),
    // The confinement level as a VALUE, so the runtime-context block can state it honestly.
    // `sandbox: 'off'` is an explicit waiver → danger-full-access; otherwise the mode is
    // workspace-write and `shellConfined` says whether this host can actually enforce it.
    sandboxMode: cfg.sandbox === 'off' ? 'danger-full-access' : 'workspace-write',
    models: cfg.models,
    fallbackModel: cfg.fallbackModel,
    baseUrl: activePreset?.baseUrl ?? cfg.baseUrl,
    selfHosted: activePreset?.selfHosted ?? cfg.selfHosted,
    // explicit config > family profile > global default, resolved on the live model
    parallelTools: resolveParallelTools(cfg, input.model),
  };
}

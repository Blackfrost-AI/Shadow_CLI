import type { ApprovalGate, SessionApprovals } from '../agent/approval.js';
import type { Budget } from '../agent/budget.js';
import type { Context } from '../agent/context.js';
import type { EventBus } from '../agent/events.js';
import type { MissionState } from '../agent/mission.js';
import type { PlanModeState } from '../agent/planMode.js';
import type { OutputStyle } from '../agent/styles.js';
import type { TodoList } from '../agent/todo.js';
import type { WatcherRegistry } from '../agent/watcher.js';
import type { WorkCenter } from '../app/workCenter.js';
import type { ShadowConfig } from '../config.js';
import type { SessionHarnessSnapshot } from '../state/sessionState.js';
import type { Provider, ToolCall } from '../provider/provider.js';
import type { AutonomyLevel } from '../safety/permissions.js';
import type { SkillEntry } from '../skills/loader.js';
import type { SessionLog } from '../state/session.js';
import type { HistoricalWorkItem } from '../state/workCenterPersistence.js';
import type { BgRegistry } from '../tools/bgShell.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { CapabilityWindow } from '../agent/capabilityWindow.js';

export interface TuiStyleState {
  style: OutputStyle;
  setStyle: (style: OutputStyle) => void;
  systemForStyle?: (style: OutputStyle) => string;
}

export interface TuiOpts {
  mcpManager?: import('../mcp/manager.js').McpManager;
  consultations?: import('../agent/consultation.js').ConsultationService;
  runNativeTool?: (
    name: string,
    input: unknown,
    signal: AbortSignal,
    parentBudget: Budget,
  ) => Promise<import('../tools/types.js').ToolResult>;
  /** Publish the live UI gate used by native worker/consultation calls. */
  onApprovalGate?: (gate: ApprovalGate, approvals?: SessionApprovals) => void;
  provider: Provider;
  /** Effective endpoint backing `provider` (including a managed local server's generated port). */
  activeBaseUrl?: string;
  /** Runtime classification for `provider`; needed for explicitly self-hosted public endpoints. */
  activeSelfHosted?: boolean;
  /** Credential-free identity captured from the options that created the active provider. */
  activeCapabilityTarget?: Readonly<import('../doctor/capabilityRecords.js').CapabilityTarget>;
  registry: ToolRegistry;
  bus: EventBus;
  context: Context;
  sessionLog: SessionLog;
  /** Shared mutable holder for the live session log across /fork switches. */
  sessionLogBox?: { current: SessionLog };
  forceConfirm?: (call: ToolCall, risk: string) => string | null;
  system: string;
  /** Live workspace-facts index threaded to the lead loop's deps. */
  factsProvider?: () => string;
  /** Opt-in session-lifetime stable capability projection. */
  capabilityWindow?: CapabilityWindow;
  /** One-line ops HUD summary; '' when no ops run. */
  opsHud?: () => string;
  /** Live ops feed injected into the lead loop. */
  opsFeed?: () => string;
  /** `/ops` operator command. */
  opsCommand?: (arg: string, pushLine: (text: string, opts?: { error?: boolean; system?: boolean }) => void) => void;
  workspaceRoot: string;
  cfg: ShadowConfig;
  /** --models allowlist: model labels for Ctrl+P quick cycling. */
  models?: string[];
  baseContextPolicy?: { contextBudget: number; triggerRatio: number; keepLastTurns: number };
  autonomy: AutonomyLevel;
  bypass: boolean; // --yolo
  offline?: boolean; // --offline (Offline Shadow Mode)
  /** Resolves when background MCP connect settles. */
  mcpPending?: Promise<void>;
  version: string;
  styleState?: TuiStyleState;
  todoList?: TodoList;
  /** Projection of agents, background shells, and plan items. */
  workCenter?: WorkCenter;
  /** Authoritative background-shell registry used by Work Center controls. */
  bgRegistry?: BgRegistry;
  /** Detached watcher registry — work that outlives the session. */
  watchers?: WatcherRegistry;
  /** Read-only cross-session Work Center query. */
  workHistory?: (session?: string) => HistoricalWorkItem[];
  planMode?: PlanModeState;
  /** Session /goal mission — drives the pinned HUD row and /goal slash commands. */
  mission?: MissionState;
  /** Immutable harness identity persisted across /fork, /rewind and renderer snapshots. */
  harness?: SessionHarnessSnapshot;
  /** Test/embedding override for owner-only session harness bindings. */
  harnessBindingsDir?: string;
  /** Skill catalog frozen with the selected harness stack at session start. */
  skills?: SkillEntry[];
  /** Background sub-agent results drained into the next user turn. */
  pendingNotifications?: { drain(): string[]; size(): number };
  wakeupHandler?: { fire: (task: string, reason: string) => void };
  /** Extra granted roots (--add-dir / additionalDirectories). */
  additionalRoots?: string[];
  onAutonomyChange?: (level: AutonomyLevel) => void;
  onModelSwitch?: (provider: Provider, model: string) => void;
  setAbortGetter?: (fn: () => AbortController | null) => void;
}

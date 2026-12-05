/**
 * WorkCenter — a renderer-neutral derived projection of all active work: subagents,
 * background shells, and planning items. The authoritative sources remain AgentTool,
 * BgRegistry, TodoList, and session storage; WorkCenter subscribes to lifecycle events
 * and projects a unified queryable view without becoming a second execution engine.
 *
 * Provides stable IDs, status transitions, timestamps, ownership/nesting, activity detail,
 * and bounded transcript retention. Completed items remain visible for the session.
 */

import type { TodoItem } from '../agent/todo.js';
import type { EventBus, LoopEvent } from '../agent/events.js';
import { redactString } from '../util/redact.js';

export type WorkItemType = 'subagent' | 'bgshell' | 'watcher' | 'plan' | 'connector';

/** Minimal shape of a durable watcher record, kept structural to avoid a runtime dependency. */
export interface WatcherView {
  name: string;
  command: string;
  intervalSec: number;
  startedAt: number;
  logPath: string;
  status: 'running' | 'stopped' | 'failed';
}

export type WorkItemStatus = 'queued' | 'running' | 'waiting' | 'paused' | 'partial' | 'interrupted' | 'completed' | 'failed' | 'cancelled';

export interface WorkItemActivity {
  timestamp: number;
  type: 'tool' | 'output' | 'detail';
  tool?: string;
  text?: string;
}

export interface WorkItem {
  id: string;
  type: WorkItemType;
  status: WorkItemStatus;
  description: string;
  owner?: string; // parent work item ID
  depth: number; // nesting level (0 = top-level)
  startedAt: number;
  lastActivityAt: number;
  endedAt?: number;
  currentActivity?: string; // current tool name or state
  // Counters when available
  inputTokens?: number;
  outputTokens?: number;
  costUSD?: number;
  toolCalls?: number;
  // Final result or exit reason
  exitReason?: string;
  finalOutput?: string;
  artifactIds?: string[];
  verification?: 'passed' | 'failed' | 'unverified';
  profile?: string;
  provider?: string;
  model?: string;
  jobId?: string;
  /** Only background subagents can be cancelled independently today. */
  background?: boolean;
  priority?: 'low' | 'normal' | 'high';
  retryable?: boolean;
  retryOf?: string;
  retryCount?: number;
  /** Bounded safe query facets; arbitrary tool arguments are never retained. */
  tools?: string[];
  files?: string[];
  // Bounded activity transcript
  activities: WorkItemActivity[];
}

export interface WorkCenterFilters {
  type?: WorkItemType | WorkItemType[];
  status?: WorkItemStatus | WorkItemStatus[];
  owner?: string;
}

export interface WorkCenterSnapshot {
  version: 1;
  capturedAt: number;
  items: WorkItem[];
}

/**
 * Limit for activity records per work item. Can be overridden via SHADOW_WORK_TRANSCRIPT_LIMIT
 * environment variable (validated positive integer with safe upper bound).
 */
const DEFAULT_ACTIVITY_LIMIT = 100;
const MAX_ACTIVITY_LIMIT = 10000;
const MAX_DETAIL_CHARS = 1000;
const MAX_FINAL_OUTPUT_CHARS = 64 * 1024;
/** Cap retained terminal (finished/failed/cancelled) items so long sessions stay O(1) in RAM & disk. */
const MAX_TERMINAL_ITEMS = 200;

function getActivityLimit(): number {
  const env = process.env.SHADOW_WORK_TRANSCRIPT_LIMIT;
  if (!env) return DEFAULT_ACTIVITY_LIMIT;
  const parsed = parseInt(env, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_ACTIVITY_LIMIT;
  return Math.min(parsed, MAX_ACTIVITY_LIMIT);
}

export class WorkCenter {
  private readonly items = new Map<string, WorkItem>();
  private readonly activityLimit: number;
  private busUnsubscribe?: () => void;
  private readonly listeners = new Set<(snapshot: WorkCenterSnapshot) => void>();

  constructor(activityLimit?: number) {
    this.activityLimit = activityLimit ?? getActivityLimit();
  }

  /** Injected durable watcher source; see attachWatchers. */
  private watcherSource?: { list(): WatcherView[] };

  /** Subscribe to event bus lifecycle events to track work items */
  subscribe(bus: EventBus): void {
    this.busUnsubscribe?.();
    this.busUnsubscribe = bus.on((e) => this.handleEvent(e));
  }

  /** Unsubscribe from event bus */
  unsubscribe(): void {
    this.busUnsubscribe?.();
    this.busUnsubscribe = undefined;
  }

  onUpdate(listener: (snapshot: WorkCenterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private pruneTerminalItems(): void {
    if (this.items.size <= MAX_TERMINAL_ITEMS) return;
    const terminal: WorkItem[] = [];
    for (const item of this.items.values()) {
      if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled' || item.status === 'partial' || item.status === 'interrupted') {
        terminal.push(item);
      }
    }
    if (terminal.length <= MAX_TERMINAL_ITEMS) return;
    terminal.sort((a, b) => (a.endedAt ?? a.lastActivityAt) - (b.endedAt ?? b.lastActivityAt));
    const excess = terminal.length - MAX_TERMINAL_ITEMS;
    for (let i = 0; i < excess; i++) this.items.delete(terminal[i]!.id);
  }

  private notify(): void {
    this.pruneTerminalItems();
    if (!this.listeners.size) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* observers cannot break execution */ }
    }
  }

  private handleEvent(e: LoopEvent): void {
    switch (e.type) {
      case 'mcp_call': {
        const id = `mcp_${e.progressToken}`;
        const item = this.items.get(id) ?? { id, type: 'connector' as const, status: 'running' as const,
          description: redactString(`${e.server} · ${e.tool}`).slice(0, MAX_DETAIL_CHARS), depth: 0,
          startedAt: e.startedAt, lastActivityAt: e.lastActivityAt, activities: [], verification: 'unverified' as const };
        item.status = e.status;
        item.lastActivityAt = e.lastActivityAt;
        if (e.status !== 'running') { item.endedAt = e.lastActivityAt; item.currentActivity = undefined; }
        this.items.set(id, item); this.notify(); break;
      }
      case 'mcp_progress': {
        const item = this.items.get(`mcp_${e.progressToken}`);
        if (item && item.status === 'running') {
          item.lastActivityAt = e.lastActivityAt;
          item.currentActivity = `${e.progress}${e.total === undefined ? '' : '/' + e.total}${e.message ? ' · ' + redactString(e.message) : ''}`.slice(0, MAX_DETAIL_CHARS);
          this.addActivity(item, { timestamp: e.lastActivityAt, type: 'detail', text: item.currentActivity });
          this.notify();
        }
        break;
      }
      case 'todo': {
        // TodoList already publishes this renderer-neutral event on every surface. Consuming it
        // here keeps plan projection parity for Ink, pi, web, ACP, and headless sessions.
        this.syncTodos(e.items);
        break;
      }
      case 'subagent_start': {
        const existing = this.items.get(e.taskId);
        if (existing) {
          // Re-announcement after queue wait
          existing.status = e.queued ? 'queued' : 'running';
          existing.lastActivityAt = Date.now();
          existing.background = e.background ?? existing.background;
          existing.owner = e.parentId ?? existing.owner;
          existing.depth = e.depth ?? existing.depth;
          existing.priority = e.priority ?? existing.priority;
          existing.profile = e.profile ?? existing.profile;
          existing.provider = e.provider ?? existing.provider;
          existing.model = e.model ?? existing.model;
          existing.jobId = e.jobId ?? existing.jobId;
        } else {
          const now = Date.now();
          this.items.set(e.taskId, {
            id: e.taskId,
            type: 'subagent',
            status: e.queued ? 'queued' : 'running',
            description: redactString(e.description || `${e.subagentType} task`).slice(0, MAX_DETAIL_CHARS),
            owner: e.parentId,
            depth: e.depth ?? 0,
            startedAt: now,
            lastActivityAt: now,
            background: e.background === true,
            priority: e.priority ?? 'normal',
            profile: e.profile,
            provider: e.provider,
            model: e.model,
            jobId: e.jobId,
            activities: [],
          });
        }
        const worker = this.items.get(e.taskId);
        if (worker?.jobId) this.projectJobEvidence(worker);
        this.notify();
        break;
      }
      case 'subagent_end': {
        const item = this.items.get(e.taskId);
        if (item) {
          if (item.status !== 'cancelled') item.status = e.status ?? (e.ok ? 'completed' : 'failed');
          if (e.stopReason) item.exitReason = e.stopReason;
          if (e.jobId) item.jobId = e.jobId;
          if (e.answer !== undefined) item.finalOutput = redactString(e.answer).slice(0, MAX_FINAL_OUTPUT_CHARS);
          if (e.artifactIds) item.artifactIds = e.artifactIds.slice(0, 100).map((id) => redactString(id).slice(0, 500));
          item.verification ??= 'unverified';
          item.endedAt = Date.now();
          item.lastActivityAt = item.endedAt;
          item.currentActivity = undefined;
          if (item.jobId) this.projectJobEvidence(item);
        }
        this.notify();
        break;
      }
      case 'tool_start': {
        if (e.subagent) {
          const item = this.items.get(e.subagent);
          if (item) {
            item.currentActivity = e.call.name;
            item.lastActivityAt = Date.now();
            item.toolCalls = (item.toolCalls ?? 0) + 1;
            if (!item.tools?.includes(e.call.name)) item.tools = [...(item.tools ?? []), e.call.name].slice(-100);
            const input = e.call.input as Record<string, unknown> | null;
            if (input && typeof input === 'object') {
              const rawPath = typeof input.path === 'string' ? input.path : typeof input.file_path === 'string' ? input.file_path : undefined;
              if (rawPath && rawPath.length <= 1000 && !/[\r\n\0]/.test(rawPath)) {
                const safePath = redactString(rawPath).slice(0, 500);
                if (!item.files?.includes(safePath)) item.files = [...(item.files ?? []), safePath].slice(-100);
              }
            }
            this.addActivity(item, {
              timestamp: Date.now(),
              type: 'tool',
              tool: e.call.name,
            });
            this.notify();
          }
        }
        break;
      }
      case 'tool_end': {
        if (e.subagent) {
          const item = this.items.get(e.subagent);
          if (item) {
            item.currentActivity = undefined;
            item.lastActivityAt = Date.now();
            this.addActivity(item, {
              timestamp: Date.now(),
              type: 'detail',
              tool: e.call.name,
              text: redactString(e.result.summary || '').slice(0, MAX_DETAIL_CHARS),
            });
            this.notify();
          }
        }
        break;
      }
      case 'subagent_usage': {
        if (e.taskId) {
          const item = this.items.get(e.taskId);
          if (item) {
            item.inputTokens = e.inputTokens;
            item.outputTokens = e.outputTokens;
            item.costUSD = e.costUSD;
            item.lastActivityAt = Date.now();
            this.notify();
          }
        }
        break;
      }
      case 'task_notification': {
        const item = this.items.get(e.taskId);
        if (item) {
          item.finalOutput = redactString(e.answer).slice(0, MAX_FINAL_OUTPUT_CHARS);
          item.lastActivityAt = Date.now();
          this.notify();
        }
        break;
      }
      case 'cancel_subagent': {
        if (e.taskId === '*') {
          // Cancel all running background subagents
          for (const item of this.items.values()) {
            if (item.type === 'subagent' && (item.status === 'running' || item.status === 'queued' || item.status === 'paused')) {
              item.status = 'cancelled';
              item.endedAt = Date.now();
              item.lastActivityAt = item.endedAt;
              item.currentActivity = undefined;
            }
          }
        } else {
          const item = this.items.get(e.taskId);
          if (item && item.type === 'subagent' && (item.status === 'running' || item.status === 'queued' || item.status === 'paused')) {
            item.status = 'cancelled';
            item.endedAt = Date.now();
            item.lastActivityAt = item.endedAt;
            item.currentActivity = undefined;
          }
        }
        this.notify();
        break;
      }
      case 'subagent_paused': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent' && (item.status === 'running' || item.status === 'queued')) {
          item.status = 'paused';
          item.currentActivity = 'paused at safe boundary';
          item.lastActivityAt = Date.now();
          this.notify();
        }
        break;
      }
      case 'pause_subagent': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent' && (item.status === 'running' || item.status === 'queued')) {
          item.currentActivity = 'pause requested';
          item.lastActivityAt = Date.now();
          this.notify();
        }
        break;
      }
      case 'resume_subagent': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent' && item.currentActivity === 'pause requested') {
          item.currentActivity = undefined;
          item.lastActivityAt = Date.now();
          this.notify();
        }
        break;
      }
      case 'subagent_resumed': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent' && item.status === 'paused') {
          item.status = 'running';
          item.currentActivity = undefined;
          item.lastActivityAt = Date.now();
          this.notify();
        }
        break;
      }
      case 'set_subagent_priority': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent' && item.status === 'queued') {
          item.priority = e.priority;
          item.lastActivityAt = Date.now();
          this.notify();
        }
        break;
      }
      case 'subagent_retryable': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent') {
          item.retryable = true;
          this.notify();
        }
        break;
      }
      case 'subagent_retry_link': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent') {
          item.retryOf = e.retryOf;
          item.retryCount = e.retryCount;
          item.retryable = true;
          this.notify();
        }
        break;
      }
      case 'subagent_retry_count': {
        const item = this.items.get(e.taskId);
        if (item?.type === 'subagent') {
          item.retryCount = e.retryCount;
          this.notify();
        }
        break;
      }
    }
  }

  private addActivity(item: WorkItem, activity: WorkItemActivity): void {
    item.activities.push(activity);
    item.lastActivityAt = activity.timestamp;
    // Enforce bounded retention
    if (item.activities.length > this.activityLimit) {
      item.activities.shift();
    }
  }

  /** Register a background shell (called by BgRegistry on shell launch) */
  registerShell(id: string, command: string, startedAt: number): void {
    const firstToken = command.trim().split(/\s+/, 1)[0] ?? '';
    // Shell arguments routinely contain credentials. Retain only a safe executable hint.
    const commandHint = firstToken && !firstToken.includes('=') ? firstToken.slice(0, 200) : 'background shell';
    this.items.set(id, {
      id,
      type: 'bgshell',
      status: 'running',
      description: commandHint,
      depth: 0,
      startedAt,
      lastActivityAt: startedAt,
      activities: [],
    });
    this.notify();
  }

  /** Update background shell status (called by BgRegistry on exit) */
  updateShellStatus(
    id: string,
    status: 'running' | 'completed' | 'failed',
    exitCode?: number | null,
    signal?: string | null,
  ): void {
    const item = this.items.get(id);
    if (item && item.type === 'bgshell') {
      if (item.status === 'cancelled' && status !== 'running') {
        item.lastActivityAt = Date.now();
        return;
      }
      item.status = status;
      item.lastActivityAt = Date.now();
      if (status !== 'running') {
        item.endedAt = Date.now();
        item.currentActivity = undefined;
        if (exitCode !== undefined && exitCode !== null) {
          item.exitReason = `exit code ${exitCode}`;
        } else if (signal) {
          item.exitReason = `signal ${signal}`;
        }
      }
      this.notify();
    }
  }

  /** Mark a user-requested shell termination without waiting for its close event. */
  cancelShell(id: string): void {
    const item = this.items.get(id);
    if (!item || item.type !== 'bgshell' || item.status !== 'running') return;
    const now = Date.now();
    item.status = 'cancelled';
    item.endedAt = now;
    item.lastActivityAt = now;
    item.currentActivity = undefined;
    item.exitReason = 'terminated by operator';
    this.notify();
  }

  /** Record shell output activity (bounded) */
  addShellOutput(id: string, stream: 'stdout' | 'stderr', chunk: string): void {
    const item = this.items.get(id);
    if (item && item.type === 'bgshell') {
      this.addActivity(item, {
        timestamp: Date.now(),
        type: 'output',
        text: `[${stream}] ${redactString(chunk).slice(0, 500)}`, // bounded + redacted snapshot
      });
      this.notify();
    }
  }

  /**
   * Attach the detached watcher registry. Watchers are NOT mirrored into the in-memory item map:
   * they are the one work type whose authoritative state lives on disk, because a watcher can
   * outlive both this process and the turn that created it. Projecting them at read time means the
   * overlay reports what is genuinely running — including watchers armed by an earlier session —
   * instead of only what this process happened to see.
   */
  attachWatchers(registry: { list(): WatcherView[] }): void {
    this.watcherSource = registry;
  }

  /** Project durable watcher records into WorkItems. Read-only: never mutates the registry. */
  private projectWatchers(): WorkItem[] {
    if (!this.watcherSource) return [];
    let records: WatcherView[];
    try {
      records = this.watcherSource.list();
    } catch {
      // A watcher registry that cannot be read must not break the whole work list.
      return [];
    }
    return records.map((w) => {
      const running = w.status === 'running';
      // A record for a watcher nobody asked for in this session still shows up: that visibility is
      // the entire reason the registry is durable. Elapsed time is the useful "activity" signal,
      // since the loop itself is silent between ticks.
      return {
        id: w.name,
        type: 'watcher' as const,
        status: running ? ('running' as const) : w.status === 'failed' ? ('failed' as const) : ('completed' as const),
        description: `${w.command} · every ${w.intervalSec}s (detached)`,
        depth: 0,
        startedAt: w.startedAt,
        lastActivityAt: Date.now(),
        currentActivity: running ? 'waiting for next tick' : undefined,
        exitReason: running ? undefined : w.status === 'failed' ? 'failed to start' : 'process exited',
        endedAt: running ? undefined : w.startedAt,
        activities: [],
        files: [w.logPath],
      };
    });
  }

  /** Sync planning items from TodoList (called when todo updates) */
  /** Attach worker evidence to explicitly linked checklist items without completing the plan. */
  private projectJobEvidence(worker: WorkItem, only?: WorkItem): void {
    for (const item of only ? [only] : this.items.values()) {
      if (item.type !== 'plan' || !item.jobId || item.jobId !== worker.jobId) continue;
      item.finalOutput = worker.finalOutput;
      item.artifactIds = worker.artifactIds ? [...worker.artifactIds] : undefined;
      item.verification = worker.verification ?? 'unverified';
      item.currentActivity = `Job ${worker.status} · verification ${item.verification}`;
      item.profile = worker.profile; item.provider = worker.provider; item.model = worker.model;
      item.lastActivityAt = Math.max(item.lastActivityAt, worker.lastActivityAt);
    }
  }

  syncTodos(todos: TodoItem[]): void {
    // Mark all existing plan items as stale
    const staleIds = new Set<string>();
    for (const [id, item] of this.items) {
      if (item.type === 'plan') staleIds.add(id);
    }

    // Update or create items from current todos
    for (const todo of todos) {
      const id = `plan_${todo.id}`;
      staleIds.delete(id);

      const existing = this.items.get(id);
      if (existing) {
        if (existing.jobId !== todo.jobId) {
          existing.finalOutput = undefined; existing.artifactIds = undefined; existing.verification = undefined;
          existing.currentActivity = undefined; existing.profile = undefined; existing.provider = undefined; existing.model = undefined;
        }
        existing.jobId = todo.jobId;
        existing.description = redactString(todo.subject).slice(0, MAX_DETAIL_CHARS);
        existing.status =
          todo.status === 'completed' ? 'completed'
          : todo.status === 'in_progress' ? 'running'
          : 'queued';
        if (existing.status === 'completed' && !existing.endedAt) {
          existing.endedAt = Date.now();
        }
        if (existing.status !== 'completed') existing.endedAt = undefined;
        existing.lastActivityAt = Date.now();
      } else {
        this.items.set(id, {
          id,
          type: 'plan',
          status:
            todo.status === 'completed' ? 'completed'
            : todo.status === 'in_progress' ? 'running'
            : 'queued',
          description: redactString(todo.subject).slice(0, MAX_DETAIL_CHARS),
          jobId: todo.jobId,
          depth: 0,
          startedAt: Date.now(),
          lastActivityAt: Date.now(),
          activities: [],
        });
      }
      if (todo.jobId) {
        const worker = [...this.items.values()].reverse().filter((item) => item.type === 'subagent' && item.jobId === todo.jobId)
          .sort((a, b) => b.startedAt - a.startedAt || b.lastActivityAt - a.lastActivityAt)[0];
        if (worker) this.projectJobEvidence(worker, this.items.get(id));
      }
    }

    // Remove stale plan items (todos that were deleted)
    for (const id of staleIds) {
      this.items.delete(id);
    }
    this.notify();
  }

  /** Get a single work item by ID */
  get(id: string): WorkItem | undefined {
    return this.items.get(id) ?? this.projectWatchers().find((w) => w.id === id);
  }

  /** List all work items (optionally filtered) */
  list(filters?: WorkCenterFilters): WorkItem[] {
    // Watchers come from durable state, so they are appended at read time rather than tracked in
    // the in-memory map. They survive a restart while every other item type does not.
    let results = [...Array.from(this.items.values()), ...this.projectWatchers()];

    if (filters?.type) {
      const types = Array.isArray(filters.type) ? filters.type : [filters.type];
      results = results.filter((item) => types.includes(item.type));
    }

    if (filters?.status) {
      const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];
      results = results.filter((item) => statuses.includes(item.status));
    }

    if (filters?.owner !== undefined) {
      results = results.filter((item) => item.owner === filters.owner);
    }

    return results.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Clear all work items (typically on session /clear) */
  clear(): void {
    this.items.clear();
    this.notify();
  }

  /** Get count of items matching filters */
  count(filters?: WorkCenterFilters): number {
    return this.list(filters).length;
  }

  snapshot(): WorkCenterSnapshot {
    return {
      version: 1,
      capturedAt: Date.now(),
      items: this.list().map((item) => ({
        ...item,
        activities: item.activities.map((activity) => ({ ...activity })),
      })),
    };
  }

  /** Restore a persisted projection. Live execution becomes interrupted; processes are never revived. */
  restore(snapshot: WorkCenterSnapshot | null | undefined, markInterrupted = true): void {
    this.items.clear();
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.items)) {
      this.notify();
      return;
    }
    const now = Date.now();
    for (const raw of snapshot.items.slice(0, 1000)) {
      if (!raw || typeof raw.id !== 'string' || typeof raw.description !== 'string') continue;
      if (!['subagent', 'bgshell', 'plan', 'connector'].includes(raw.type)) continue;
      if (!['queued', 'running', 'waiting', 'paused', 'partial', 'interrupted', 'completed', 'failed', 'cancelled'].includes(raw.status)) continue;
      const finite = (value: unknown, fallback: number): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
      const boundedList = (value: unknown, max = 100): string[] | undefined => {
        if (!Array.isArray(value)) return undefined;
        const out = value.filter((entry): entry is string => typeof entry === 'string').slice(-max).map((entry) => redactString(entry).slice(0, 500));
        return out.length ? out : undefined;
      };
      const item: WorkItem = {
        id: redactString(raw.id).slice(0, 500),
        type: raw.type,
        status: raw.status,
        description: redactString(raw.description).slice(0, MAX_DETAIL_CHARS),
        owner: typeof raw.owner === 'string' ? redactString(raw.owner).slice(0, 500) : undefined,
        depth: Math.max(0, Math.min(100, finite(raw.depth, 0))),
        startedAt: finite(raw.startedAt, now),
        lastActivityAt: finite(raw.lastActivityAt, now),
        endedAt: raw.endedAt === undefined ? undefined : finite(raw.endedAt, now),
        currentActivity: typeof raw.currentActivity === 'string' ? redactString(raw.currentActivity).slice(0, MAX_DETAIL_CHARS) : undefined,
        inputTokens: raw.inputTokens === undefined ? undefined : Math.max(0, finite(raw.inputTokens, 0)),
        outputTokens: raw.outputTokens === undefined ? undefined : Math.max(0, finite(raw.outputTokens, 0)),
        costUSD: raw.costUSD === undefined ? undefined : Math.max(0, finite(raw.costUSD, 0)),
        toolCalls: raw.toolCalls === undefined ? undefined : Math.max(0, finite(raw.toolCalls, 0)),
        exitReason: typeof raw.exitReason === 'string' ? redactString(raw.exitReason).slice(0, MAX_DETAIL_CHARS) : undefined,
        finalOutput: typeof raw.finalOutput === 'string' ? redactString(raw.finalOutput).slice(0, MAX_FINAL_OUTPUT_CHARS) : undefined,
        background: raw.background === true,
        priority: ['low', 'normal', 'high'].includes(String(raw.priority)) ? raw.priority : undefined,
        retryable: false,
        retryOf: typeof raw.retryOf === 'string' ? redactString(raw.retryOf).slice(0, 500) : undefined,
        retryCount: raw.retryCount === undefined ? undefined : Math.max(0, Math.min(3, finite(raw.retryCount, 0))),
        tools: boundedList(raw.tools),
        files: boundedList(raw.files),
        artifactIds: boundedList(raw.artifactIds),
        verification: ['passed', 'failed', 'unverified'].includes(String(raw.verification)) ? raw.verification : undefined,
        profile: typeof raw.profile === 'string' ? redactString(raw.profile).slice(0, 200) : undefined,
        provider: typeof raw.provider === 'string' ? redactString(raw.provider).slice(0, 200) : undefined,
        model: typeof raw.model === 'string' ? redactString(raw.model).slice(0, 300) : undefined,
        jobId: typeof raw.jobId === 'string' ? redactString(raw.jobId).slice(0, 200) : undefined,
        activities: Array.isArray(raw.activities)
          ? raw.activities.slice(-this.activityLimit).flatMap((activity): WorkItemActivity[] => {
              if (!activity || typeof activity !== 'object' || !['tool', 'output', 'detail'].includes(String(activity.type))) return [];
              return [{
                timestamp: finite(activity.timestamp, now),
                type: activity.type,
                tool: typeof activity.tool === 'string' ? redactString(activity.tool).slice(0, 200) : undefined,
                text: typeof activity.text === 'string' ? redactString(activity.text).slice(0, MAX_DETAIL_CHARS) : undefined,
              }];
            })
          : [],
      };
      if (markInterrupted && item.type !== 'plan' && (item.status === 'queued' || item.status === 'running' || item.status === 'paused' || item.status === 'waiting')) {
        item.status = 'interrupted';
        item.endedAt = now;
        item.lastActivityAt = now;
        item.currentActivity = undefined;
        item.exitReason = 'session ended before this work item completed';
      }
      this.items.set(item.id, item);
    }
    this.notify();
  }
}

import type { z } from 'zod';
import type { ReadTracker } from './readTracker.js';
import type { DiffLine } from '../util/diff.js';
import type { ImageBlock, ToolCall } from '../provider/provider.js';
import type { Budget } from '../agent/budget.js';
import type { FormatterConfig, FormatterExec } from '../agent/formatter.js';

export type ToolRisk = 'read' | 'write' | 'exec' | 'network';

export interface ToolResult<T = unknown> {
  ok: boolean;
  summary: string; // concise, model-facing description of the outcome
  data?: T; // structured payload (tool-specific)
  /** When true, `summary` already carries the full model-facing (e.g. enveloped) payload;
   *  the loop will not re-append `JSON.stringify(data)` outside it. */
  summaryOnly?: boolean;
  // Images to inject into the model's context this turn (e.g. view_image). The loop
  // appends these as ImageBlocks in the tool-result user turn — NOT serialized into the
  // text content (so the base64 never bloats `summary`/`data`). Provider adapters render
  // them per backend (Anthropic image block / OpenAI-Gemini image_url data-URI).
  images?: ImageBlock[];
  error?: { code: string; message: string; recoverable: boolean };
  // `meta` is UI/runtime metadata only — NOT serialized back to the model (so a `diff` here
  // renders in the canvas without bloating the model's context).
  meta: {
    tool: string;
    durationMs: number;
    risk: ToolRisk;
    diff?: DiffLine[];
    findings?: { title: string; body: string; severity?: 'info' | 'warn' | 'error' }[];
  };
}

export type ShellOutputHandler = (chunk: string, stream: 'stdout' | 'stderr') => void;

export interface ToolContext {
  workspaceRoot: string; // absolute; relative paths resolve under this
  /** Extra absolute roots (from additionalDirectories / --add-dir) file tools + the sandbox may read/write. */
  additionalRoots?: string[];
  signal: AbortSignal; // for timeouts / Ctrl-C
  /**
   * Aborts when the user STEERS the running turn (a new message typed while the model is working),
   * as opposed to `signal`, which is a hard interrupt. Tools that hold the turn open for a long
   * time — notably the `agent` tool running a sync sub-agent — must listen to THIS and yield, so
   * the user can keep talking to the model while a reviewer or sub-agent is still running.
   * A steer never cancels work: for run_shell it promotes the child to the background registry.
   */
  steerSignal?: AbortSignal;
  log: (msg: string) => void;
  dryRun: boolean; // when true, write/exec tools no-op and report what they WOULD do
  /** P3-05: the loop's tool-result size budget. Untrusted payloads are clamped to it BEFORE
   *  enveloping so the envelope's END marker always survives into the context (a downstream
   *  truncation that severed it would hand a forged END marker its escape wedge). */
  maxToolResultChars?: number;
  /** Exact system prompt for this loop. Read-only tools use it to avoid re-attaching unchanged
   * project instruction blocks that are already present; it is never returned to the model. */
  systemPrompt?: string;
  readTracker?: ReadTracker; // read-before-edit guard (present in the real loop, optional in tests)
  /** When true, run_shell emits live stdout/stderr chunks via onShellOutput. */
  streamShell?: boolean;
  onShellOutput?: ShellOutputHandler;
  /** Called when run_shell spawns its child: the PID, and a warning if the command may detach/
   *  escalate (sudo/setsid/nohup/&) and survive an ESC interrupt — so the user can kill it manually. */
  onShellStart?: (info: { pid: number; warn: string | null }) => void;
  toolCallId?: string;
  /** When set, write tools save a pre-mutation checkpoint for `/rewind`. */
  checkpoint?: { sessionId: string; turn: number };
  /** Session id for session-scoped spill (11.6.0). Derived from the loop's session log; absent in
   *  tests/legacy callers — spill falls back to the historical workspace-global directory. */
  sessionId?: string;
  /** Auto-format-after-write settings (config `formatters` block). Absent = defaults (enabled). */
  formatters?: FormatterConfig;
  /** Injectable runner for the post-write formatter (tests/fakes); defaults to a real spawn. */
  formatterExec?: FormatterExec;
  /** Injectable binary lookup for the post-write formatter; defaults to PATH search. */
  formatterWhich?: (bin: string) => string | null;
  /**
   * Injectable accelerator-probe runner for the inference tools (tests/fakes); defaults to a real
   * bounded `spawnSync` of the vendor SMI binaries. Kept on ToolContext rather than in a tool input
   * schema on purpose: these are host facts, and letting model-supplied arguments override them
   * would let a model invent a GPU it does not have and then "pass" a capacity check against it.
   */
  inferProbeRunner?: unknown;
  /** Injectable CPU architecture for the inference tools; defaults to `process.arch`. Same rule. */
  inferArch?: string;
  /**
   * Injectable platform for the inference tools; defaults to `process.platform`. Same rule.
   *
   * This matters for more than tests. `inventoryAccelerators` documents that every environment-
   * derived input must be an explicit option, because reading one implicitly from the ambient
   * environment makes the OTHER injections untrustworthy — a Linux accelerator fixture probed on an
   * Apple host would silently take the unified-memory branch and report a plausible wrong answer.
   */
  inferPlatform?: NodeJS.Platform;
  /** F06-10: true when this tool runs inside a sub-agent loop. A nested `agent` call uses it
   *  to bypass the session admission gate — queuing behind its own parent's permit deadlocks. */
  nestedAgent?: boolean;
  /** Work Center lineage for nested delegation. Undefined for the lead loop. */
  currentWorkId?: string;
  /** Zero-based depth of currentWorkId in the delegation tree. */
  workDepth?: number;
  /** P3-09 (F04-08): the Budget of the loop that is running THIS tool call — the immediate parent
   *  of any sub-agent the call spawns. The `agent` tool reads its remaining ceilings into the
   *  sub-agent at admission and rolls the sub-agent's final spend back up into it, so the parent's
   *  maxCostUSD / maxTotalTokens bound the whole delegation tree. In a nested call this is the
   *  enclosing sub-agent's own budget, so accrual chains upward one level at a time. */
  parentBudget?: Budget;
  /** P3-09 (F04-08): the turn/run budget at the ROOT of this call's delegation tree — the parent
   *  budget itself for a top-level call. A BACKGROUND sub-agent rolls its spend up here rather
   *  than into its immediate parent: it can outlive that parent's loop (that is the point of
   *  background), and a late accrual into an already-finished budget would never be checked again —
   *  the root budget stays alive for the whole turn/run, so the spend still reaches a living
   *  ceiling check. Threaded down through the sub-loop deps and re-stamped by every loop. */
  rootBudget?: Budget;
  /** Host-owned execution bridge for programmatic/deferred tools. Calls still traverse the full
   * loop policy path; generated code never calls tool.run directly. */
  toolExecutor?: (call: ToolCall) => Promise<ToolResult>;
}

export interface Tool<I = unknown, O = unknown> {
  name: string;
  description: string; // shown to the model
  risk: ToolRisk;
  // Output type is `I`; input is widened to `unknown` so a schema may `z.preprocess`/`z.coerce`
  // a weak model's stringified arg (JSON-string array, numeric string) before validating. A plain
  // `z.object<I>` (input = output) still satisfies this.
  inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>;
  /** When true, omitted from the default tool schema until discovered via `tool_search`. */
  deferred?: boolean;
  /**
   * Extra search terms for `tool_search`, beyond the tool name.
   *
   * Deferred tools are discovered by name substring, so a tool whose name does not contain the
   * words a model would reach for is effectively unreachable: `bin_recon` was invisible to
   * "malware", "binary", "disassemble" and "macho". These aliases close that gap. Keep them
   * lowercase; matching is case-insensitive on both sides.
   */
  searchAliases?: string[];
  run(input: I, ctx: ToolContext): Promise<ToolResult<O>>;
}

/** Convenience builder for a successful result. */
export function ok<T>(
  tool: string,
  risk: ToolRisk,
  durationMs: number,
  summary: string,
  data?: T,
): ToolResult<T> {
  return { ok: true, summary, data, meta: { tool, durationMs, risk } };
}

/** Convenience builder for a failed result. */
export function fail(
  tool: string,
  risk: ToolRisk,
  durationMs: number,
  code: string,
  message: string,
  recoverable = true,
): ToolResult<never> {
  return {
    ok: false,
    summary: message,
    error: { code, message, recoverable },
    meta: { tool, durationMs, risk },
  };
}

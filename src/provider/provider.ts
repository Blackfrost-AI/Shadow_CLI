/**
 * Provider layer — one interface, multiple backends (anthropic, openai, mock).
 *
 * The internal message model is provider-NEUTRAL and block-based so tool calls
 * round-trip across every backend. Each provider adapter translates this model
 * to/from its own wire format; the agent loop never sees a provider-specific shape.
 */

import type { ProviderDiagnosticEvent } from './streamDiagnostics.js';
import type { TransportTelemetryRecorder } from '../safety/egress.js';

/** Narrow host-owned factory for one recorder per actual provider HTTP attempt. */
export interface ProviderTransportTelemetry {
  createRecorder(): TransportTelemetryRecorder;
}

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
  /** Opaque provider tool-call signature to echo back next turn (Gemini `thought_signature`). */
  signature?: string;
}

export interface ToolResultBlock {
  type: 'tool_result';
  toolCallId: string; // matches the originating ToolUseBlock.id
  ok: boolean;
  content: string; // model-facing serialization of a ToolResult (summary + key data)
}

/**
 * Extended-reasoning block (Claude 4.6+ adaptive thinking). The `signature` is an
 * opaque token the API issues; it MUST be echoed back verbatim on the next request
 * when the same assistant turn carried tool_use, or the API rejects the turn. The
 * `thinking` text is the (summarized) chain of thought — display-only, never a secret.
 */
export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature: string;
  /**
   * Model that produced this block. A signature is only valid for the model that
   * issued it, so on a `/model` switch the block is dropped rather than replayed
   * (the API rejects another model's signed thinking). Absent on pre-dev.6 history.
   */
  model?: string;
}

/**
 * Encrypted reasoning the API chose to redact (Anthropic `redacted_thinking`). The
 * `data` is an opaque, non-decryptable blob — it carries no readable text, but it MUST
 * be echoed back verbatim (like a signed thinking block) when the same assistant turn
 * carried tool_use, or the follow-up request 400s. Replayed only for the model that
 * produced it (the blob is bound to that model), so a `/model` switch drops it.
 */
export interface RedactedThinkingBlock {
  type: 'redacted_thinking';
  data: string;
  /** Model that produced this block; absent on history from before redacted support. */
  model?: string;
}

/**
 * Multimodal image input (user turns only — models don't emit images). `data` is the
 * raw image bytes base64-encoded (no `data:` URI prefix); `mediaType` is the MIME type
 * (e.g. `image/png`). Each provider adapter renders this to its own wire form: Anthropic
 * `image.source.base64`, OpenAI/Gemini `image_url` with a data URI. Sent only to vision-
 * capable models; others ignore it (the block is dropped from the request).
 */
export interface ImageBlock {
  type: 'image';
  mediaType: string;
  data: string;
}

export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | ImageBlock;

/** Reasoning depth control. Maps to Anthropic `output_config.effort` on capable models. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Opaque Responses continuation state. Never render encrypted_content as text. */
export interface ResponsesReasoningItem {
  type: 'reasoning';
  id: string;
  summary: Array<{ type: 'summary_text'; text: string }>;
  content?: Array<{ type: 'reasoning_text'; text: string }>;
  encrypted_content?: string | null;
  status?: 'in_progress' | 'completed' | 'incomplete';
}

export interface Message {
  role: Role;
  content: ContentBlock[]; // never a bare string internally
  /**
   * Structured reasoning emitted by an OpenAI-compatible endpoint and required again on the
   * next request by a small number of models (notably Qwen 3.8). This deliberately lives beside
   * `content`: Qwen's wire contract says historical reasoning must remain in the original
   * `reasoning_content`/`reasoning` field, not be concatenated into visible assistant text.
   *
   * The producing model is stamped so a live model switch never replays another model's private
   * wire state. Most providers ignore this property; the OpenAI-compatible adapter renders it only
   * when the active endpoint has the corresponding preserved-thinking capability.
   */
  providerReasoning?: {
    text: string;
    field: 'reasoning_content' | 'reasoning';
    model: string;
  };
  /** Completed Responses reasoning prefix, replayed only to its producing model. */
  responsesReasoning?: { model: string; items: ResponsesReasoningItem[] };
  /** A partial assistant turn retained for resume/export after interruption or stream failure. */
  interrupted?: boolean;
  /**
   * Harness-generated turn (corrective nudges, denial notes, recovery notices) — NOT
   * operator-authored. Excluded from compaction's instruction harvest so machine text can never
   * become an immortal objective bullet (F1, api-injection-study). Wire mappers build explicit
   * fields, so this marker never leaves the process; JSON snapshots carry it additively and
   * legacy snapshots simply lack it (unmarked = legacy semantics).
   */
  synthetic?: boolean;
  /** The loop guard intervened on this tool-result turn. Snapshot metadata only. */
  loopGuard?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  /** Opaque provider tool-call signature to echo back next turn (Gemini `thought_signature`). */
  signature?: string;
}

/** A tool's calling contract, exported from the registry to the provider. */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema (object)
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'pause_turn' | 'refusal';

export type CapSource =
  | 'configured'
  | 'profile'
  | 'family'
  | 'server-advertised'
  | 'shrink-ladder'
  | 'fallback'
  | 'unknown';
export type OutputCapField = 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';

export interface OutputCapStep {
  source: CapSource;
  before: number;
  after: number;
}

export interface OutputCapWireDiagnostic {
  configuredOutputCap: number;
  wireOutputCap?: number;
  wireField?: OutputCapField;
  capSource: CapSource;
  capProvenance?: CapSource[];
  capSteps?: OutputCapStep[];
  retryReason?: string;
}

export type ProviderEvent =
  | ProviderDiagnosticEvent
  | { type: 'output_cap_diagnostic'; data: OutputCapWireDiagnostic }
  | {
      /**
       * A user-visible one-shot notice about how this request was ACTUALLY shaped, e.g. an ultra
       * mode downgrade. Distinct from `diagnostic` (machine-readable internals, renderers ignore)
       * because this one must reach the transcript: a plan the user cannot see is a plan that may
       * as well not have been computed.
       */
      type: 'notice';
      title: string;
      body: string;
      severity: 'info' | 'warn' | 'error';
    }
  | { type: 'text'; delta: string }
  // A single wire frame can carry both reasoning and other output. A breaker
  // may stop on the first part before the parser can emit the rest.
  | { type: 'thinking'; delta: string; mixedOutput?: true }
  | { type: 'reasoning_block'; text: string; field: 'reasoning_content' | 'reasoning' } // complete OpenAI-compat reasoning (echo-back)
  | { type: 'response_reasoning_item'; item: ResponsesReasoningItem }
  | { type: 'thinking_block'; thinking: string; signature: string } // complete block (echo-back)
  | { type: 'redacted_thinking_block'; data: string } // encrypted reasoning to echo back verbatim
  | { type: 'tool_call_partial'; id: string; name: string; jsonDelta: string }
  | { type: 'tool_call'; call: ToolCall }
  | {
      type: 'usage';
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      /** Optional reasoning subset of outputTokens. Never add this to outputTokens. */
      reasoningTokens?: number;
      /** Plan allowance usage has no per-token API dollar charge in Shadow. */
      billing?: 'subscription';
    }
  | {
      type: 'error';
      recoverable: boolean;
      code: string;
      message: string;
      /** Only set by the local repetition detector. Remote error codes alone cannot opt into retry. */
      loopChannel?: 'thinking' | 'text' | 'tool_args';
    }
  | { type: 'done'; stopReason: StopReason };

export interface CompletionRequest {
  model: string;
  system: string;
  /**
   * Volatile per-turn text that MUST NOT enter the cached prompt prefix (e.g. the iteration-budget
   * counter). The Anthropic adapter appends it at the MESSAGE TAIL, AFTER the rolling cache breakpoint
   * (which sits on the last persisted history block) and left uncached. Because the cached prefix
   * terminates on persisted bytes that recur in the next request, the entire tools → system → history
   * prefix cache-hits every turn while this text changes; only the trailing counter is re-processed.
   * (Placing it in `system`, even as a second block, would precede the message breakpoint and bust the
   * rolling cache; placing the breakpoint ON the counter would write an entry ending in bytes that
   * never recur — unhittable.) Adapters without prompt caching fold it into the system text. It is
   * request-only and never written back to context, so it cannot accumulate in history or reach a
   * compaction summary. Omitted ⇒ no suffix. Never put stable instructions here — they would lose caching.
   */
  systemVolatileSuffix?: string;
  messages: Message[];
  tools: ToolSchema[];
  /** Registry projection revision, captured atomically with tools for prefix replay. */
  registryRevision?: number;
  maxOutputTokens: number; // per-call OUTPUT cap (distinct from the budget ceiling)
  /** Optional sampling overrides; OpenAI-compatible adapters send them only to self-hosted endpoints. */
  temperature?: number;
  topP?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  effort?: Effort; // reasoning depth; providers that lack adaptive thinking ignore it
  cacheTtl?: '5m' | '1h'; // Anthropic prompt-cache TTL for the stable prefix (default 5m)
  fastMode?: boolean; // Anthropic "fast mode" (premium low-latency); ignored elsewhere
  /**
   * Force or suppress tool use (Anthropic `tool_choice`). Omitted ⇒ provider default
   * (`auto` when tools are present). Like the reference client, this is only sent when a caller
   * supplies it — the agentic loop leaves it unset. `none` forbids tools this turn;
   * `tool` forces the named tool; `any` forces some tool.
   */
  toolChoice?: ToolChoice;
  /** Custom stop sequences (Anthropic `stop_sequences`). Omitted by default, as in the reference client. */
  stopSequences?: string[];
  signal?: AbortSignal; // user interrupt (ESC/Ctrl-C) — cancels the in-flight request
  /** Optional host-owned transport measurement; absent preserves existing provider behavior. */
  transportTelemetry?: ProviderTransportTelemetry;
}

export type ToolChoice =
  | { type: 'auto' | 'any' | 'none'; disableParallelToolUse?: boolean }
  | { type: 'tool'; name: string; disableParallelToolUse?: boolean };

/** Non-credential settings bound at activation. An absent label denotes a
 * direct target, including when an endpoint override detached the preset. */
export interface ModelSelection {
  wireModel: string;
  label?: string;
  fallback?: string;
  temperature?: number;
  topP?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  effortScale?: readonly Effort[];
  vision?: boolean;
}

export interface Provider {
  readonly selection?: ModelSelection;
  readonly name: string;
  /** Resolved endpoint base URL when configured (used by privacy-preserving fallback checks). */
  readonly baseUrl?: string;
  /** True when explicitly configured as a self-hosted endpoint (blocks silent failover to cloud). */
  readonly selfHosted?: boolean;
  /**
   * True when this adapter keeps a prompt-cache-stable prefix (system + persisted history) and
   * delivers `systemVolatileSuffix` at the message tail, AFTER the rolling cache breakpoint.
   * The loop uses it to route volatile per-turn state (facts index, effort, plan/mission/todo,
   * iteration budget) out of the cached system into the tail. Optional and declaration-driven:
   * adapters that don't implement it (mocks, OpenAI-compatible, …) are treated as NON-caching
   * and keep the legacy all-in-system placement. Never inferred from the provider name.
   */
  readonly promptCaching?: boolean;
  /** Account-backed inference must not silently retry error recovery or switch billing connections. */
  readonly allowAutomaticFallback?: boolean;
  send(req: CompletionRequest): AsyncIterable<ProviderEvent>;
  /** LOCAL, synchronous token estimate for budget + summarization (never a network call). */
  estimateTokens(messages: Message[], model?: string): number;
  /**
   * Optional accurate count (for Anthropic this hits the count_tokens endpoint).
   * Falls back to estimate if not implemented. May be async and may incur a small cost.
   */
  countTokens?(args: {
    model: string;
    system?: string;
    messages: Message[];
    tools?: any[];
    /** Interrupt the count — it runs inside maybeSummarize, which ESC must be able to stop. */
    signal?: AbortSignal;
    /** Optional host-owned measurement for the count_tokens HTTP attempt. */
    transportTelemetry?: ProviderTransportTelemetry;
  }): Promise<number>;
}

// ---- small helpers shared across adapters and the loop ----

export function textOf(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

export function toolUsesOf(blocks: ContentBlock[]): ToolUseBlock[] {
  return blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use');
}

/** A tool result can carry images, status notices or repair text alongside the result. */
export function isHumanTurn(message: Message): boolean {
  return message.role === 'user' && !message.synthetic && !message.content.some((b) => b.type === 'tool_result');
}

export type ReasoningRoundtrip = 'turn' | 'last' | 'none';

/** Select by message position so opaque continuation items remain attached to their own call. */
export function selectReasoningReplay<T>(
  messages: readonly Message[],
  mode: ReasoningRoundtrip,
  select: (message: Message) => T | undefined,
  stopAt?: (message: Message) => boolean,
): Map<number, T> {
  const selected = new Map<number, T>();
  if (mode === 'none') return selected;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (stopAt?.(message) || (mode === 'turn' && isHumanTurn(message))) break;
    if (message.role !== 'assistant' || message.interrupted) continue;
    const value = select(message);
    if (value === undefined) continue;
    selected.set(i, value);
    if (mode === 'last') break;
  }
  return selected;
}

/** Rough char/4 heuristic used by the mock and as a fallback estimator.
 *  Real usage numbers from the provider (inputTokens in usage events) are preferred
 *  by Context for summarization decisions. This is only for the very first estimate
 *  or when no usage has been observed yet.
 */
export function estimateTokensFromMessages(messages: Message[]): number {
  return estimateTokensWithReplay(messages, undefined);
}

/** When a wire adapter selects its own reasoning, count only those characters. In particular,
 * don't charge Chat Completions for Responses ciphertext or Anthropic thinking, and vice versa. */
export function estimateTokensWithReplay(messages: Message[], replayChars: number | undefined): number {
  let chars = replayChars ?? 0;
  for (const m of messages) {
    if (replayChars === undefined) {
      if (m.providerReasoning) chars += m.providerReasoning.text.length;
      if (m.responsesReasoning) chars += JSON.stringify(m.responsesReasoning.items).length;
    }
    for (const b of m.content) {
      if (b.type === 'text') chars += b.text.length;
      else if (b.type === 'thinking' && replayChars === undefined) chars += b.thinking.length;
      else if (b.type === 'tool_use') chars += b.name.length + JSON.stringify(b.input ?? {}).length;
      else if (b.type === 'tool_result') chars += (b.content ?? '').length;
      else if (b.type === 'image') chars += 4000; // ~1k tokens flat; real cost comes from usage events
    }
  }
  // Char/4 is a ballpark for English+code; add a small overhead floor so
  // tiny histories don't under-trigger compaction on models with smaller windows.
  const rough = Math.ceil(chars / 4);
  return Math.max(rough, Math.ceil(rough * 1.05));
}

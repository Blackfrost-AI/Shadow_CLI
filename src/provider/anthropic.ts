/**
 * Native Anthropic Messages API adapter (`/v1/messages`, streaming). Chosen over
 * the OpenAI-compat shim for Claude fidelity: the system prompt is a top-level
 * field, tool calls arrive as `tool_use` content blocks, tool RESULTS must ride
 * inside a user turn as `tool_result` blocks (consecutive ones coalesced), and
 * prompt caching is opted in via `cache_control` markers.
 *
 * The SSE→ProviderEvent transform is factored into the exported async generator
 * `parseAnthropicSSE` so it can be unit-tested with no network; the class only
 * wires fetch → line-splitter → parser through the shared retry/idle substrate.
 */
import {
  estimateTokensFromMessages,
  type CompletionRequest,
  type Message,
  type Provider,
  type ProviderEvent,
  type ProviderTransportTelemetry,
  type StopReason,
} from './provider.js';
import { outputCapFromBody, streamWithRetry, withOutputCapDiagnostic } from './stream.js';
import { openAIOutputCapDiagnostic, registerOpenAIOutputCapDiagnostic } from './openai.js';
import { sseEvents, parseSseData, nonEmptyParts } from './sse.js';
import { shadowFetch } from '../safety/egress.js';
import { isLocalBaseUrl } from '../safety/offline.js';
import { eventsFromAnthropicMessage, mapAnthropicStop } from './nonStream.js';
import { parseToolArgs } from './toolJson.js';
import type { ModelCapabilities } from '../config.js';
import { planUltra, planNotice, type UltraPlan } from '../agent/ultraMode.js';
import { createProviderAttemptTelemetryRecorder, finalizeProviderAttemptTelemetry } from './telemetry.js';

const DEFAULT_ANTHROPIC_BASE = 'https://api.anthropic.com';
// the reference client 2.1.187 sends this exact version header — it is the only GA Messages
// API version, NOT stale; do not bump to an invented date (verified against corpus).
const ANTHROPIC_VERSION = '2023-06-01';

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  /**
   * Prompt-cache capability, straight from the endpoint's declared capabilities (F10-01):
   * caching is the adapter's default behaviour, so only an explicit `promptCache: false`
   * declaration turns it off. The loop reads this to route volatile per-turn state into the
   * uncached message tail instead of busting the cached system prefix.
   */
  get promptCaching(): boolean {
    return this.capabilities?.promptCache !== false;
  }
  private readonly apiKey: string | undefined;
  private readonly authToken: string | undefined;
  private readonly url: string;
  readonly baseUrl: string | undefined;
  private readonly model: string;

  /**
   * `baseUrl` lets Shadow target an Anthropic-Messages-compatible endpoint
   * (e.g. an Ollama server or a proxy). Auth: a bearer `authToken` (à la
   * ANTHROPIC_AUTH_TOKEN) takes precedence; otherwise `x-api-key` is used.
   */
  private readonly idleTimeoutMs: number | undefined;
  private readonly firstByteTimeoutMs: number | undefined;
  private readonly streamRetries: number | undefined;
  /**
   * P1A-04 explicit marker: a remote Anthropic-compatible endpoint flagged selfHosted
   * (a proxy in front of an Anthropic Messages API). Detection covers local URLs; this
   * marker covers remote URLs — mirrors OpenAIProvider and lets the C4 no-re-POST
   * protection trigger for remote self-hosted Anthropic front-ends too.
   */
  readonly selfHosted: boolean;
  private readonly capabilities?: ModelCapabilities;

  constructor(opts: {
    apiKey?: string;
    authToken?: string;
    baseUrl?: string;
    model: string;
    selfHosted?: boolean;
    idleTimeoutMs?: number;
    firstByteTimeoutMs?: number;
    streamRetries?: number;
    /** Declared capabilities for this endpoint (ultra mode). Absent = prior behaviour. */
    capabilities?: ModelCapabilities;
  }) {
    this.apiKey = opts.apiKey;
    this.authToken = opts.authToken;
    this.baseUrl = opts.baseUrl;
    this.url = `${(opts.baseUrl ?? DEFAULT_ANTHROPIC_BASE).replace(/\/v1\/?$/, '').replace(/\/+$/, '')}/v1/messages`;
    this.model = opts.model;
    // P1A-04 — per-endpoint stream knobs (the public Anthropic API normally needs none).
    this.idleTimeoutMs = opts.idleTimeoutMs;
    this.firstByteTimeoutMs = opts.firstByteTimeoutMs;
    this.streamRetries = opts.streamRetries;
    // P1A-04: explicit selfHosted marker mirrors OpenAIProvider — covers remote proxies.
    this.selfHosted = opts.selfHosted === true || isLocalBaseUrl(opts.baseUrl);
    this.capabilities = opts.capabilities;
  }

  estimateTokens(messages: Message[]): number {
    return estimateTokensFromMessages(messages);
  }

  async countTokens(args: {
    model: string;
    system?: string;
    messages: Message[];
    tools?: any[];
    signal?: AbortSignal;
    transportTelemetry?: ProviderTransportTelemetry;
  }): Promise<number> {
    // Build a minimal count_tokens request body. F10-03: count_tokens hits the same API and
    // rejects the `[1m]` config alias too — the wire id is always the base model.
    const body: any = {
      model: stripContext1mAlias(args.model || this.model),
      // Route through the same message mapping the real request uses: role conversion +
      // alternation coalescing (a `role: 'tool'` turn in history 400'd the count request).
      messages: toAnthropicMessages(args.messages ?? [], args.model || this.model),
    };
    if (args.system) body.system = args.system;
    if (args.tools && args.tools.length) {
      // toSchemas() emits OpenAI-shaped {name, description, parameters}; the count_tokens wire
      // wants {name, description, input_schema}. Forwarding verbatim 400'd EVERY call and the
      // !res.ok fallback silently degraded the session to the local token estimator.
      body.tools = args.tools.map((t) => {
        const def = t as { name?: string; description?: string; parameters?: unknown; input_schema?: unknown };
        return { name: def.name, description: def.description, input_schema: def.input_schema ?? def.parameters };
      });
    }

    const countUrl = this.url.replace(/\/messages$/, '/messages/count_tokens');
    const headers: Record<string, string> = {
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
    };
    if (this.authToken) headers['authorization'] = `Bearer ${this.authToken}`;
    else if (this.apiKey) headers['x-api-key'] = this.apiKey;

    // Bounded + interruptible (D4). This runs INSIDE maybeSummarize with no timeout of its own,
    // so on a slow or wedged endpoint it could hang for undici's default (~5 min) with ESC doing
    // nothing. A count is an optimization — never let it outlast the thing it optimizes.
    const timeout = AbortSignal.timeout(10_000);
    const signal = args.signal ? AbortSignal.any([timeout, args.signal]) : timeout;
    const attemptTelemetry = createProviderAttemptTelemetryRecorder(args.transportTelemetry);
    try {
      let res: Response;
      try {
        res = await shadowFetch(
          countUrl,
          { method: 'POST', headers, body: JSON.stringify(body), signal },
          {
            purpose: 'provider-count', origin: 'user',
            ...(attemptTelemetry ? { transportTelemetry: attemptTelemetry } : {}),
          },
        );
      } catch {
        return estimateTokensFromMessages(args.messages ?? []); // timed out / aborted → estimate
      }
      if (!res.ok) {
        // The legacy path returned without consuming the error body. Opted-in telemetry must
        // initiate cancellation before awaiting the transport's terminal state.
        if (attemptTelemetry) void res.body?.cancel().catch(() => {});
        // Fall back to local heuristic on error (don't break compaction).
        return estimateTokensFromMessages(args.messages ?? []);
      }
      const json = (await res.json()) as { input_tokens?: number };
      return json.input_tokens ?? estimateTokensFromMessages(args.messages ?? []);
    } finally {
      if (attemptTelemetry) await finalizeProviderAttemptTelemetry(attemptTelemetry);
    }
  }

  /**
   * Emit the ultra plan to the transcript exactly once per provider instance.
   *
   * Why `finding` and not a status line: the status line is per-frame and transient, so a notice
   * there scrolls away with the stream — the same complaint that killed the Ctrl-T snapshot. A
   * standalone finding lands in the transcript and stays. Once per instance (not per request)
   * because the plan is a property of the endpoint, and repeating it every turn would bury it.
   *
   * Only the DEGRADED and UNVERIFIED cases announce themselves. A fully-delivered plan is the
   * normal case and says nothing; a notice on every session is noise.
   */
  private announced = false;
  private *noticeOnce(plan: UltraPlan): Generator<ProviderEvent> {
    if (this.announced) return;
    const notice = planNotice(plan);
    if (!notice) return;
    this.announced = true;
    yield { type: 'notice', ...notice };
  }

  async *send(req: CompletionRequest): AsyncIterable<ProviderEvent> {
    const model = req.model || this.model;
    const headers: Record<string, string> = {
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
    };
    // Ultra mode: resolve ONCE per send so the plan drives the wire AND the notice below, rather
    // than being recomputed per body and then dropped. A plan nobody can see is the defect this
    // feature exists to fix; computing it here is what lets `plan.summary` reach the transcript.
    const plan = planUltra(
      { effort: req.effort ?? 'high', fastMode: req.fastMode, extendedCache: req.cacheTtl === '1h' },
      this.capabilities,
    );
    // Premium channels are fail-closed in buildAnthropicBody (which owns both the body params and
    // the choice of cacheControl), so the header logic only has to mirror that decision. Keeping a
    // second, independent gate here is how the two drift apart.
    const allowFast = plan.unverified || !plan.unavailable.includes('fast-mode');
    const allowExtendedCache = plan.unverified || !plan.unavailable.includes('extended-cache');
    yield* this.noticeOnce(plan);
    const betas = anthropicBetaHeaders({
      model,
      cacheTtl: req.cacheTtl === '1h' && allowExtendedCache ? '1h' : undefined,
      fastMode: req.fastMode && allowFast,
    });
    if (betas.length) headers['anthropic-beta'] = betas.join(',');
    if (this.authToken) headers['authorization'] = `Bearer ${this.authToken}`;
    else headers['x-api-key'] = this.apiKey ?? '';

    const streamBody = buildAnthropicBody(req, model, true, { capabilities: this.capabilities });
    const nonStreamBody = buildAnthropicBody(req, model, false, { capabilities: this.capabilities });
    let capDiagnostic = openAIOutputCapDiagnostic(req, model, streamBody, {});
    const stream = streamWithRetry({
      url: this.url,
      headers,
      body: streamBody,
      parse: parseAnthropicSSE,
      parseWithEarlyExit: parseAnthropicSSE,
      signal: req.signal,
      transportTelemetry: req.transportTelemetry,
      nonStreamBody,
      parseNonStream: eventsFromAnthropicMessage,
      // The marker must travel with the attempt: streamWithRetry recomputes only from the URL,
      // so a hand-configured REMOTE self-hosted Anthropic front-end got the 120s public idle
      // budget and — worse — the post-idle non-stream fallback re-POSTed the whole prompt (the
      // C4 no-re-POST guard never saw the marker). OpenAIProvider passes it; parity here.
      selfHosted: this.selfHosted,
      idleTimeoutMs: this.idleTimeoutMs,
      firstByteTimeoutMs: this.firstByteTimeoutMs,
      streamRetries: this.streamRetries,
      onOutputCapChanged: (change) => {
        capDiagnostic = {
          ...capDiagnostic,
          wireField: change.field ?? capDiagnostic.wireField,
          wireOutputCap: change.value ?? capDiagnostic.wireOutputCap,
          capSource: change.source,
          capProvenance: [...(capDiagnostic.capProvenance ?? []), change.source],
          retryReason: change.reason,
        };
      },
    });
    yield* withOutputCapDiagnostic(stream, () => capDiagnostic);
  }
}

// ── request shaping ──────────────────────────────────────────────────────────

type AntBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean };

interface AntMessage {
  role: 'user' | 'assistant';
  content: AntBlock[];
}

/**
 * the reference client wraps a FAILED tool_result's content in `<tool_use_error>…</tool_use_error>`
 * tags (alongside `is_error: true`) — a stronger in-band error signal the model is trained
 * to recognize than the structured flag alone (verified in corpus: `<tool_use_error>Error:
 * No such tool available: …</tool_use_error>`). Applied only at Anthropic-serialization time,
 * so the neutral history and other providers keep clean, untagged content; re-applied
 * deterministically each turn from the stored `ok` flag, so it never double-wraps.
 */
export function wrapAnthropicToolResult(content: string, ok: boolean): string {
  return ok ? content : `<tool_use_error>${content}</tool_use_error>`;
}

/**
 * Map the provider-neutral Message[] into Anthropic's user/assistant turns. The
 * system prompt is hoisted to a top-level param (see buildAnthropicBody), so any
 * role:'system' message is dropped here. tool_result blocks always ride in a user
 * turn; consecutive same-role turns coalesce (the API requires alternation and
 * tool_result must be in a user turn). `model` is the current request's model:
 * signed thinking blocks are replayed only when they were produced by that same
 * model (a different model's signature is rejected after a /model switch).
 */
export function toAnthropicMessages(messages: Message[], model?: string): AntMessage[] {
  const out: AntMessage[] = [];
  const push = (role: 'user' | 'assistant', blocks: AntBlock[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };

  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      // Thinking blocks must LEAD the assistant turn and carry a signature, or the
      // API 400s the follow-up. Dropped when unsigned (e.g. non-Anthropic history)
      // or produced by a different model (its signature is invalid here).
      const thinking: AntBlock[] = [];
      const blocks: AntBlock[] = [];
      for (const b of m.content) {
        if (b.type === 'thinking') {
          if (b.signature && b.model === model) thinking.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
        } else if (b.type === 'redacted_thinking') {
          // Echo the encrypted blob back verbatim (only for the model that issued it),
          // else the API can 400 the follow-up turn that carried tool_use.
          if (b.data && b.model === model) thinking.push({ type: 'redacted_thinking', data: b.data });
        } else if (b.type === 'text') blocks.push({ type: 'text', text: b.text });
        else if (b.type === 'tool_use') blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
      }
      push('assistant', [...thinking, ...blocks]);
    } else {
      // role 'user' or 'tool' → a user turn. tool_result blocks coalesce.
      const blocks: AntBlock[] = [];
      for (const b of m.content) {
        if (b.type === 'text') blocks.push({ type: 'text', text: b.text });
        else if (b.type === 'image') {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: b.mediaType, data: b.data } });
        } else if (b.type === 'tool_result') {
          blocks.push({ type: 'tool_result', tool_use_id: b.toolCallId, content: wrapAnthropicToolResult(b.content, b.ok), is_error: !b.ok });
        }
      }
      push('user', blocks);
    }
  }
  return out;
}

/**
 * Adaptive thinking + `output_config.effort` is GA on Claude 4.6 and up (incl.
 * Fable 5). On these models `thinking: {type:"enabled", budget_tokens}` and
 * `{type:"disabled"}` both 400 — depth is controlled solely via effort. Older
 * models (≤4.5), local, and OpenAI-compat endpoints get no thinking config.
 */
/**
 * F10-03: `[1m]` is Shadow's config ALIAS for a model's 1M-context variant (e.g.
 * `claude-opus-4-8[1m]`). The API accepts only the BASE model id; the 1M window is granted by
 * the `context-1m-2025-08-07` beta header — see anthropicBetaHeaders, which fires on the alias.
 * The two must ship together: stripping the alias from the wire id WITHOUT the header would
 * silently downgrade the context window. Apply this to every model id that goes on the wire.
 */
export function stripContext1mAlias(model: string): string {
  return model.replace(/\[1m\]/gi, '');
}

/**
 * `anthropic-beta` flags to send for a given model. The 1M context window is beta-
 * gated behind `context-1m-2025-08-07` and only offered on `[1m]` model variants;
 * adaptive thinking + effort are GA on 4.6+ so they need no header.
 */
export function anthropicBetaHeaders(opts: { model: string; cacheTtl?: '5m' | '1h'; fastMode?: boolean }): string[] {
  const betas: string[] = [];
  if (/\[1m\]/i.test(opts.model)) betas.push('context-1m-2025-08-07');
  if (opts.cacheTtl === '1h') betas.push('extended-cache-ttl-2025-04-11');
  if (opts.fastMode) betas.push('fast-mode-2026-02-01');
  return betas;
}

export function supportsAdaptiveThinking(model: string): boolean {
  const m = model.toLowerCase();
  if (m.startsWith('claude-fable-')) return true;
  // claude-{opus,sonnet,haiku}-4-N where N ≥ 6 is a MINOR version (1–2 digits: 4.6, 4.8, …).
  // Require the minor to be followed by end-or-non-digit so an 8-digit DATE snapshot id
  // (e.g. claude-opus-4-20250514 = Opus 4.0 GA, which does NOT support adaptive thinking) is
  // NOT misread as "generation 20250514" and sent an adaptive body the API 400s.
  const gen = /^claude-(?:opus|sonnet|haiku)-4-(\d{1,2})(?:$|[^\d])/.exec(m);
  return gen ? Number(gen[1]) >= 6 : false;
}

/**
 * With adaptive thinking on, `max_tokens` caps thinking + answer combined, so the
 * default 8k can truncate mid-reasoning at higher effort. Floor it so thinking has
 * room; the caller still pays only for tokens actually produced.
 */
const MIN_THINKING_MAX_TOKENS = 32_000;

export function buildAnthropicBody(
  req: CompletionRequest,
  fallbackModel: string,
  stream = true,
  opts: {
    /** Declared capabilities for this endpoint. Drives ultra mode; absent = legacy behaviour. */
    capabilities?: ModelCapabilities;
  } = {},
): Record<string, unknown> {
  const model = req.model || fallbackModel;
  // F10-03: the wire id is the BASE model — the `[1m]` config alias never goes on the wire
  // (the context-1m beta header carries the 1M opt-in; anthropicBetaHeaders sees the alias).
  // Everything else below keeps the ALIASED id: adaptive-thinking detection is a prefix match,
  // and toAnthropicMessages compares thinking-block signature stamps, which the loop writes
  // with the configured (aliased) model string.
  const wireModel = stripContext1mAlias(model);
  // Fail-closed against the declaration (computed once, above): a declared endpoint that lacks
  // `fastMode` must not lose adaptive thinking to a fast-mode request we are not going to send.
  const declaredAny = !!opts.capabilities && Object.keys(opts.capabilities).length > 0;
  const fastEnabled = !!req.fastMode && (!declaredAny || opts.capabilities?.fastMode === true);
  // Fast mode is a low-latency path; it's mutually exclusive with extended thinking,
  // so fast mode disables adaptive thinking rather than risk a 400.
  //
  // `adaptiveThinking` is a DECLARED channel and a declaration is the authority; the model-id
  // regex is only the fallback. Before this, the field was declared and folded into
  // plan.enabled but never consulted here, so the wire came from id-guessing alone:
  //   - declared true  → adaptive even on an id the regex predates (forward compatible)
  //   - declared false → never adaptive, even if the id matches (fail closed on a wrong guess)
  //   - undeclared     → id fallback, preserving prior behaviour exactly
  const adaptive =
    (opts.capabilities?.adaptiveThinking ?? supportsAdaptiveThinking(model)) && !fastEnabled;
  // Extended cache (1h TTL) is a premium channel: it is billed differently, so it is fail-closed
  // against the declaration the same way fast mode is. Gating only the beta header in send() was
  // not enough -- the body carries the ttl independently, so withholding the header while still
  // asking for a 1h TTL requests a path the endpoint never claimed. Undeclared keeps prior
  // behaviour.
  const cacheDeclared = !declaredAny || opts.capabilities?.extendedCache === true;
  // `promptCache` gates whether breakpoints are emitted AT ALL. It was declared and folded into
  // plan.enabled, then ignored here, so an endpoint that explicitly declared `promptCache: false`
  // still received cache_control markers. Undeclared (and declared-true) keep prior behaviour;
  // only an explicit `false` suppresses the markers, so nothing working can regress.
  const cachingEnabled = opts.capabilities?.promptCache !== false;
  const cacheControl =
    req.cacheTtl === '1h' && cacheDeclared
      ? { type: 'ephemeral' as const, ttl: '1h' as const }
      : { type: 'ephemeral' as const };
  // Rolling prompt-cache breakpoint on the conversation: tag the last block of the
  // last message so the whole prefix is cached and the NEXT turn reads it back.
  // Anthropic allows up to 4 cache_control breakpoints — we use system + last tool
  // + this one. Previously only system+tools were cached, so the (growing) history
  // was re-billed in full every turn; this is the big multi-turn latency/cost win.
  const messages = toAnthropicMessages(req.messages, model);
  // Rolling cache breakpoint goes on the last PERSISTED history block FIRST. The cached prefix must
  // terminate on bytes that RECUR in the next turn's request, or the entry is unhittable: Anthropic
  // matches a cached prefix against the start of the new request, and a prefix ending in a
  // request-only block that never recurs (e.g. a per-turn counter) can never be read back.
  const lastPersisted = messages[messages.length - 1];
  if (cachingEnabled && lastPersisted && lastPersisted.content.length > 0) {
    (lastPersisted.content[lastPersisted.content.length - 1] as Record<string, unknown>).cache_control = cacheControl;
  }
  // Volatile per-turn text (e.g. the iteration-budget counter) rides at the MESSAGE TAIL, appended
  // AFTER the breakpoint and left UNCACHED. The cache prefix is tools → system → messages; the counter
  // must not enter it (in `system`, even as a 2nd block, it would precede the message breakpoint and
  // bust the rolling cache every turn). After the breakpoint it is delivered to the model but never
  // cached, so the ENTIRE persisted prefix (tools + system + full history) cache-hits each turn and
  // only this small trailing block is re-processed. Request-only — never written to context.messages —
  // so it cannot accumulate in history or reach a compaction summary.
  const volatileTail = req.systemVolatileSuffix?.trim() ? req.systemVolatileSuffix : undefined;
  if (volatileTail) {
    if (lastPersisted && lastPersisted.role === 'user') {
      lastPersisted.content.push({ type: 'text', text: volatileTail });
    } else {
      // No persisted user turn to host it (empty history, or an assistant prefill): add a fresh user
      // turn at the tail. The breakpoint above stays on persisted history, so the cache is unaffected.
      messages.push({ role: 'user', content: [{ type: 'text', text: volatileTail }] });
    }
  }
  const capSteps = [] as Array<{ source: 'family'; before: number; after: number }>;
  const body: Record<string, unknown> = {
    model: wireModel,
    max_tokens: adaptive ? Math.max(req.maxOutputTokens, MIN_THINKING_MAX_TOKENS) : req.maxOutputTokens,
    // NOTE: no `temperature`/`top_p`/`top_k` — all return HTTP 400 on adaptive models.
    messages,
    stream,
  };

  // Extended reasoning: adaptive thinking lets Claude decide when/how deep to think;
  // `output_config.effort` is the primary intelligence/latency/cost dial (GA on 4.6+,
  // no beta header). `display:"summarized"` opts into a readable reasoning summary —
  // the default ("omitted") returns an empty thinking string. Interleaved thinking is
  // automatic under adaptive mode.
  if (adaptive) {
    body.thinking = { type: 'adaptive', display: 'summarized' };
    // Ultra mode: send the strongest depth this endpoint DECLARES it accepts, never a value its
    // author never claimed this model takes. Three cases, and the third is the one that was wrong.
    //   - No declaration  → today's behaviour, unchanged. Nothing working may regress.
    //   - Declared scale  → clamped to that scale, so a tier the catalog omits is never sent.
    //   - Declared, no scale → the endpoint is asserting it takes no effort param; omit it rather
    //     than guess a value. (Before this, every adaptive model got whatever /effort was set to.)
    const plan = planUltra({ effort: req.effort ?? 'high' }, opts.capabilities);
    const declaresScale = (opts.capabilities?.effortScale?.length ?? 0) > 0;
    if (plan.unverified || declaresScale) {
      body.output_config = { effort: plan.effort };
    }
  }
  // Fast mode (premium low-latency): a top-level speed param + the beta header (see send()).
  // Same fail-closed decision as `adaptive` above — one resolution, two consumers.
  if (fastEnabled) body.speed = 'fast';

  // System as a cacheable text block (prompt caching is GA; no beta header). The volatile per-turn
  // suffix is NOT placed here — it rides at the message tail (see above) so it never enters the
  // cached prefix. Keeping system a single stable block preserves the tools+system cache hit.
  if (req.system && req.system.trim()) {
    body.system = [
      cachingEnabled
        ? { type: 'text', text: req.system, cache_control: cacheControl }
        : { type: 'text', text: req.system },
    ];
  }

  if (req.tools.length > 0) {
    body.tools = req.tools.map((t, i) => {
      const tool: Record<string, unknown> = {
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      };
      // cache_control on the LAST tool only — caches the whole tool block prefix.
      if (cachingEnabled && i === req.tools.length - 1) tool.cache_control = cacheControl;
      return tool;
    });
  }

  const capAfter = outputCapFromBody(body).value;
  if (capAfter !== undefined && capAfter !== req.maxOutputTokens) {
    capSteps.push({ source: 'family', before: req.maxOutputTokens, after: capAfter });
  }
  registerOpenAIOutputCapDiagnostic(body, {
    configuredOutputCap: req.maxOutputTokens,
    wireOutputCap: capAfter,
    wireField: 'max_tokens',
    capSource: capSteps.at(-1)?.source ?? 'configured',
    capProvenance: ['configured', ...capSteps.map((step) => step.source)],
    capSteps,
  });

  // tool_choice / stop_sequences: caller-supplied, omitted by default (matches Claude
  // Code, which sends each only when provided — the API defaults to `auto` for tools).
  if (req.toolChoice) {
    const tc: Record<string, unknown> = { type: req.toolChoice.type };
    if (req.toolChoice.type === 'tool') tc.name = req.toolChoice.name;
    if (req.toolChoice.disableParallelToolUse) tc.disable_parallel_tool_use = true;
    body.tool_choice = tc;
  }
  if (req.stopSequences && req.stopSequences.length) body.stop_sequences = req.stopSequences;

  return body;
}

// ── SSE → ProviderEvent (exported for unit tests; no network) ────────────────

interface AntUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AntSSE {
  type?: string;
  index?: number;
  message?: { usage?: AntUsage };
  content_block?: { type?: string; id?: string; name?: string; data?: string };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    thinking?: string;
    signature?: string;
    stop_reason?: string;
  };
  usage?: AntUsage;
  error?: { type?: string; message?: string };
}

interface AntBlockState {
  type: string;
  id: string;
  name: string;
  json: string;
  thinking: string;
  signature: string;
  data: string; // redacted_thinking payload (arrives whole at content_block_start, no deltas)
  done?: boolean;
}

export async function* parseAnthropicSSE(
  lines: AsyncIterable<string>,
  onEarlyExit?: () => void,
): AsyncIterable<ProviderEvent> {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let stopReason: StopReason = 'end_turn';
  const blocks = new Map<number, AntBlockState>();
  let sawTerminal = false;
  let failed = false;
  let earlyExitSignaled = false;
  const signalEarlyExit = () => {
    if (earlyExitSignaled) return;
    earlyExitSignaled = true;
    onEarlyExit?.();
  };

  stream:
  for await (const ev of sseEvents(lines)) {
    if (ev.kind === 'other') continue; // keepalives / comments / blank separators
    // P2-03 (F01-08): spec-compliant SSE reassembly — one event's data field may span several
    // `data:` lines; they parse as a unit, with a per-line defensive fallback (see parseSseData).
    const parts = nonEmptyParts(ev.parts);
    if (parts.length === 0) continue;

    for (const parsed of parseSseData(parts.join('\n'), parts)) {
      const evt = parsed as AntSSE;

      switch (evt.type) {
        case 'message_start': {
          const u = evt.message?.usage;
          if (u) {
            if (typeof u.input_tokens === 'number') inputTokens = u.input_tokens;
            if (typeof u.cache_read_input_tokens === 'number') cacheReadTokens = u.cache_read_input_tokens;
            if (typeof u.cache_creation_input_tokens === 'number') cacheWriteTokens = u.cache_creation_input_tokens;
          }
          break;
        }
        case 'content_block_start': {
          if (typeof evt.index === 'number') {
            const block: AntBlockState = {
              type: evt.content_block?.type ?? '',
              id: evt.content_block?.id ?? '',
              name: evt.content_block?.name ?? '',
              json: '',
              thinking: '',
              signature: '',
              // redacted_thinking carries its whole (encrypted) payload here — no deltas follow.
              data: typeof evt.content_block?.data === 'string' ? evt.content_block.data : '',
            };
            blocks.set(evt.index, block);
            // A zero-argument tool may never send a JSON delta. Report intent now, while
            // keeping the actual call gated on the enclosing message's terminal signal.
            if (block.type === 'tool_use') {
              yield { type: 'tool_call_partial', id: block.id || `block_${evt.index}`, name: block.name, jsonDelta: '' };
            }
          }
          break;
        }
        case 'content_block_delta': {
          const d = evt.delta;
          if (!d || typeof evt.index !== 'number') break;
          // some Anthropic-compat streams omit content_block_start — lazy-create.
          let b = blocks.get(evt.index);
          const firstDeltaWithoutStart = !b;
          if (!b) {
            const inferredType =
              d.type === 'input_json_delta'
                ? 'tool_use'
                : d.type === 'thinking_delta' || d.type === 'signature_delta'
                  ? 'thinking'
                  : 'text';
            b = { type: inferredType, id: '', name: '', json: '', thinking: '', signature: '', data: '' };
            blocks.set(evt.index, b);
          }
          if (b.done) break;
          if (d.type === 'text_delta' && typeof d.text === 'string') {
            yield { type: 'text', delta: d.text };
          } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
            b.json += d.partial_json;
            if (d.partial_json || firstDeltaWithoutStart) {
              yield { type: 'tool_call_partial', id: b.id || `block_${evt.index}`, name: b.name, jsonDelta: d.partial_json };
            }
          } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
            b.thinking += d.thinking;
            yield { type: 'thinking', delta: d.thinking, ...(d.text ? { mixedOutput: true as const } : {}) };
          } else if (d.type === 'signature_delta' && typeof d.signature === 'string') {
            // The signature arrives (possibly in parts) on the thinking block; it must
            // be captured and echoed back verbatim on the next request.
            b.signature += d.signature;
          }
          break;
        }
        case 'content_block_stop': {
          if (typeof evt.index !== 'number') break;
          const b = blocks.get(evt.index);
          if (!b || b.done) break;
          b.done = true;
          if (b.type === 'thinking') {
            // Emit the completed, signed thinking block for the loop to stash in
            // history so it can be echoed back on the next turn.
            yield { type: 'thinking_block', thinking: b.thinking, signature: b.signature };
          } else if (b.type === 'redacted_thinking') {
            // Encrypted reasoning — preserve the blob for verbatim echo-back next turn.
            yield { type: 'redacted_thinking_block', data: b.data };
          }
          break;
        }
        case 'message_delta': {
          if (evt.delta?.stop_reason) {
            sawTerminal = true;
            stopReason = mapAnthropicStop(evt.delta.stop_reason);
          }
          if (typeof evt.usage?.output_tokens === 'number') outputTokens = evt.usage.output_tokens;
          break;
        }
        case 'message_stop': {
          signalEarlyExit();
          sawTerminal = true;
          break stream;
        }
        case 'error': {
          signalEarlyExit();
          const code = evt.error?.type ?? 'api_error';
          // overloaded / transient api errors are retryable; the rest are terminal.
          const recoverable = code === 'overloaded_error' || code === 'api_error';
          yield { type: 'error', recoverable, code, message: evt.error?.message ?? 'stream error' };
          failed = true;
          break stream;
        }
        default:
          break;
      }
    }
  }

  // A block can end before the enclosing message fails. Publish each proposed tool once, only
  // after a terminal message signal. Compatible servers sometimes omit content_block_stop.
  if (!failed && !sawTerminal) {
    yield {
      type: 'error',
      recoverable: true,
      code: 'stream_incomplete',
      message: 'Anthropic stream ended before stop_reason or message_stop. Partial output was retained. No tools were run.',
    };
  } else if (sawTerminal && !failed) {
    for (const b of blocks.values()) {
      if (b.type !== 'tool_use') continue;
      if (stopReason === 'end_turn') stopReason = 'tool_use';
      if (!b.name) {
        yield {
          type: 'error',
          recoverable: true,
          code: 'nameless_tool_call',
          message: 'tool call streamed without a name (endpoint omitted content_block_start) — resend the call',
        };
        continue;
      }
      const parsed = parseToolArgs(b.json);
      if (parsed.ok) yield { type: 'tool_call', call: { id: b.id, name: b.name, input: parsed.value } };
      else yield { type: 'error', recoverable: true, code: 'bad_tool_json', message: `tool "${b.name}" ${parsed.error}` };
    }
  }
  yield { type: 'usage', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  yield { type: 'done', stopReason };
}

export { mapAnthropicStop };

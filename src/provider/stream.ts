/**
 * Shared HTTP-streaming substrate for the real provider adapters. Ported from
 * the reference agent's proven SSE plumbing (newline line-framing + idle watchdog) and
 * rewrapped to the Shadow ProviderEvent contract:
 *
 *   fetch → streamLines (byte stream → text lines) → parse* (lines → events)
 *
 * `streamWithRetry` owns the network lifecycle: exponential-backoff retries on
 * transient failures (429/5xx/network), terminal handling of 4xx auth/validation
 * errors, and an idle-timeout watchdog that aborts a stalled stream. The SSE→event
 * transform itself lives in each adapter's exported `parse*` generator so it can be
 * unit-tested with no network.
 */
import type { CapSource, OutputCapField, OutputCapWireDiagnostic, ProviderEvent, ProviderTransportTelemetry } from './provider.js';
import { isLocalBaseUrl } from '../safety/offline.js';
import { shadowFetch, STREAM_AGENT_TIMEOUT_MS, unknownTransportTelemetry } from '../safety/egress.js';
import { createProviderAttemptTelemetryRecorder, finalizeProviderAttemptTelemetry } from './telemetry.js';
import { redactString } from '../util/redact.js';
import { sanitizeTerminalEscapes } from '../util/scrub.js';
import { StreamLoopBreaker } from './streamLoopBreaker.js';

const MAX_ATTEMPTS = 5; // ~24s of ride-out across the ladder — see backoff()
/** Max times we shrink an over-budget output cap and retry a 400 that says the request is too long. */
// Enough halvings to walk even a 262k floor all the way down to 1024 (262k → 131k → 65k → 32k → 16k → 8k → 4k → 2k → 1k).
const MAX_TOKEN_SHRINKS = 8;
/** Max total 400-recovery steps (shrinks + param strips + image/tool_choice fallbacks) per request. */
const MAX_400_RECOVERIES = 16;
/** Bounded wait & body size when reading an HTTP error response body so stalled/huge 5xx pages never hang or OOM. */
const ERROR_BODY_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
/** Abort a request that produces no bytes for this long (initial wait or mid-stream stall). */
const IDLE_MS = 120_000;
/** T2: self-hosted endpoints (local/LAN or the explicit marker) that set no knob of their own
 *  get a looser default — long prefill on big contexts keeps SSE silent far past 120s, and a
 *  blank config.json used to strand exactly the tight public-API budget on them. */
export const SELF_HOSTED_DEFAULT_IDLE_MS = 300_000;

/**
 * T2 — pure resolver for the steady-state idle budget of one attempt. Exported so the
 * precedence (explicit knob → self-hosted-aware default) is unit-testable without waiting out
 * a real watchdog. `SHADOW_IDLE_MS` env override is resolved one layer up (the provider
 * adapter stamps it onto `idleTimeoutMs` before the attempt is built), so env still wins.
 */
export function resolveIdleBudget(idleTimeoutMs: number | undefined, url: string, selfHosted?: boolean): number {
  const selfHostedEff = selfHosted === true || isLocalBaseUrl(url);
  const budget = idleTimeoutMs ?? (selfHostedEff ? SELF_HOSTED_DEFAULT_IDLE_MS : IDLE_MS);
  // Stay strictly INSIDE the transport's own deadline. The streaming agent raises undici's 300 s
  // default so a budget above it can take effect at all (see STREAM_AGENT_TIMEOUT_MS); this clamp
  // guarantees the watchdog — the one that reports the actionable message — is always the one that
  // fires, however absurd the configured value.
  return Math.min(budget, STREAM_AGENT_TIMEOUT_MS - 60_000);
}
/** The non-stream rescue gets its own bound — it used to inherit no timeout at all. */
const NON_STREAM_TIMEOUT_MS = 180_000;

/**
 * Aborts its controller after `ms` with no `kick()`. Used both as the fetch
 * signal (so an unresponsive server is cut off) and re-armed on every received
 * chunk (so a mid-stream stall is caught). `fired` lets callers distinguish an
 * idle abort from a genuine network error.
 */
class IdleWatchdog {
  readonly controller = new AbortController();
  fired = false;
  /** The frame this watchdog was armed with at trip time (for honest idle-error messages). */
  lastTripFrame: number;
  private timer: ReturnType<typeof setTimeout>;

  /**
   * `nextKickFrame` (optional): the frame every SUBSEQUENT `kick()` re-arms with after the first.
   * Used for `firstByteTimeoutMs` — a short (or long) budget for the very first chunk that hands
   * off to the steady-state frame on the first byte. When omitted, `kick()` re-arms with the same
   * `ms` frame as before (identical behavior for all pre-existing call sites and tests).
   */
  constructor(
    private readonly ms: number,
    nextKickFrame?: number,
  ) {
    this.lastTripFrame = ms;
    if (nextKickFrame !== undefined && nextKickFrame !== ms) {
      // Hop ONCE on the first kick; subsequent kicks stick to the steady-state frame.
      this.kick = () => {
        if (this.fired) return;
        this.lastTripFrame = nextKickFrame;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.trip(), nextKickFrame);
      };
    }
    this.timer = setTimeout(() => this.trip(), ms);
  }

  private trip(): void {
    this.fired = true;
    // `lastTripFrame` is already the frame this timer was ARMED with (the constructor for the first
    // window, `nextKickFrame` after a hop, `this.ms` for every later kick). Re-stamping it with
    // `this.ms` here reported the FIRST-BYTE budget for a steady-state trip, so the error told the
    // user to raise a number that had nothing to do with the wait they just experienced — and the
    // two call sites disagreed with each other, since one passes the frame it knows.
    this.controller.abort();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  kick(): void {
    if (this.fired) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.trip(), this.ms);
  }

  clear(): void {
    clearTimeout(this.timer);
  }
}

/** Read with explicit cancellation: some transports close the socket without settling read(). */
async function* responseChunks(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onEof?: () => void,
): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  let atEof = false;
  let rejectRead: ((reason: unknown) => void) | undefined;
  const onAbort = () => {
    rejectRead?.(signal?.reason);
    // Transport cleanup can itself stall. Release the consumer independently of its completion.
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        rejectRead = reject;
        void reader.read().then(resolve, reject);
      });
      rejectRead = undefined;
      signal?.throwIfAborted();
      if (done) {
        atEof = true;
        onEof?.();
        return;
      }
      yield value;
    }
  } finally {
    rejectRead = undefined;
    signal?.removeEventListener('abort', onAbort);
    // The parser may stop at a terminal event before the gateway closes its HTTP stream.
    if (!atEof && !signal?.aborted) void reader.cancel().catch(() => {});
    // Abort can fire while a read() promise is still settling inside undici/WHATWG streams;
    // releaseLock() throws TypeError in that race, which would mask the real abort/error.
    try {
      reader.releaseLock();
    } catch {
      /* reader already cancelled/locked during abort teardown */
    }
  }
}

async function responseText(res: Response, signal?: AbortSignal, maxBytes?: number): Promise<string> {
  signal?.throwIfAborted();
  if (!res.body) return '';
  const decoder = new TextDecoder();
  let text = '';
  let seen = 0;
  for await (const chunk of responseChunks(res.body, signal)) {
    if (maxBytes != null && seen + chunk.byteLength > maxBytes) {
      const remaining = Math.max(0, maxBytes - seen);
      if (remaining > 0) text += decoder.decode(chunk.subarray(0, remaining), { stream: true });
      break;
    }
    seen += chunk.byteLength;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Split a fetch response body (a web ReadableStream of bytes) into text lines.
 * Yields each line WITHOUT its trailing newline; callers trim and filter for
 * `data:`. Invokes `onChunk` on every received chunk to re-arm the idle watchdog,
 * and flushes any trailing partial line (robustness for servers that omit the
 * final newline). A cleanly terminated SSE stream ends with a blank line, so the
 * flush is a harmless no-op in the normal case.
 */
export async function* streamLines(
  body: ReadableStream<Uint8Array>,
  onChunk?: () => void,
  signal?: AbortSignal,
  onEof?: () => void,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of responseChunks(body, signal, onEof)) {
    onChunk?.();
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      signal?.throwIfAborted();
      yield buf.slice(0, nl);
      buf = buf.slice(nl + 1);
    }
  }
  buf += decoder.decode();
  if (buf.length > 0) {
    for (const line of buf.split('\n')) {
      signal?.throwIfAborted();
      yield line;
    }
  }
}

export interface StreamAttempt {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  parse: (lines: AsyncIterable<string>) => AsyncIterable<ProviderEvent>;
  /** Optional adapter hook; legacy one-argument parse callbacks remain unchanged. */
  parseWithEarlyExit?: (lines: AsyncIterable<string>, onEarlyExit: () => void) => AsyncIterable<ProviderEvent>;
  signal?: AbortSignal; // user interrupt — aborting it cancels the in-flight fetch at once
  /** Optional host-owned factory; each retry/fallback fetch receives a fresh recorder. */
  transportTelemetry?: ProviderTransportTelemetry;
  /** Alternate request body with `stream: false` — used when SSE fails. */
  nonStreamBody?: unknown;
  /** Parse a complete non-stream JSON response into ProviderEvents. */
  parseNonStream?: (obj: unknown) => Generator<ProviderEvent>;
  /**
   * Per-endpoint stream idle budget (ms since the last received event) before the watchdog
   * re-trips. Resolved per-request by the provider from `idleTimeoutMs` (config) / `SHADOW_IDLE_MS`
   * (env) / `IDLE_MS` (default). vLLM/SGLang send NO SSE keepalives during prefill, so a big-context
   * frontier serve (Qwen 3.8 Max ≥ 128k ctx) needs a generous floor — the preamble is silent
   * until the first token. UNSET stays 120s.
   */
  idleTimeoutMs?: number;
  /**
   * Idle budget (ms) applied ONLY until the FIRST event of a brand-new stream (after headers).
   * Once any token arrives the budget falls back to {@link idleTimeoutMs}; used to catch a
   * quietly-wedged header-flush server faster on the very first token without lengthening the
   * steady-state bytes-to-bytes budget.
   */
  firstByteTimeoutMs?: number;
  /**
   * Retry ceiling for pre-200 transient failures (429/5xx/network). Overrides `MAX_ATTEMPTS`
   * (default ~24s ride-out across the ladder). Per-endpoint — a busy frontier serve deserves
   * more, a public endpoint less. UNSET = current ladder.
   */
  streamRetries?: number;
  /**
   * Set when the endpoint receiving this request is self-hosted (local/LAN or the explicit
   * marker). Lets the mid-stream rescue avoid re-firing a duplicate prompt at a busy serve that
   * already accepted the request — the rescue only fires AFTER headers, where the serve is known
   * busy (see the `emitted === 0` guard in `streamWithRetry`).
   */
  selfHosted?: boolean;
  /**
   * Called once when a 400 forces the `tool_choice: "auto"` → `"none"` fallback (a self-hosted
   * vLLM/SGLang started WITHOUT `--enable-auto-tool-choice`/`--tool-call-parser` rejects auto tool
   * choice). The provider uses this to remember the endpoint's limitation for the rest of the
   * session so later turns build with `"none"` directly instead of eating a 400 every turn.
   */
  onToolChoiceUnsupported?: () => void;
  /**
   * Called once per param when the generic param-strip ladder (P2-03 / F01-05) strips an optional
   * request param a 400 named (stream_options / tool_choice / temperature). The provider uses it
   * to remember the rejection for the rest of the session so later turns build WITHOUT the param
   * instead of eating a 400 + retry every turn — the same remember-for-the-session shape as
   * {@link onToolChoiceUnsupported}.
   */
  onParamStripped?: (param: StrippableParam) => void;
  /**
   * Called when a 400 reveals this serve's actual output-token ceiling — the number in its own
   * words (`supports at most 65536 completion tokens`). The provider remembers it for the session so
   * later turns build UNDER the cap instead of re-requesting 128000 and eating a 400 + retry every
   * single turn. Same remember-for-the-session shape as {@link onToolChoiceUnsupported}.
   */
  onOutputCapDiscovered?: (cap: number) => void;
  /** Request-body cap mutation observed during a retry, for cap-provenance diagnostics. */
  onOutputCapChanged?: (change: { source: CapSource; reason: string; field?: OutputCapField; value?: number }) => void;
}

/** A 400 that specifically rejects `tool_choice: "auto"` (missing vLLM/SGLang tool-parser flags). */
export function looksLikeToolChoiceUnsupported(message: string): boolean {
  const m = message.toLowerCase();
  return (
    /tool[_ -]?choice/.test(m) &&
    /(auto|require|not (supported|enabled|allowed)|enable-auto-tool-choice|tool[- ]?call[- ]?parser|unsupported)/.test(m)
  );
}

/**
 * Downgrade a request body's `tool_choice` to `"none"` so a serve without a tool-call parser stops
 * 400-ing. The tools stay in the body: the model's chat template still renders them, so a
 * tool-trained model (Qwen/Hermes) emits calls as text, which Shadow's text-tool-call recovery
 * parses back out. Returns true if a change was made.
 */
export function setToolChoiceNone(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  if (b.tool_choice === 'none') return false;
  if (!('tools' in b) && !('tool_choice' in b)) return false;
  b.tool_choice = 'none';
  return true;
}

/**
 * Optional wire params Shadow sends that a strict or partial endpoint can flat-out reject
 * (P2-03 / F01-05). Ordered by how commonly they trip gateways; `max_tokens` is NOT here —
 * token-budget 400s have their own shrink ladder, and `stream`/`messages` are not optional.
 */
export const STRIPPABLE_PARAMS = [
  'stream_options',
  'tool_choice',
  'temperature',
  'top_p',
  'presence_penalty',
  'repetition_penalty',
  'preserve_thinking',
  'reasoning_effort',
  'chat_template_kwargs',
] as const;
export type StrippableParam = (typeof STRIPPABLE_PARAMS)[number];

const STRIP_PARAM_RES: Array<{ param: StrippableParam; re: RegExp }> = [
  { param: 'stream_options', re: /stream_options/i },
  { param: 'tool_choice', re: /tool_choice/i },
  { param: 'temperature', re: /temperature/i },
  { param: 'top_p', re: /\btop_p\b/i },
  { param: 'presence_penalty', re: /presence_penalty/i },
  { param: 'repetition_penalty', re: /repetition_penalty/i },
  { param: 'preserve_thinking', re: /preserve_thinking/i },
  { param: 'reasoning_effort', re: /reasoning_effort/i },
  { param: 'chat_template_kwargs', re: /chat_template_kwargs/i },
];

/**
 * Every strippable param a 400 message names, in ladder order. The param names are distinctive
 * lowercase/snake_case tokens, so a plain substring match on provider error text is safe — this
 * only ever FIRES on a 400. A message may name several (gateway policy banners list all the
 * params they reject); the ladder walks the candidates in order and strips the FIRST one that
 * is still present in the body and not already stripped.
 */
export function rejectedParamsInMessage(message: string): StrippableParam[] {
  return STRIP_PARAM_RES.filter(({ re }) => re.test(message)).map(({ param }) => param);
}

/**
 * True when a 400 message reads as a VALUE-validation error ("temperature 0.2 is below the
 * minimum", "must be <= 2, got 5", "out of range") rather than a FIELD rejection ("Unsupported
 * parameter", "unknown parameter", "not supported"). Value errors must stay TERMINAL: stripping
 * the param would silently void a knob the user set explicitly (sampling re-defaults for the
 * whole session) instead of surfacing the misconfiguration. A wrong call here costs a visible
 * error with the server's own words — the honest failure mode.
 */
export function looksLikeParamValueError(message: string): boolean {
  return /(below|above|out of range|too (low|high|small|large)|must (be|not exceed|not be greater)|at least|at most|expected .*got|got \d|between .{1,24} and|less than|greater than|maximum of|minimum of|invalid (value|range)|exceeds?)/i.test(
    message,
  );
}

/** Delete a rejected param from a request body. Returns true if it was present. */
export function stripParamFromBody(body: unknown, param: string): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  if (!(param in b)) return false;
  delete b[param];
  return true;
}

/**
 * POST `body` to `url` and stream the SSE response through `parse`, retrying
 * transient failures. Retries (exp backoff + jitter, up to MAX_ATTEMPTS) only
 * happen BEFORE the stream starts — a 200 response that breaks mid-stream cannot
 * be resumed, so it surfaces a recoverable error event instead. Classification:
 *   - network reject / 429 / 5xx  → retry, then recoverable error
 *   - 400 / 401 / 403 / other 4xx → terminal, non-recoverable error
 *   - idle timeout                → recoverable error (no retry; already waited)
 */
export async function* streamWithRetry(a: StreamAttempt): AsyncIterable<ProviderEvent> {
  // Per-endpoint resolve (P1A-04 + T2): env → entry knob → top-level stream knob →
  // self-hosted-aware default. The env override MUST beat config for the operator escape hatch;
  // the watchdog frame must KNOW what frame the user picked, so resolve once per stream (not per
  // attempt) and reuse for the error. T2 emergency fix: a SELF-HOSTED endpoint that sends no
  // config knob gets 300s (was 120s) — local/LAN serves and remote self-hosted proxies routinely
  // sit silent through long prefill on big contexts, and a blank config.json used to leave
  // exactly the tight public-API budget in force (the founder's Windows-box timeouts).
  const selfHosted = a.selfHosted === true || isLocalBaseUrl(a.url);
  const idleBudget = resolveIdleBudget(a.idleTimeoutMs, a.url, selfHosted); // ms since last event before the watchdog trips
  const frameMs = Math.max(0, idleBudget); // never negative; 0 = disable (kick immediately trips)
  const maxRetries = a.streamRetries ?? MAX_ATTEMPTS;
  let shrinks = 0;
  let recoveries = 0;
  let transientAttempt = 0;
  let imagesStripped = false;
  let toolChoiceStripped = false;
  // P2-03 (F01-05): params already stripped during THIS stream — each strips at most once, so a
  // server rejecting several params is walked one 400 at a time, never a strip-loop.
  const strippedParams = new Set<string>();
  for (;;) {
    if (a.signal?.aborted) return; // user already interrupted — don't even start
    // A headers-first serve may need a much longer wait for the FIRST token than for steady-state
    // bytes (vLLM prefill). Arm firstByteTimeoutMs ONLY until the first real content line — kick()
    // has hopped to the steady-state frame by then, so every subsequent re-arm uses frameMs.
    const idle = new IdleWatchdog(a.firstByteTimeoutMs ?? frameMs, frameMs);
    const breaker = new AbortController();
    // fetch aborts on idle timeout, repetition-loop breaker, OR a user interrupt (ESC/Ctrl-C).
    const fetchSignal = a.signal
      ? AbortSignal.any([idle.signal, breaker.signal, a.signal])
      : AbortSignal.any([idle.signal, breaker.signal]);
    const errorBodySignal = () =>
      a.signal
        ? AbortSignal.any([AbortSignal.timeout(ERROR_BODY_TIMEOUT_MS), a.signal])
        : AbortSignal.timeout(ERROR_BODY_TIMEOUT_MS);
    const attemptTelemetry = createProviderAttemptTelemetryRecorder(a.transportTelemetry);
    let responseBodyCompleted = false;
    let earlyExitSignaled = false;
    const signalEarlyExit = () => {
      if (!attemptTelemetry || responseBodyCompleted || earlyExitSignaled) return;
      earlyExitSignaled = true;
      breaker.abort('provider parser stopped before transport EOF');
      try {
        attemptTelemetry.callback(unknownTransportTelemetry('provider parser stopped before transport EOF'));
      } catch {
        // Host telemetry callbacks are observational and cannot change provider behavior.
      }
    };
    try {
    let res: Response;
    try {
      // Routed through the egress broker (P2-01): offline wall + metadata-IP block + DNS
      // pinning (the pin set is resolved ONCE and cached, so retries no longer re-resolve
      // the provider host on every attempt) + the egress receipt.
      res = await shadowFetch(
        a.url,
        {
          method: 'POST',
          headers: a.headers,
          body: JSON.stringify(a.body),
          signal: fetchSignal,
        },
        // `streaming` raises the agent's undici deadlines past every budget Shadow honours, so the
        // idle watchdog above (which names the knob to raise) is what decides — instead of undici's
        // 300 s default firing mid-body first, reporting the opaque `terminated` while the user's
        // raised budget never took effect.
        {
          purpose: 'provider', origin: 'user', streaming: true,
          ...(attemptTelemetry ? { transportTelemetry: attemptTelemetry } : {}),
        },
      );
    } catch (e) {
      idle.clear();
      if (a.signal?.aborted) return; // user interrupt — stop silently (loop reports 'interrupted')
      if (idle.fired) {
        if (yield* nonStreamFallback(a, 'idle', selfHosted)) return;
        yield idleError(idle.lastTripFrame);
        return;
      }
      transientAttempt++;
      if (transientAttempt < maxRetries) {
        try {
          await backoff(transientAttempt, undefined, a.signal);
        } catch {
          return; // ESC during the wait — stop silently, the loop reports 'interrupted'
        }
        continue;
      }
      yield { type: 'error', recoverable: true, code: 'network_error', message: (e as Error).message };
      return;
    }

    if (res.status === 429 || res.status >= 500) {
      idle.clear();
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      const message = await readErrorMessage(res, errorBodySignal());
      if (a.signal?.aborted) return;
      transientAttempt++;
      if (transientAttempt < maxRetries) {
        try {
          await backoff(transientAttempt, retryAfterMs, a.signal); // honor the server's Retry-After when sent
        } catch {
          return; // ESC during the wait — a 60s Retry-After used to ignore the interrupt entirely
        }
        continue;
      }
      yield { type: 'error', recoverable: true, code: `http_${res.status}`, message };
      return;
    }
    if (!res.ok) {
      idle.clear();
      const message = await readErrorMessage(res, errorBodySignal());
      if (a.signal?.aborted) return;
      if (res.status === 400 && recoveries < MAX_400_RECOVERIES && shrinks < MAX_TOKEN_SHRINKS && looksLikeTokenOverflow(message)) {
        const advertised = parseAdvertisedOutputCap(message);
        let changed = false;
        if (advertised != null) {
          changed = clampMaxTokens(a.body, advertised);
          if (a.nonStreamBody) clampMaxTokens(a.nonStreamBody, advertised);
          // Only persist STATIC model output caps (never dynamic per-turn remaining-context numbers,
          // which would poison learnedOutputCap for the rest of the session even after compaction).
          if (changed && !isDynamicContextRemainingError(message)) a.onOutputCapDiscovered?.(advertised);
        }
        if (!changed) {
          changed = shrinkMaxTokens(a.body);
          if (a.nonStreamBody) shrinkMaxTokens(a.nonStreamBody);
        }
        if (changed) {
          shrinks++;
          recoveries++;
          const cap = outputCapFromBody(a.body);
          a.onOutputCapChanged?.({
            source: advertised != null ? 'server-advertised' : 'shrink-ladder',
            reason: advertised != null ? `server advertised output cap ${advertised}` : '400 token-overflow shrink retry',
            ...cap,
          });
          continue;
        }
      }
      if (res.status === 400 && recoveries < MAX_400_RECOVERIES && !imagesStripped && looksLikeVisionUnsupported(message) && stripImagesFromBody(a.body)) {
        if (a.nonStreamBody) stripImagesFromBody(a.nonStreamBody);
        imagesStripped = true;
        recoveries++;
        continue;
      }
      if (res.status === 400 && recoveries < MAX_400_RECOVERIES && !imagesStripped && looksLikeBadImagePayload(message)) {
        // Notices go directly to the renderer. Sanitize the provider detail before it reaches
        // either the retry body or the transcript, as the normal provider-error path would.
        const detail = redactString(sanitizeTerminalEscapes(message, false)).slice(0, 512);
        const why = `the provider rejected it: ${detail}`;
        if (stripImagesFromBody(a.body, why)) {
          if (a.nonStreamBody) stripImagesFromBody(a.nonStreamBody, why);
          imagesStripped = true;
          recoveries++;
          yield {
            type: 'notice',
            severity: 'warn',
            title: 'Image rejected',
            body: `Retrying without images. ${detail}`,
          };
          continue;
        }
      }
      if (res.status === 400 && recoveries < MAX_400_RECOVERIES && !toolChoiceStripped && looksLikeToolChoiceUnsupported(message) && setToolChoiceNone(a.body)) {
        if (a.nonStreamBody) setToolChoiceNone(a.nonStreamBody);
        toolChoiceStripped = true;
        recoveries++;
        a.onToolChoiceUnsupported?.();
        continue;
      }
      if (res.status === 400 && recoveries < MAX_400_RECOVERIES && !looksLikeParamValueError(message)) {
        let strippedParam: StrippableParam | null = null;
        for (const param of rejectedParamsInMessage(message)) {
          if (strippedParams.has(param)) continue;
          if (!stripParamFromBody(a.body, param)) continue;
          if (a.nonStreamBody) stripParamFromBody(a.nonStreamBody, param);
          strippedParams.add(param);
          a.onParamStripped?.(param);
          strippedParam = param;
          break;
        }
        if (strippedParam) {
          recoveries++;
          continue;
        }
      }
      // 400 (bad request) / 401 (auth) / 403 (forbidden) / other 4xx — terminal.
      yield { type: 'error', recoverable: false, code: `http_${res.status}`, message };
      return;
    }
    if (!res.body) {
      idle.clear();
      yield { type: 'error', recoverable: true, code: 'empty_body', message: 'provider returned no response body' };
      return;
    }

    let emitted = 0;
    let loopTripped: { channel: string; reason: string } | null = null;
    const loopBreaker = new StreamLoopBreaker();
    // Filter pure SSE comment keepalives (`: ...`) and blank lines from resetting the idle watchdog
    // so an upstream proxy sending periodic `: keepalive` comments on a wedged backend cannot mask
    // a stalled stream forever.
    async function* activeLines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
      for await (const line of streamLines(body, undefined, fetchSignal, () => { responseBodyCompleted = true; })) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith(':')) idle.kick();
        yield line;
      }
    }
    try {
      const parsed = a.parseWithEarlyExit
        ? a.parseWithEarlyExit(activeLines(res.body), signalEarlyExit)
        : a.parse(activeLines(res.body));
      for await (const ev of parsed) {
        // Metadata is not response progress: it must not suppress the empty-stream rescue.
        if (ev.type !== 'diagnostic') emitted++;
        const trip = loopBreaker.observe(ev);
        if (trip) {
          loopTripped = trip;
          breaker.abort(trip.reason);
          signalEarlyExit();
          yield {
            type: 'error',
            // The triggering event itself is not yielded. Keep evidence of
            // other output in that same frame even if it is the first delta.
            recoverable: !(ev.type === 'thinking' && ev.mixedOutput),
            loopChannel: trip.channel,
            code: 'repetition_loop',
            message: `Stream halted by repetition breaker (${trip.reason}). The model entered a generation loop; try narrowing the prompt, /compact, or adjusting sampling.`,
          };
          return;
        }
        yield ev;
      }
    } catch (e) {
      if (loopTripped) {
        // Already aborted and surfaced the repetition_loop event; never fall back to nonStream POST.
      } else if (a.signal?.aborted) {
        // user interrupt mid-stream — stop silently; the loop reports 'interrupted'
      } else if (
        emitted === 0 &&
        (yield* nonStreamFallback(a, selfHosted ? 'idle' : 'empty', selfHosted))
      ) {
        // recovered via non-stream POST — safe ONLY because nothing was emitted yet.
      } else {
        yield idle.fired
          ? idleError(idle.lastTripFrame)
          : { type: 'error', recoverable: true, code: 'stream_error', message: (e as Error).message };
      }
    } finally {
      idle.clear();
    }
    return;
    } finally {
      if (attemptTelemetry && !responseBodyCompleted) breaker.abort('provider stream closed before transport EOF');
      if (attemptTelemetry) await finalizeProviderAttemptTelemetry(attemptTelemetry);
    }
  }
}

/**
 * POST a non-streaming request and parse the JSON body. Exported for unit tests.
 */
export async function fetchNonStreamResponse(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  transportTelemetry?: ProviderTransportTelemetry,
): Promise<unknown> {
  const attemptTelemetry = createProviderAttemptTelemetryRecorder(transportTelemetry);
  try {
    const res = await shadowFetch(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      },
      {
        purpose: 'provider', origin: 'user', streaming: true,
        ...(attemptTelemetry ? { transportTelemetry: attemptTelemetry } : {}),
      },
    );
    if (!res.ok) {
      const message = await readErrorMessage(res, signal);
      signal?.throwIfAborted();
      throw new Error(`HTTP ${res.status}: ${message}`);
    }
    const text = await responseText(res, signal);
    if (!text.trim()) throw new Error('provider returned empty non-stream body');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('provider returned non-JSON non-stream body');
    }
  } finally {
    if (attemptTelemetry) await finalizeProviderAttemptTelemetry(attemptTelemetry);
  }
}

/** Try the non-stream fallback once; yields events and returns true on success. */
async function* nonStreamFallback(a: StreamAttempt, reason: 'idle' | 'empty' = 'empty', selfHosted = false): AsyncGenerator<ProviderEvent, boolean> {
  if (!a.nonStreamBody || !a.parseNonStream) return false;
  if (a.signal?.aborted) return false;
  // C4 — do NOT re-fire an identical prompt at a LOCAL server that has merely gone quiet.
  //
  // An idle trip immediately re-POSTed the same body. On a llama.cpp/MLX serve doing prompt eval
  // over 60k tokens that is catastrophic: the already-saturated server now has a SECOND copy of
  // the same prompt queued, the first two minutes of work are thrown away, and the machine is
  // doing double the work to answer once. A remote endpoint that goes silent is usually a dropped
  // connection worth retrying; a local one is usually just busy.
  //
  // What counts as "local": a URL the safety boundary already recognizes (loopback/LAN/mDNS), or an
  // EXPLICITLY self-hosted endpoint on a public FQDN — those remote serves are just as busy.
  if (reason === 'idle' && (selfHosted || isLocalBaseUrl(a.url))) return false;
  try {
    // The fallback gets its OWN timeout. It previously attached only `a.signal`, so the request
    // that was supposed to rescue a stall could itself hang indefinitely.
    const watchdog = new IdleWatchdog(NON_STREAM_TIMEOUT_MS);
    const signal = a.signal ? AbortSignal.any([watchdog.signal, a.signal]) : watchdog.signal;
    try {
      const obj = await fetchNonStreamResponse(a.url, a.headers, a.nonStreamBody, signal, a.transportTelemetry);
      yield* a.parseNonStream(obj);
      return true;
    } finally {
      watchdog.clear();
    }
  } catch (e) {
    yield {
      type: 'error',
      recoverable: true,
      code: 'non_stream_fallback_failed',
      message: (e as Error).message,
    };
    return false;
  }
}

function idleError(frameMs = IDLE_MS): ProviderEvent {
  return {
    type: 'error',
    recoverable: true,
    code: 'idle_timeout',
    message: `no response within ${Math.round(frameMs / 1000)}s — the model may be overloaded or the connection stalled` +
      (frameMs !== IDLE_MS ? ` (configured stream idle timeout; raise \`stream.idleTimeoutMs\` or \`idleTimeoutMs\` in ~/.shadow/config.json, or ${'$'}SHADOW_IDLE_MS)` : ''),
  };
}

/**
 * Sleep before the next attempt: the server's Retry-After when given (capped at 60s), else an
 * exponentially growing, jittered local backoff.
 *
 * ABORTABLE (C2). This used to be a bare `setTimeout` promise with no signal, and there is no
 * in-flight fetch to cancel during a backoff — the abort check happens at the TOP of the next
 * iteration. So on a `429 + Retry-After: 60` the process ignored ESC for a full minute per retry
 * while the TUI cheerfully showed the turn as running. Rejecting on abort makes the wait
 * interruptible; the caller's existing abort handling takes it from there.
 */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * How long the local backoff ladder rides out a transient failure (C3).
 *
 * Was MAX_ATTEMPTS=4 over `250 * 2**(n-1)` — about 2.3s total, and the 8000ms cap was literally
 * unreachable. Anthropic 529 bursts last 5–30s, so a blip any well-behaved client rides out
 * instead tripped `isFallbackEligible` and silently swapped the user onto a weaker model
 * mid-task. The ladder now spans ~24s (1s, 3s, 7s, 13s + jitter), which is long enough to
 * outlast a normal burst — and it only got safe to lengthen because C2 made the wait
 * interruptible, so a user who doesn't want to wait presses ESC.
 */
async function backoff(attempt: number, retryAfterMs?: number, signal?: AbortSignal): Promise<void> {
  if (retryAfterMs != null) {
    await abortableSleep(Math.min(retryAfterMs, 60_000), signal);
    return;
  }
  const base = Math.min(13_000, 1_000 * (2 ** attempt - 1)); // 1s, 3s, 7s, 13s…
  const jitter = Math.random() * base * 0.3;
  await abortableSleep(base + jitter, signal);
}

/** Parse an HTTP `Retry-After` header (delta-seconds OR an HTTP-date) to milliseconds, or undefined. */
export function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const secs = Number(v.trim());
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(v);
  if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
  return undefined;
}

/**
 * A 400 that names an OUTPUT-token param as too large for what this serve accepts.
 *
 * This is the family the original predicate missed, which is why a model served with a 64k output
 * ceiling was *unusable* rather than merely noisy: OpenAI-compatible servers report an over-cap
 * output request as `max_completion_tokens is too large: 128000. This model supports at most 65536
 * completion tokens.` — no "context" word anywhere, and `max(?:imum)?[ _]?tokens` cannot match
 * `max_completion_tokens` because `_completion` sits between `max` and `tokens`. The 400 fell
 * through every recovery branch and surfaced as a terminal `http_400` on turn 1.
 */
const OUTPUT_PARAM_OVER_CAP =
  /\bmax(?:imum)?(?:[_ -](?:completion|output|new|gen|generation))?[_ -]?tokens?\b[^.]{0,48}\b(?:too (?:large|big)|exceed|greater than|more than|above|over|beyond|limit)/i;

/**
 * The serve's OWN advertised output ceiling, when the message states one.
 *
 * Parses the number the server says it will accept — never the number it rejected. That
 * distinction is the whole point: `too large: 128000 … at most 65536` carries both, and clamping
 * to the wrong one either 400s again or needlessly throttles the model to half its real ceiling.
 */
export function parseAdvertisedOutputCap(msg: string): number | undefined {
  const patterns = [
    // "supports at most 65536 completion tokens" / "up to 8192 output tokens" / "a maximum of 4096 tokens"
    /\b(?:at most|up to|a maximum of|no more than|max(?:imum)? of)\s+([\d,]+)\s*(?:completion|output|new|generation|response)?\s*tokens\b/i,
    // "max_tokens must be <= 8192" / "max_completion_tokens cannot exceed 4096" / "must be at most N"
    // The keyword-or-operator group is MANDATORY, not optional: without it this pattern would match
    // the rejected value in "too large: 128000" and clamp the request to the very number the serve
    // just refused. `[^.]{0,60}?` also cannot cross a sentence period, which keeps the rejected
    // value on the far side of the boundary from the advertised ceiling.
    /\bmax(?:imum)?(?:[_ -](?:completion|output|new|gen|generation))?[_ -]?tokens?\b[^.]{0,60}?(?:must be|should be|cannot exceed|must not exceed|is limited to|limited to|at most|<=|<|≤)\s*(?:at most\s*)?(?:<=|<|≤)?\s*([\d,]+)/i,
    // "output token limit is 8192" / "the cap is 4096 tokens"
    /\b(?:output|completion|generation)\s+token\s+(?:limit|cap|maximum)\s+(?:is|of|:)?\s*([\d,]+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(msg);
    if (!m) continue;
    const n = Number(m[1].replace(/,/g, ''));
    // Reject the degenerate/absurd rather than clamping a request to 0 and wedging the run.
    if (Number.isFinite(n) && n >= 1) return n;
  }
  return undefined;
}

/** True if a 4xx message indicates the request exceeded the model's context/token budget. */
export function looksLikeTokenOverflow(msg: string): boolean {
  // Includes llama.cpp / many locals: "request (32925 tokens) exceeds the available context size (32768 tokens)"
  if (
    /context[ _-]?(length|window|size)|maximum context|available context|context_length_exceeded|max(?:imum)?[ _]?(?:new[ _])?tokens|too many tokens|reduce the (?:length|number)|prompt is too long|requested about \d+ tokens|exceeds? the (?:maximum|model|available)|n_keep|n_ctx/i.test(
      msg,
    )
  ) {
    return true;
  }
  // An output param rejected as over-cap is the same recoverable condition — ask for fewer output
  // tokens — reported in different words by OpenAI-compatible serves.
  if (OUTPUT_PARAM_OVER_CAP.test(msg)) return true;
  // A stated ceiling is strong evidence on its own, but only when the message is actually about
  // tokens: "at most 5 requests per minute" is a rate limit and must stay on the 429 path.
  return parseAdvertisedOutputCap(msg) != null && /\btokens?\b/i.test(msg);
}

/**
 * Halve any output-token cap on a request body (`max_tokens` / `max_completion_tokens`), flooring
 * at TOKEN_SHRINK_FLOOR. Returns true if it reduced anything, so the caller knows a retry is worth
 * attempting. Mutates the body in place — safe because each send() builds a fresh body object.
 *
 * The floor is deliberately low (1024): a model whose ENTIRE window is 8192 can't fit a 4096 output
 * cap alongside any real input, so a 4096 floor left tiny-window models (small local reasoners,
 * some vLLM serves) dead on `max_tokens=… > max_model_len=8192` with no self-recovery. 1024 output
 * still yields a usable (if short) answer, and this only ever kicks in AFTER the endpoint has
 * rejected larger requests — a normal big-window request stops shrinking the moment it fits.
 */
export const TOKEN_SHRINK_FLOOR = 1024;
export function shrinkMaxTokens(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  let changed = false;
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    // 'max_output_tokens' is the Responses API (/v1/responses) field — without it the token-overflow
    // 400 → shrink-and-retry self-correction was a no-op on that wire and the run died on turn 1.
    const v = b[field];
    if (typeof v === 'number' && v > TOKEN_SHRINK_FLOOR) {
      b[field] = Math.max(TOKEN_SHRINK_FLOOR, Math.floor(v / 2));
      changed = true;
    }
  }
  return changed;
}

/** The output-token params a body may carry, across the Chat Completions and Responses wires. */
const OUTPUT_TOKEN_FIELDS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'] as const;

export async function* withOutputCapDiagnostic(
  stream: AsyncIterable<ProviderEvent>,
  diagnostic: () => OutputCapWireDiagnostic,
  observe?: (event: ProviderEvent) => void,
): AsyncIterable<ProviderEvent> {
  let emitted = false;
  for await (const event of stream) {
    observe?.(event);
    if (!emitted && (event.type === 'usage' || event.type === 'done')) {
      emitted = true;
      yield { type: 'output_cap_diagnostic', data: diagnostic() };
    }
    yield event;
  }
  if (!emitted) yield { type: 'output_cap_diagnostic', data: diagnostic() };
}

export function outputCapFromBody(body: unknown): { field?: OutputCapField; value?: number } {
  if (!body || typeof body !== 'object') return {};
  const record = body as Record<string, unknown>;
  for (const field of OUTPUT_TOKEN_FIELDS) {
    const value = record[field];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return { field, value };
  }
  return {};
}

/**
 * Clamp every output-token cap on a request body DOWN to a ceiling the server itself advertised.
 * Returns true only if it actually reduced something, so the caller knows a retry is worth making
 * (and so an already-conforming body terminates the loop instead of spinning).
 *
 * Why this exists alongside {@link shrinkMaxTokens}: halving is a *search*, and a search costs a
 * round-trip per guess. When the 400 says `supports at most 65536 completion tokens`, the answer is
 * already in the message — clamping lands on it in ONE retry instead of walking 128000 → 64000 →
 * 32000 and silently throttling the model to half the ceiling it was actually willing to give.
 *
 * Deliberately clamps to the advertised value rather than below it, and does NOT apply
 * TOKEN_SHRINK_FLOOR: a serve that says "at most 512" gets 512. Honoring the floor there would
 * re-request a value the server just refused and burn the ladder for nothing.
 */
export function clampMaxTokens(body: unknown, cap: number): boolean {
  if (!body || typeof body !== 'object') return false;
  if (!Number.isFinite(cap) || cap < 1) return false;
  const b = body as Record<string, unknown>;
  let changed = false;
  for (const field of OUTPUT_TOKEN_FIELDS) {
    const v = b[field];
    if (typeof v === 'number' && v > cap) {
      b[field] = cap;
      changed = true;
    }
  }
  return changed;
}

/**
 * Fold a newly advertised ceiling into a remembered one: TIGHTEST WINS.
 *
 * Shared by both wires (Chat Completions in openai.ts, Responses in responses.ts) because the rule
 * must be identical in each — if a serve reports 65536 once and 8192 on a later request, 8192 is the
 * ceiling that actually holds. Inlining this in two providers is how they silently diverge, and a
 * diverged cap means one wire keeps eating 400s the other learned to avoid.
 *
 * Ignores a non-positive or non-finite cap rather than poisoning the memory with a value that would
 * clamp every later request to 0 and wedge the run.
 */
export function tighterOutputCap(current: number | undefined, cap: number): number | undefined {
  if (!Number.isFinite(cap) || cap < 1) return current;
  return current == null ? cap : Math.min(current, cap);
}

/**
 * A problem with THIS IMAGE — decode/size/format/fetch — as opposed to the model lacking vision.
 *
 * Both outcomes must still STRIP AND RETRY, which is the trap C7 nearly walked into: narrowing
 * `looksLikeVisionUnsupported` so a corrupt image no longer matched meant the 400 became terminal
 * — and because the image stays in conversation history and every request body is rebuilt from
 * history, the identical 400 then fired on EVERY subsequent turn. The session was wedged until
 * /clear. Showing the real error is right; showing it INSTEAD of recovering is not. So the two
 * predicates differ only in the REASON the user is told, never in whether we recover.
 */
export function looksLikeBadImagePayload(msg: string): boolean {
  const m = msg.toLowerCase();
  if (!(m.includes('image') || m.includes('image_url'))) return false;
  return /base64|decode|dimension|pixel|too large|exceeds|corrupt|truncat|malformed|file size|bytes|could not (?:be )?(?:fetch|download|process)|format/.test(m);
}

/** True if a 4xx message indicates the endpoint rejected image content (a text-only model/server). */
export function looksLikeVisionUnsupported(msg: string): boolean {
  const m = msg.toLowerCase();
  // Text-only OpenAI-compatible servers reject non-text parts, e.g.
  // "messages.content.type is invalid, allowed values: ['text']".
  if (m.includes('allowed values') && m.includes("'text'")) return true;
  // vLLM / custom gateways: "BLACK-LM is not a multimodal model"
  if (m.includes('multimodal') && /not a |is not |non-/.test(m)) return true;
  if (/not a multimodal|non-multimodal|text-only model|does not support (multi-?modal|vision|images?)/.test(m)) return true;
  // Generic "image(s) unsupported / invalid content type" variants across servers.
  //
  // NARROWED (C7): the old arm was `image` + (not support|unsupported|invalid|cannot|does not),
  // which also matched ordinary, fixable image problems — verified true for
  // "invalid base64 data" and "image dimensions exceed 8000 pixels". Those got the attachment
  // silently replaced with "[image omitted — the current model has no vision support]" and the
  // REAL error was never shown, so a user with a corrupt or oversized file was told their model
  // lacks a capability it actually has. Anything that names a decode/size/format problem is about
  // THIS image, not about the model, and must surface as itself.
  // The DISCRIMINATOR is this negative guard, checked first: anything naming a decode/size/format
  // problem is about THIS image, not about the model. The positive arm below then keeps its
  // original breadth, so genuine phrasings like "invalid content type: image" still strip.
  if (/base64|decode|dimension|pixel|too large|exceeds|corrupt|truncat|malformed|file size|bytes/.test(m)) return false;
  if ((m.includes('image_url') || m.includes('image')) && /not support|unsupported|invalid|cannot|does not|no vision|only text/.test(m)) return true;
  return false;
}

/**
 * Replace every image content part in a request body with a text placeholder, so a text-only
 * endpoint accepts the turn instead of 400-ing on it. Handles both OpenAI (`image_url`) and
 * Anthropic (`image`) part shapes. Returns true if it changed anything (there were images to
 * strip), so the caller only retries when stripping actually helps. Mutates in place.
 */
export function stripImagesFromBody(body: unknown, reason?: string): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  // Chat-completions carries messages under `messages`; the Responses API (/v1/responses) carries them
  // under `input`. Without the `input` fallback the vision-unsupported 400 → strip-and-retry never fired
  // on that wire and every subsequent turn re-sent the image and 400'd, wedging the run.
  const msgs = Array.isArray(b.messages) ? b.messages : Array.isArray(b.input) ? b.input : null;
  if (!msgs) return false;
  const isImg = (t?: string): boolean => t === 'image_url' || t === 'image' || t === 'input_image';
  const isTxt = (t?: string): boolean => t === 'text' || t === 'input_text';
  let stripped = false;
  for (const m of msgs) {
    const msg = m as { content?: unknown };
    if (!Array.isArray(msg.content)) continue;
    const hasImage = msg.content.some((p) => p && isImg((p as { type?: string }).type));
    if (!hasImage) continue;
    // SIBLING GUARD: on the Anthropic wire a coalesced user turn can carry tool_result blocks
    // alongside the image (a tool result followed by the user attaching a screenshot). Collapsing
    // such a message to a plain string DELETED the tool_result, breaking tool_use/tool_result
    // pairing — a recoverable image rejection then became a terminal 400 the recovery ladder
    // can't answer. Where non-text siblings exist, drop ONLY the image parts and keep the array.
    const hasNonTextSibling = (msg.content as { type?: string }[]).some(
      (p) => p && !isTxt(p.type) && !isImg(p.type),
    );
    if (hasNonTextSibling) {
      msg.content = (msg.content as unknown[]).filter((p) => !(p && isImg((p as { type?: string }).type)));
      stripped = true;
      continue;
    }
    // Keep the text parts, drop the images, and collapse to a plain STRING — a text-only endpoint
    // accepts that where it 400s on a typed image part. A short note tells the model an image was
    // there but it can't see it, so it doesn't keep waiting on visual input it will never get.
    const texts = (msg.content as { type?: string; text?: string }[])
      .filter((p) => p && isTxt(p.type) && typeof p.text === 'string')
      .map((p) => p.text as string);
    texts.push(
      reason
        ? `[image omitted — ${reason}]`
        : '[image omitted — the current model has no vision support]',
    );
    msg.content = texts.join('\n');
    stripped = true;
  }
  return stripped;
}

/** True when an advertised token cap reflects per-turn remaining context rather than a static model ceiling. */
export function isDynamicContextRemainingError(msg: string): boolean {
  return /\b(?:remaining|left|available\s+context|in\s+the\s+messages|prompt\s+tokens?|input\s+tokens?|context\s+(?:length|window|size))\b/i.test(
    msg,
  );
}

/** Best-effort extraction of a human message from an error response body. */
async function readErrorMessage(res: Response, signal?: AbortSignal): Promise<string> {
  const raw = await responseText(res, signal, MAX_ERROR_BODY_BYTES).catch(() => '');
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string };
    if (j && typeof j.error === 'object' && typeof j.error.message === 'string') return j.error.message;
    if (typeof j?.error === 'string') return j.error;
  } catch {
    /* not JSON — fall through to raw text */
  }
  return raw.trim() || `HTTP ${res.status}`;
}

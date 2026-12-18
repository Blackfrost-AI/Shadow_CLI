import { isHumanTurn, type ContentBlock, type Message, type Provider, type StopReason, type ToolSchema } from '../provider/provider.js';
import { envelopeSafeSlice, envelopUntrusted, stripUntrustedSpans } from '../safety/envelope.js';
import { clearedContentLocator, droppedContentLocator } from './toolSpill.js';

/**
 * Persist a body being reclaimed from context; returns the locator path for the sentinel, or
 * null when persistence failed. Injected by the loop (which owns the filesystem) so Context
 * stays fs-free. Must NEVER overwrite an existing full-body spill.
 */
export type SpillBody = (toolName: string, toolCallId: string, body: string) => string | null;

/** Explicit session attachments, separate from conversation history and never silently compacted. */
export interface ContextSource {
  id: string;
  label: string;
  kind: 'file' | 'note';
  origin: string;
  content: string;
  state: 'pinned' | 'excluded';
}

export const MAX_CONTEXT_SOURCE_CHARACTERS = 64_000;
export const MAX_PINNED_CONTEXT_CHARACTERS = 128_000;

export interface PreparedContextRequest {
  preparedAt: string;
  model: string;
  provider: string;
  system: string;
  tools: ToolSchema[];
  messages: Message[];
  registryRevision?: number;
  /** Request-only; in-memory metadata, never exported into context snapshots. */
  systemVolatileSuffix?: string;
}

export interface ContextOptions {
  contextBudget: number; // token budget that triggers summarization
  triggerRatio: number; // summarize when estimate > contextBudget * ratio (default 0.9)
  keepLastTurns: number; // most-recent messages kept verbatim
  /**
   * P1B-02 microcompaction (F08-01): clear STALE compactable tool_result bodies in place before
   * the summarizer round-trip. Default ON — the cheapest context win for a long self-hosted
   * session. Consumed via the private toggle below (kept OUT of `opts` so policy() stays stable).
   */
  microcompact?: boolean;
  /**
   * Fraction of contextBudget at which microcompaction fires. Clamped below triggerRatio at use
   * so cheap in-place clearing always runs BEFORE summarization. Default 0.7.
   */
  microcompactRatio?: number;
}

/**
 * Running message history with a summarization buffer. The session objective is never
 * summarized away. Summarization never splits a tool_use turn from its matching
 * tool_result turn — both providers reject that.
 *
 * Two hard-won failure modes this class guards against:
 *  1. **Thrashing** — compact fires every few tool rounds because a small local budget
 *     re-triggers immediately after a weak shrink. Fixed with post-compact hysteresis.
 *  2. **Restart from first prompt** — the pinned first user message still looks like a
 *     fresh request after compact, so the model re-plans from scratch. Fixed by reframing
 *     the pin as an in-progress SESSION OBJECTIVE and putting CURRENT WORK in a progress note.
 */
export class Context {
  private msgs: Message[] = [];
  private sourceAttachments = new Map<string, ContextSource>();
  /** Latest exact provider-neutral request; in-memory only, never added to session snapshots. */
  private preparedRequest: PreparedContextRequest | undefined;
  private pinnedPrefix = 0;
  /**
   * Why the most recent compaction attempt failed, if it did.
   *
   * Exists because the previous code wrapped the summarizer round trip in a bare `catch {}`,
   * throwing away the only evidence of what actually went wrong. A 500, a 413, a timeout and a
   * never-attempted compaction all surfaced as the same sentence, which sent a real diagnosis
   * down the wrong path (model swapping) instead of at the cause.
   */
  private lastFailureReason: string | undefined;
  /** Last REAL request size (input + cache tokens) from the provider's usage event. */
  private lastActualTokens = 0;
  /** Historical measured usage for inspection; independent from the compaction estimate floor. */
  private lastReportedTokens = 0;
  /**
   * After a successful compact, auto-compact is suppressed until the estimate grows past
   * this floor. Prevents the "compact → still over trigger → compact again next tool"
   * death spiral on small local windows.
   */
  private rearmAtTokens = 0;
  /** Hysteresis floor for microcompaction so it reclaims in clean batches instead of mutating
   *  history (and busting KV prefix cache) on every single turn once above 70%. */
  private microcompactRearmAtTokens = 0;
  /**
   * F06-12 estimation cache. `provider.estimateTokens` re-stringifies every tool input
   * (JSON.stringify on every tool_use block) on EACH call, and a single turn calls it several
   * times over (microcompact gate → maybeSummarize → loop HUD). The result is a pure function
   * of `msgs` and the estimator, so it is computed once per mutation and reused. EVERY site
   * that mutates `msgs` — or a message inside it — must set `estimateDirty = true`. The
   * output stays EXACTLY `max(heuristic(msgs), lastActualTokens)`: this is call elimination,
   * not a new formula. The provider object is part of the cache key because adapters may
   * override the char/4 default estimator.
   */
  private estimateCached = 0;
  private estimateDirty = true;
  private estimateProvider: Provider | null = null;
  private estimateModel: string | undefined;
  /**
   * F04-11 visibility without warn-spam: set on the first degraded compaction of an episode so
   * the loop warns ONCE, not once per turn while the summarizer stays broken. Cleared by a
   * successful compaction, reset(), and setPolicy() (a new model/budget is a new episode).
   */
  private degradedReported = false;
  /**
   * P1B-02 microcompaction toggle + gate. Held as private fields rather than in `opts` so that
   * policy()/setPolicy keep their original three-key contract (a live test pins the exact shape),
   * while the feature stays configurable through ContextOptions and setPolicy.
   */
  private microcompactOn: boolean;
  private microcompactRatio: number;

  private opts: { contextBudget: number; triggerRatio: number; keepLastTurns: number };

  constructor(opts: ContextOptions) {
    this.opts = {
      contextBudget: opts.contextBudget,
      triggerRatio: opts.triggerRatio,
      keepLastTurns: opts.keepLastTurns,
    };
    this.microcompactOn = opts.microcompact !== false; // default ON
    this.microcompactRatio = normalizeMicrocompactRatio(opts.microcompactRatio);
  }

  /**
   * Move the compaction threshold for a LIVE session (D1).
   *
   * `contextBudget` was copied into readonly opts at construction with no setter, while
   * `/model` mutated `cfg.contextBudget` — which reached the HUD but never `maybeSummarize`.
   * Switching a 200k session onto a 32k local serve therefore showed a red context bar that
   * never triggered a compaction: every turn overflowed, ate a wasted round trip and printed an
   * error, and only recovered because `looksLikeTokenOverflow` force-compacts after the fact.
   * The clamp's own comment already admitted it was "cosmetic".
   *
   * Re-arms the hysteresis: a budget that just SHRANK must be allowed to trigger immediately
   * rather than waiting for the old, larger re-arm point.
   */
  setPolicy(next: Partial<ContextOptions>, resetActualTokens = false): void {
    const contextBudget =
      Number.isFinite(next.contextBudget) && (next.contextBudget ?? 0) > 0
        ? next.contextBudget!
        : this.opts.contextBudget;
    const triggerRatio =
      Number.isFinite(next.triggerRatio) &&
      (next.triggerRatio ?? 0) > 0 &&
      (next.triggerRatio ?? 0) <= 1
        ? next.triggerRatio!
        : this.opts.triggerRatio;
    const keepLastTurns =
      Number.isInteger(next.keepLastTurns) && (next.keepLastTurns ?? 0) > 0
        ? next.keepLastTurns!
        : this.opts.keepLastTurns;
    const shrank = contextBudget < this.opts.contextBudget;
    this.opts = { contextBudget, triggerRatio, keepLastTurns };
    if (typeof next.microcompact === 'boolean') this.microcompactOn = next.microcompact;
    if (
      Number.isFinite(next.microcompactRatio) &&
      (next.microcompactRatio ?? 0) > 0 &&
      (next.microcompactRatio ?? 0) <= 1
    ) {
      this.microcompactRatio = next.microcompactRatio!;
    }
    // Usage from the previous provider/model is not a valid request-size floor for the new one.
    if (resetActualTokens) {
      this.lastActualTokens = 0;
      this.lastReportedTokens = 0;
      this.preparedRequest = undefined;
    }
    if (shrank || resetActualTokens) {
      this.rearmAtTokens = 0;
      this.microcompactRearmAtTokens = 0;
    }
    this.degradedReported = false; // a new model/budget is a new degradation episode
  }

  setBudget(contextBudget: number): void {
    this.setPolicy({ contextBudget });
  }

  /** The live compaction budget (test seam + HUD parity). */
  budget(): number {
    return this.opts.contextBudget;
  }

  policy(): ContextOptions {
    return { ...this.opts };
  }

  /**
   * Record the exact request size the provider just reported (input + cache-read +
   * cache-write tokens). This is the true count against the context window — far more
   * accurate than the char/4 heuristic, and free (the API returns it every turn). It
   * includes the system prompt + tool definitions, which the message-only heuristic misses.
   */
  recordActualTokens(total: number): void {
    if (total > 0) {
      this.lastActualTokens = total;
      this.lastReportedTokens = total;
    }
  }

  /** Seed the conversation with the task; the task is pinned. */
  pinTask(msg: Message): void {
    this.msgs.push(msg);
    this.pinnedPrefix = this.msgs.length;
    this.estimateDirty = true; // F06-12
  }

  append(msg: Message): void {
    this.msgs.push(msg);
    this.estimateDirty = true; // F06-12
  }

  /** Drop all history (used by the `/clear` command); the next pinTask re-seeds it. */
  reset(): void {
    this.msgs = [];
    this.sourceAttachments.clear();
    this.preparedRequest = undefined;
    this.pinnedPrefix = 0;
    this.lastActualTokens = 0;
    this.lastReportedTokens = 0;
    this.rearmAtTokens = 0;
    this.microcompactRearmAtTokens = 0;
    this.degradedReported = false;
    this.estimateDirty = true; // F06-12
  }

  messages(): Message[] {
    return this.msgs;
  }

  /**
   * Consume the reason the last compaction failed, if it did.
   *
   * Read-and-clear so the caller reports a specific cause once rather than repeating a stale
   * explanation on every subsequent turn. Returns undefined when the last attempt succeeded or
   * never ran.
   */
  takeFailureReason(): string | undefined {
    const reason = this.lastFailureReason;
    this.lastFailureReason = undefined;
    return reason;
  }

  /** Next provider request, not the transcript. Attachments cannot split tool/result pairs. */
  requestMessages(): Message[] {
    const pins = [...this.sourceAttachments.values()].filter((source) => source.state === 'pinned');
    if (pins.length === 0) return this.msgs;
    return [
      {
        role: 'user',
        content: pins.map((source) => ({
          type: 'text' as const,
          text:
            `[Pinned context: ${source.label.replace(/[\r\n\x00-\x1f\x7f]/g, ' ')}; retained across compaction]\n` +
            envelopUntrusted({
              tool: 'context_attachment',
              source: source.origin,
              content: source.content,
            }),
        })),
      },
      ...this.msgs,
    ];
  }

  sources(): ContextSource[] {
    return [...this.sourceAttachments.values()].map((source) => ({ ...source }));
  }

  /** Last completed request's provider usage, not a prediction for the next request. */
  actualTokens(): number {
    return this.lastReportedTokens;
  }

  captureRequestMetadata(request: Omit<PreparedContextRequest, 'preparedAt'>): void {
    this.preparedRequest = structuredClone({ ...request, preparedAt: new Date().toISOString() });
  }

  /** Clone on read so a screen consumer cannot mutate later provider requests. */
  preparedRequestMetadata(): PreparedContextRequest | undefined {
    return this.preparedRequest ? structuredClone(this.preparedRequest) : undefined;
  }

  pinSource(source: Omit<ContextSource, 'state'>): void {
    if (!source.id.trim() || !source.origin.trim())
      throw new Error('Context sources need an id and origin.');
    if (source.content.length > MAX_CONTEXT_SOURCE_CHARACTERS)
      throw new Error(
        `Source exceeds ${MAX_CONTEXT_SOURCE_CHARACTERS.toLocaleString()} characters; pin a smaller excerpt.`,
      );
    const retained = [...this.sourceAttachments.values()]
      .filter((item) => item.id !== source.id && item.state === 'pinned')
      .reduce((total, item) => total + item.content.length, source.content.length);
    if (retained > MAX_PINNED_CONTEXT_CHARACTERS)
      throw new Error(
        `Pinned context exceeds ${MAX_PINNED_CONTEXT_CHARACTERS.toLocaleString()} characters; remove a pin first.`,
      );
    this.sourceAttachments.set(source.id, { ...source, state: 'pinned' });
    this.estimateDirty = true;
  }

  /** A source exclusion affects attachments and participating retrieval tools, not prior history. */
  excludeSource(id: string, metadata?: Pick<ContextSource, 'label' | 'kind' | 'origin'>): void {
    const source = this.sourceAttachments.get(id);
    if (!source && !metadata) throw new Error('Unknown context source.');
    this.sourceAttachments.set(
      id,
      source
        ? { ...source, state: 'excluded' }
        : { id, ...metadata!, content: '', state: 'excluded' },
    );
    this.estimateDirty = true;
    // A previous larger request is not an estimate of the newly excluded request.
    this.lastActualTokens = 0;
  }

  removeSource(id: string): void {
    if (this.sourceAttachments.delete(id)) {
      this.estimateDirty = true;
      this.lastActualTokens = 0;
    }
  }

  isSourceExcluded(idOrOrigin: string): boolean {
    return [...this.sourceAttachments.values()].some(
      (source) =>
        source.state === 'excluded' && (source.id === idOrOrigin || source.origin === idOrOrigin),
    );
  }

  /** Export restorable state for session snapshots (resume / rewind). */
  exportState(): {
    messages: Message[];
    pinnedPrefix: number;
    lastActualTokens: number;
    lastReportedTokens?: number;
    rearmAtTokens?: number;
    subAgentTasks?: any[];
    sources?: ContextSource[];
  } {
    return {
      messages: [...this.msgs],
      pinnedPrefix: this.pinnedPrefix,
      lastActualTokens: this.lastActualTokens,
      ...(this.lastReportedTokens ? { lastReportedTokens: this.lastReportedTokens } : {}),
      rearmAtTokens: this.rearmAtTokens,
      subAgentTasks: (this as any)._subAgentTasks || [],
      ...(this.sourceAttachments.size ? { sources: this.sources() } : {}),
    };
  }

  /** Replace history from a snapshot produced by `exportState` / `serializeContext`. */
  loadState(data: {
    messages: Message[];
    pinnedPrefix?: number;
    lastActualTokens?: number;
    lastReportedTokens?: number;
    rearmAtTokens?: number;
    subAgentTasks?: any[];
    sources?: ContextSource[];
  }): void {
    this.msgs = [...data.messages];
    this.pinnedPrefix = data.pinnedPrefix ?? 0;
    this.lastActualTokens = data.lastActualTokens ?? 0;
    this.lastReportedTokens = data.lastReportedTokens ?? this.lastActualTokens;
    this.rearmAtTokens = data.rearmAtTokens ?? 0;
    this.microcompactRearmAtTokens = 0;
    this.sourceAttachments.clear();
    this.preparedRequest = undefined;
    for (const source of data.sources ?? []) {
      if (
        !source ||
        typeof source.id !== 'string' ||
        typeof source.label !== 'string' ||
        typeof source.origin !== 'string' ||
        typeof source.content !== 'string' ||
        !['file', 'note'].includes(source.kind) ||
        !['pinned', 'excluded'].includes(source.state)
      )
        continue;
      if (source.state === 'pinned') this.pinSource(source);
      else this.excludeSource(source.id, source);
    }
    (this as any)._subAgentTasks = data.subAgentTasks || [];
    this.estimateDirty = true; // F06-12: history replaced wholesale
  }

  estimateTokens(provider: Provider, model?: string): number {
    // Prefer the real last-request size when we have it (accounts for system + tools);
    // the heuristic still wins once history has grown beyond that last measurement.
    // F06-12: the heuristic pass re-runs only after a mutation (see the cache fields) — an
    // unchanged history reuses the last computed pass instead of re-stringifying every tool
    // input. `truncateLocally`'s stop line deliberately bypasses this cache and calls the
    // provider directly: it measures the message-only heuristic, the one quantity
    // tombstoning can move.
    // Fallback may change the wire model while reusing the same provider object. A read
    // without an explicit model (e.g. the HUD) follows the most recent request on that object.
    const activeModel = model ?? (this.estimateProvider === provider ? this.estimateModel : undefined);
    if (this.estimateDirty || this.estimateProvider !== provider || this.estimateModel !== activeModel) {
      this.estimateCached = provider.estimateTokens(this.requestMessages(), activeModel);
      this.estimateDirty = false;
      this.estimateProvider = provider;
      this.estimateModel = activeModel;
    }
    return Math.max(this.estimateCached, this.lastActualTokens);
  }

  /**
   * P1B-02 microcompaction (F08-01): the cheapest context win for a long session — clear the
   * BODIES of stale, cheaply-reproducible tool_result blocks IN PLACE, keeping each block, its
   * `toolCallId`, its `ok` flag and its POSITION untouched. The loop's positional tool_use↔
   * tool_result HEALER pairs on toolCallId + position and never inspects `content`, so clearing
   * the text can never break pairing.
   *
   * Runs at a turn boundary BEFORE the summarizer round-trip (gated at a LOWER fraction of the
   * budget, so it reclaims for free first); summarization stays the fallback when clearing bodies
   * is not enough. Returns true if it cleared at least one body.
   *
   * Only results OLDER than the most-recent MICROCOMPACT_KEEP_RECENT messages are touched, and only
   * for tools whose output is bulky and reproducible on demand (read_file/grep/glob/run_shell/
   * web_fetch/web_search). State-bearing results (todo_write/agent/ask_user_question/memory) are
   * never cleared — the model still needs them verbatim. Idempotent: an already-reclaimed body
   * (either sentinel) is left alone — including the F04-11 degradation tombstone, which is
   * forensic evidence that a summarizer failed — so re-running each turn only touches
   * newly-stale results.
   */
  microcompact(provider: Provider, spillBody?: SpillBody, model?: string): boolean {
    if (!this.microcompactOn) return false;
    const gate = this.opts.contextBudget * Math.min(this.microcompactRatio, this.opts.triggerRatio);
    const est = this.estimateTokens(provider, model);
    if (est <= gate) return false;
    if (this.microcompactRearmAtTokens > 0 && est < this.microcompactRearmAtTokens) return false;

    const cutoff = this.msgs.length - MICROCOMPACT_KEEP_RECENT;
    if (cutoff <= this.pinnedPrefix) return false;

    // Resolve each tool_result's toolCallId against the NEAREST preceding assistant turn's
    // tool_use blocks (per-turn positional pairing), so positional IDs like `call_0` emitted by
    // local/OpenAI-compat servers across multiple turns never collide across tools.
    let cleared = false;
    const activeTurnTools = new Map<string, string>();
    for (let i = 0; i < cutoff; i++) {
      const m = this.msgs[i]!;
      if (m.role === 'assistant') {
        const uses = m.content.filter(
          (b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
        );
        if (uses.length > 0) {
          activeTurnTools.clear();
          for (const u of uses) activeTurnTools.set(u.id, u.name);
        }
        continue;
      }
      if (i < this.pinnedPrefix) continue;
      if (!m.content.some((b) => b.type === 'tool_result')) continue;
      let changed = false;
      const content = m.content.map((b) => {
        if (b.type !== 'tool_result') return b;
        // Idempotent — and never overwrite the degradation tombstone with the generic marker.
        // B2: prefix-aware — a locator sentinel (`[Old tool result content cleared — full
        // output: …]`) is ALREADY reclaimed; re-clearing it would spill the sentinel text over
        // the original full body. Legacy exact sentinels from resumed sessions match too.
        if (isReclaimedContent(b.content)) return b;
        const name = activeTurnTools.get(b.toolCallId);
        if (!name || !MICROCOMPACTABLE_TOOLS.has(name)) return b;
        changed = true;
        // Clear ONLY the body; type/toolCallId/ok/position are preserved for the healer.
        // Spill-before-clear: the full body lands on disk first; the sentinel carries its locator.
        return { ...b, content: reclaimedSentinel(b, name, spillBody, 'cleared') };
      });
      if (changed) {
        this.msgs[i] = { ...m, content };
        cleared = true;
      }
    }
    if (cleared) {
      this.estimateDirty = true; // F06-12: tool_result bodies changed in place
      // The wire size just shrank materially — reset the last REAL reading so estimateTokens()
      // is not floored at the stale pre-clear value (every sibling reclaim path does this; the
      // missing reset made maybeSummarize run the full summarizer on already-shrunk history).
      this.lastActualTokens = 0;
      const after = this.estimateTokens(provider, model);
      // Batch microcompaction with hysteresis when post-clear tokens stay above `gate`: wait for
      // meaningful growth (~8% of budget) before mutating prefix messages again so KV cache hits.
      const batchGap = Math.max(4_000, Math.floor(this.opts.contextBudget * 0.08));
      this.microcompactRearmAtTokens = after > gate ? after + batchGap : 0;
    }
    return cleared;
  }

  /**
   * F08-06 overflow ladder rung 2 — replace EVERY image block in history with a small text
   * placeholder. Images cost ~1k tokens each (flat in the estimator, often far more on the wire)
   * and sit in the KEPT tail where summarization never touches them, so a vision-heavy session
   * can stay over the window even after compaction. Losing the image is better than dying on a
   * 400; the placeholder keeps turn structure (and tool_use↔tool_result pairing — images never
   * carry tool ids) intact. Returns the number of image blocks removed (0 = nothing to strip).
   */
  stripImageBlocks(): number {
    let removed = 0;
    for (let i = 0; i < this.msgs.length; i++) {
      const m = this.msgs[i]!;
      if (!m.content.some((b) => b.type === 'image')) continue;
      this.msgs[i] = {
        ...m,
        content: m.content.map((b) =>
          b.type === 'image'
            ? ({ type: 'text', text: IMAGE_STRIPPED_SENTINEL } as ContentBlock)
            : b,
        ),
      };
      removed += m.content.filter((b) => b.type === 'image').length;
    }
    if (removed > 0) {
      this.lastActualTokens = 0; // the wire size just changed materially
      this.estimateDirty = true; // F06-12
    }
    return removed;
  }

  /**
   * F08-06 overflow ladder rung 2 — aggressive LOCAL reclamation for a session that is still over
   * the window after a forced compaction. Two lossy-but-survivable cuts, neither requiring a
   * summarizer round trip:
   *  1. every tool_result body is capped HARD (envelope-safe) — much tighter than the normal
   *     kept-tail cap — because at this rung survival beats fidelity;
   *  2. thinking/redacted_thinking blocks are dropped from every assistant turn EXCEPT the last
   *     one (the only turn whose thinking state can matter for continuation).
   * A message whose content would become empty gets a text placeholder instead — providers reject
   * empty assistant turns. Returns true when anything was reclaimed.
   */
  shrinkForOverflow(spillBody?: SpillBody): boolean {
    let lastAssistant = -1;
    for (let i = this.msgs.length - 1; i >= 0; i--) {
      if (this.msgs[i]!.role === 'assistant') {
        lastAssistant = i;
        break;
      }
    }
    let changed = false;
    for (let i = 0; i < this.msgs.length; i++) {
      const m = this.msgs[i]!;
      let content: ContentBlock[] = m.content.map((b) => {
        if (b.type !== 'tool_result') return b;
        if (b.content.length <= OVERFLOW_TOOL_RESULT_CAP) return b;
        changed = true;
        const loc = safeSpill(spillBody, 'tool', b.toolCallId, b.content);
        return {
          ...b,
          content: `${envelopeSafeSlice(b.content, OVERFLOW_TOOL_RESULT_CAP)}\n…[truncated for overflow recovery${loc ? ` — full output: ${loc}` : ''}]`,
        };
      });
      if (
        i !== lastAssistant &&
        content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')
      ) {
        content = content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
        if (content.length === 0)
          content = [{ type: 'text', text: '[earlier reasoning dropped for overflow recovery]' }];
        changed = true;
      }
      if (changed && content !== m.content) this.msgs[i] = { ...m, content };
    }
    if (changed) {
      this.lastActualTokens = 0;
      this.estimateDirty = true; // F06-12
    }
    return changed;
  }

  /**
   * Collapse the oldest non-pinned turns into a progress note when the estimate crosses
   * contextBudget * triggerRatio.
   *
   * Returns (F04-11 — failure must be distinguishable from a no-op):
   *  - 'summarized' — the summarizer produced a handoff and history was replaced.
   *  - 'truncated'  — the summarizer FAILED (or produced nothing); context was reclaimed
   *                   locally by dropping the oldest tool_result bodies. Degraded, but visible.
   *  - 'failed'     — over budget and nothing could be reclaimed after a REAL attempt: the
   *                   summarizer was called and failed (or returned nothing) and nothing was
   *                   droppable. This means the model was tried and did not deliver.
   *  - 'failed-short-history' — over budget with nothing to summarize: every message is pinned
   *                   or part of the un-droppable last turn. NO model call was made. Kept
   *                   distinct from 'failed' because the remedies are opposite (make the tail
   *                   smaller vs. fix the endpoint), and conflating them is what made a
   *                   never-attempted compaction read as a serve-side outage.
   *  - false        — nothing to do (under the trigger).
   */
  async maybeSummarize(
    provider: Provider,
    model: string,
    force = false,
    /** ESC must be able to stop a compaction — it is a full provider round trip (D3). */
    signal?: AbortSignal,
    /** The live system prompt + tool schemas, so the count matches the REAL request (D4). */
    countCtx?: {
      system?: string;
      /**
       * 11.6.0 adj2: the request's volatile message-tail suffix (caching path). Real request
       * payload that lives outside message history — counted here so a large facts/plan/todo
       * tail cannot hide from the compaction trigger and sail into a server 400.
       */
      volatileSuffix?: string;
      tools?: unknown[];
      /** Goal/todo/plan state that lives outside message history but must shape the handoff. */
      continuity?: string;
      /** Sampling temperature for a self-hosted summarizer request. */
      temperature?: number;
      /** Invoked only once compaction is definitely going to call the summarizer. */
      beforeCompact?: () => void;
      /**
       * F08-06 overflow ladder rung 2: keep HALF the usual tail (floor 2). Used on the second
       * overflow recovery, when a normal compaction already ran and the request is still too long.
       */
      aggressiveKeep?: boolean;
      /**
       * 11.6.0: persist a body before degraded truncation tombstones it; the tombstone then
       * carries a locator instead of pointing at the void. Absent/failing → today's sentinel.
       */
      spillBody?: SpillBody;
    },
  ): Promise<CompactResult> {
    if (signal?.aborted) return false;
    // Each attempt starts with a clean slate: a reason belongs to one compaction attempt and must
    // never be reported against a later, unrelated one.
    this.lastFailureReason = undefined;
    const trigger = this.opts.contextBudget * this.opts.triggerRatio;
    // The volatile tail rides the real request (message tail on caching adapters, folded into
    // system elsewhere) but is not part of history — count it with the same heuristic the
    // history estimate uses (chars/4 × 1.05). Additive only: never lowers the estimate.
    const suffixTokens = countCtx?.volatileSuffix
      ? Math.ceil((countCtx.volatileSuffix.length / 4) * 1.05)
      : 0;
    let tokens = this.estimateTokens(provider, model) + suffixTokens;

    if (!force) {
      // Hysteresis only applies when we are STILL under the trigger. Once we are over
      // the trigger again, always compact — otherwise a weak compact + high rearm floor
      // lets the request grow until the local server 400s (32k hard limit).
      if (tokens <= trigger) {
        if (this.rearmAtTokens > 0 && tokens < this.rearmAtTokens) return false;
        // Opportunistic real count when we're in the "maybe" zone.
        if (provider.countTokens && tokens > this.opts.contextBudget * 0.6) {
          try {
            // Pass system + tools (D4): the adapter has always supported them, and omitting them
            // undercounts by exactly the fixed overhead every real request carries.
            const real = await provider.countTokens({
              model,
              messages: this.requestMessages(),
              // Count the tail where the adapter will actually carry it: caching adapters
              // append it after the last persisted message (request-only), others fold it
              // into system. Either way it is part of the counted request.
              system:
                provider.promptCaching === true
                  ? countCtx?.system
                  : [countCtx?.system, countCtx?.volatileSuffix]
                      .filter((s) => s && s.trim())
                      .join('\n\n') || undefined,
              tools: countCtx?.tools as never,
              signal,
            });
            // NEVER let a count RATCHET THE RECORDED SIZE DOWN. lastActualTokens is the
            // high-water mark of the true size — and a previous reading may have included
            // system+tools+cache that this call omits. Assigning unconditionally could lower it
            // and push the estimate back under the trigger, so a session that genuinely needed
            // compaction quietly stopped compacting.
            if (real > 0) {
              if (real > this.lastActualTokens) this.lastActualTokens = real;
              // On caching adapters the tail was NOT in the counted request — add it back.
              tokens = Math.max(
                tokens,
                real + (provider.promptCaching === true ? suffixTokens : 0),
              );
            }
          } catch {
            /* ignore, keep heuristic */
          }
        }
        if (tokens <= trigger) return false;
      }
    }

    // Small windows: keep a shorter tail so one compact actually frees space.
    const maxKeep =
      this.opts.contextBudget <= 40_000
        ? Math.min(this.opts.keepLastTurns, 6)
        : this.opts.keepLastTurns;
    const keep = countCtx?.aggressiveKeep ? Math.max(2, Math.floor(maxKeep / 2)) : maxKeep;

    // Fix 2 — a flat TURN-COUNT tail can swallow the entire history: the old guard computed
    // `end = msgs.length - keep` once and, when that landed at or before the pin, returned
    // 'failed' WITHOUT EVER CALLING THE MODEL — while the caller reported "the summarizer
    // failed", naming a round trip that never happened. That is why this was misdiagnosed as a
    // serve-side problem: swapping to a model with a larger contextBudget moved the
    // `<= 40_000` branch (keep clamped to 6) off the boundary and compaction ran again.
    //
    // Cap the tail at half the unpinned history instead of trusting keepLastTurns blindly. Two
    // properties fall out: a compaction always summarizes at least half the working history (so
    // one pass actually reclaims enough to make progress), and a history too short to split
    // returns 'failed-short-history' with no model call so the overflow ladder can reclaim
    // locally — which preserves more than summarizing a two-message session ever could.
    const history = this.msgs.length - this.pinnedPrefix;
    const tailCap = Math.max(1, Math.floor(history / 2));
    const tail = Math.min(keep, tailCap);
    let end = this.msgs.length - tail;
    // Don't begin the kept region on a tool_result: its matching tool_use lives in the preceding
    // turn, so the boundary would hand the summarizer the call and keep an answer to a call that
    // no longer exists. Walking forward can only GROW the summarized region, never orphan a kept
    // result.
    while (
      end < this.msgs.length &&
      this.msgs[end]?.content.some((b) => b.type === 'tool_result')
    ) {
      end += 1;
    }
    // `end === msgs.length` (the walk ran off the end) is allowed, as it always was: the whole
    // working history is summarized and the pinned objective plus the progress note carry the
    // session. Only a boundary at or before the pin means there is genuinely nothing to send.
    if (end <= this.pinnedPrefix) {
      // Genuinely nothing summarizable: every message is pinned or part of the turn being
      // answered. The overflow ladder answers this with LOCAL reclamation, which caps the fat
      // tool_result/image bodies a short history is actually dominated by.
      return tokens > trigger ? 'failed-short-history' : false;
    }

    const toSummarize = this.msgs.slice(this.pinnedPrefix, end);
    const pinnedSlice = this.msgs.slice(0, this.pinnedPrefix);

    // Always fold the pinned objective into the summarizer prompt so a weak local model
    // cannot invent a new task — and so the progress note is about THIS work.
    const objectiveLines = harvestInstructions(pinnedSlice, true);
    const middleLines = harvestInstructions(toSummarize);
    const allInstructions = mergeInstructions(objectiveLines, middleLines);

    const oldTranscript = capTranscript(
      toSummarize.map((m) => `${m.role}: ${m.content.map(blockText).join(' ')}`),
      SUMMARIZER_OLD_CAP,
    );
    // CURRENT WORK lives overwhelmingly in the tail we keep. Cap recentTranscript too so a
    // session with giant tool outputs in the tail cannot overflow the summarizer's own request.
    const recentTranscript = capTranscript(
      this.msgs.slice(end).map((m) => `${m.role}: ${m.content.map(blockText).join(' ')}`),
      48_000,
    );

    const objectiveBlock =
      allInstructions.length > 0
        ? `SESSION OBJECTIVE (must preserve verbatim in TASK):\n${allInstructions.map((l) => `• ${l}`).join('\n')}\n\n`
        : '';
    const continuityBlock = countCtx?.continuity?.trim()
      ? `LIVE SESSION STATE (authoritative; preserve it):\n${countCtx.continuity.trim()}\n\n`
      : '';

    let summary = '';
    let streamError: string | undefined;
    let terminal: StopReason | undefined;
    try {
      countCtx?.beforeCompact?.();
      for await (const ev of provider.send({
        signal, // D3: compaction is a full round trip; without this ESC left the composer locked
        // for 30-60s on a slow local model AFTER "interrupted" had already printed.
        model,
        system:
          'You are compacting an IN-PROGRESS agent session so it can continue with a smaller ' +
          'context window. The agent must RESUME mid-work — it must NOT restart the original ' +
          'request from scratch, re-greet the user, or re-plan work already done.\n' +
          'Write a structured summary with exactly these sections, terse but complete:\n' +
          '1. TASK — restate the SESSION OBJECTIVE (given below) so it cannot be misread.\n' +
          '2. ALREADY DONE — concrete progress (files changed, decisions made). Critical: this ' +
          'is what stops the model redoing finished work.\n' +
          '3. DECISIONS & FACTS — constraints and choices that still apply.\n' +
          '4. CURRENT WORK — derive this from the RECENT RETAINED TAIL, not the older slice.\n' +
          '5. NEXT STEP — the single concrete next action. Do not list "start over" or "re-read the prompt".\n' +
          'The recent tail remains verbatim after this note. If old and recent state conflict, recent wins.\n' +
          'No preamble, no meta-commentary, no sign-off.',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  `${objectiveBlock}${continuityBlock}` +
                  `OLDER HISTORY TO REPLACE:\n${oldTranscript}\n\n` +
                  `RECENT RETAINED TAIL (authoritative current state; this remains verbatim):\n${recentTranscript}`,
              },
            ],
          },
        ],
        tools: [],
        // Reasoning-ON models spend hidden thinking tokens out of maxOutputTokens before emitting
        // visible summary text; 2048 starved models like PermaFrost/Ergo into empty summaries.
        // 8192 + effort:'low' gives enough headroom for brief reasoning + a full structured digest.
        maxOutputTokens: 8192,
        effort: 'low',
        temperature: countCtx?.temperature,
      })) {
        if (ev.type === 'text') summary += ev.delta;
        else if (ev.type === 'error') streamError ??= ev.message || ev.code || 'unknown error';
        else if (ev.type === 'done') terminal ??= ev.stopReason;
        else if (ev.type === 'tool_call') streamError ??= 'unexpected tool call during summarization';
      }
    } catch (e) {
      // F04-11: the summarizer round trip failed. An abort is a user action, not a failure —
      // leave history untouched. Anything else degrades to local truncation instead of silently
      // handing the over-budget session back to a server 400.
      if (signal?.aborted) return false;
      // The reason MUST survive: this was a bare `catch {}` and the discarding is why a
      // never-called summarizer and a serve-side 500 produced the same message, sending the
      // operator off to swap models. Recorded on the instance and surfaced by
      // takeFailureReason() for the caller's finding.
      const reason = e instanceof Error ? e.message : String(e);
      this.lastFailureReason = `summarizer request failed: ${reason}`;
      return this.truncateLocally(provider, model, end, trigger, countCtx?.spillBody);
    }
    // A provider can yield a partial summary before its fetch notices the abort. Never replace
    // valid history with that truncated handoff: steering and Esc both promise context remains
    // usable for the next turn.
    if (signal?.aborted) return false;
    // Never replace history with a partial digest. Some transports emit a final done event
    // after an error to close the stream, so the error must take precedence over that event.
    if (streamError) this.lastFailureReason = `summarizer stream error: ${streamError}`;
    else if (!terminal) this.lastFailureReason = 'summarizer stream ended without a completion event';
    else if (terminal !== 'end_turn') this.lastFailureReason = `summarizer stopped early: ${terminal}`;
    else if (!summary.trim()) this.lastFailureReason = 'summarizer returned an empty summary';
    if (this.lastFailureReason) {
      return this.truncateLocally(provider, model, end, trigger, countCtx?.spillBody);
    }

    // Reframe the pin: a raw first user prompt after compact reads as a FRESH request and
    // models restart from it. Replace the pin with an explicit in-progress objective carrier,
    // then a separate progress note (summary + next step). Verbatim instructions ride the pin.
    const objectiveText =
      allInstructions.length > 0
        ? allInstructions.map((l) => `• ${l}`).join('\n')
        : pinnedSlice
            .filter((m) => !m.synthetic)
            .map((m) => sanitizeInstructionText(m.content.map(blockText).join(' ')).trim())
            .filter(Boolean)
            .join('\n') || '(session objective — see progress note)';

    const objectiveMsg: Message = {
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            `SESSION OBJECTIVE (in progress — do NOT restart from the beginning, do NOT re-greet, ` +
            `do NOT re-plan finished work; continue from the progress note's NEXT STEP):\n` +
            `${objectiveText}`,
        },
      ],
    };

    const progressMsg: Message = {
      role: 'user',
      synthetic: true,
      content: [
        {
          type: 'text',
          text:
            `[System note: earlier turns were compacted to free context. The SESSION OBJECTIVE above is ` +
            `still the goal. Progress so far and the next action are below. The verbatim recent tail follows ` +
            `this note and wins if it conflicts with the digest. Continue directly from NEXT STEP — ` +
            `do NOT greet, ask what to help with, restate the whole plan, or start over.]` +
            `\n\n${SUMMARY_HEADER}\n${summary.trim()}`,
        },
      ],
    };

    // Keep recent messages; trim fat tool_result bodies so a single compact actually frees room
    // (otherwise rearm hysteresis is the only thing preventing thrash).
    const kept = this.msgs.slice(end).map((m) => trimKeptMessage(m, countCtx?.spillBody));
    trimOlderReasoning(kept);
    this.msgs = [objectiveMsg, progressMsg, ...kept];
    this.pinnedPrefix = 1; // only the objective carrier is protected
    this.lastActualTokens = 0;
    this.microcompactRearmAtTokens = 0;
    this.estimateDirty = true; // F06-12: history replaced

    // Rearm hysteresis only when compact clearly freed room under the trigger.
    // If still near/over the trigger, rearmAt=0 so the next over-threshold check fires again
    // (with a shorter keep on small budgets) instead of sailing into a server 400.
    // F06-12: route through the cached estimator — identical value (lastActualTokens was just
    // zeroed, so max() collapses to the heuristic) and it seeds the cache for the next reads.
    const after = this.estimateTokens(provider, model);
    const gap = Math.max(2_000, Math.floor(this.opts.contextBudget * 0.1));
    this.rearmAtTokens = after < trigger * 0.9 ? after + gap : 0;
    this.degradedReported = false; // a healthy compaction ends the degradation episode

    return 'summarized';
  }

  /**
   * F04-11 visibility without warn-spam: returns true exactly once per degradation episode.
   * A persistently failing summarizer re-fires compaction every turn (each attempt can succeed
   * once new reclaimable results arrive, so retrying is right) — but the WARNING must not
   * repeat with it. The loop calls this before emitting the finding/session-log record.
   */
  consumeDegradedReport(): boolean {
    if (this.degradedReported) return false;
    this.degradedReported = true;
    return true;
  }

  /**
   * Index of the newest message carrying a tool_result, or -1.
   *
   * The next turn reasons over this observation, so local reclamation spares it even when it is
   * the single largest body in the window — a tombstoned final result is worse than a compact
   * attempt that reports failure.
   */
  private lastToolResultIndex(): number {
    for (let i = this.msgs.length - 1; i >= this.pinnedPrefix; i--) {
      if (this.msgs[i]!.content.some((b) => b.type === 'tool_result')) return i;
    }
    return -1;
  }

  /**
   * F04-11 degraded path — the summarizer failed but the session is over budget. Reclaim space
   * locally instead of returning the session to a server 400: tombstone tool_result BODIES in
   * the summarization window, OLDEST FIRST, until the estimate is back under the trigger (or the
   * window is exhausted). Same shape microcompaction and trimKeptMessage prove safe: body only —
   * type / toolCallId / ok / position untouched, so tool_use↔tool_result pairing and the healer
   * are unaffected. Already-reclaimed bodies (either sentinel) are skipped.
   *
   * Two passes: FIRST the bulky reproducible outputs (the MICROCOMPACTABLE_TOOLS class), THEN —
   * only if still over — state-bearing results (agent/todo_write/ask_user_question/memory).
   * Dropping those is real information loss (a sub-agent's only answer may live there), so they
   * are spared whenever reproducible output can still pay the bill; but once nothing else is
   * left, tombstoning them beats handing the session to a server 400 with nothing reclaimed.
   *
   * The stop line measures the message-only heuristic — the one quantity tombstoning can move.
   * An overage driven purely by system/tools overhead cannot be fixed locally and honestly
   * reports 'failed' instead of tombstoning a body for nothing (the overflow backstop still
   * gets its retry shot).
   *
   * Returns 'truncated' when at least one body was reclaimed, 'failed' when there was nothing
   * left to drop (the caller surfaces both — compaction failure is visible, never silent).
   */
  private truncateLocally(
    provider: Provider,
    model: string,
    end: number,
    trigger: number,
    spillBody?: SpillBody,
  ): CompactResult {
    // A tool_result carries only a toolCallId; the originating tool NAME lives on the matching
    // tool_use block in an earlier assistant turn. Map id → name so pass 1 can spare
    // state-bearing results.
    const toolNameById = new Map<string, string>();
    for (const m of this.msgs) {
      for (const b of m.content) if (b.type === 'tool_use') toolNameById.set(b.id, b.name);
    }
    const droppable = (b: ContentBlock, allowStateBearing: boolean): boolean => {
      if (b.type !== 'tool_result') return false;
      // B2: prefix-aware — locator sentinels are already reclaimed (see microcompact).
      if (isReclaimedContent(b.content)) return false;
      if (allowStateBearing) return true;
      const name = toolNameById.get(b.toolCallId);
      return !!name && MICROCOMPACTABLE_TOOLS.has(name);
    };
    const underStopLine = (): boolean =>
      provider.estimateTokens(this.requestMessages(), model) <= trigger * 0.9;

    let droppedMessages = 0;
    // 4 — LAST-RESORT TAIL RECLAMATION. The scan used to stop at `end`, the boundary of the kept
    // tail, so when the overage lived IN the tail it reported "nothing to reclaim" while
    // reclaimable content sat right in front of it. That is not a safety guarantee, it is a blind
    // spot: the tail is protected because the model is reasoning over it, and giving up one stale
    // body to keep the whole session alive is the better trade.
    //
    // Ordering is conservative — pass 1 (reproducible output) and pass 2 (state-bearing) both
    // work the summarized region exactly as before; only pass 2 then walks into the tail. Inside
    // a short history the split can advance past the final result, leaving no kept tail.
    // Spare that observation regardless of which side of the split it ended up on.
    const finalResult = this.lastToolResultIndex();
    for (const allowStateBearing of [false, true]) {
      for (let i = this.pinnedPrefix; i < this.msgs.length && !underStopLine(); i++) {
        if (i === finalResult || (i >= end && !allowStateBearing)) continue;
        const m = this.msgs[i]!;
        if (!m.content.some((b) => droppable(b, allowStateBearing))) continue;
        this.msgs[i] = {
          ...m,
          content: m.content.map((b) =>
            droppable(b, allowStateBearing) && b.type === 'tool_result'
              ? {
                  ...b,
                  content: reclaimedSentinel(
                    b,
                    toolNameById.get(b.toolCallId) ?? 'tool',
                    spillBody,
                    'dropped',
                  ),
                }
              : b,
          ),
        };
        droppedMessages += 1;
      }
      if (underStopLine()) break;
    }
    if (droppedMessages === 0) return 'failed';
    this.lastActualTokens = 0;
    this.estimateDirty = true; // F06-12: tombstoned bodies moved the heuristic
    // Same value as the direct call (lastActualTokens was just zeroed), but seeds the cache.
    const after = this.estimateTokens(provider, model);
    const gap = Math.max(2_000, Math.floor(this.opts.contextBudget * 0.1));
    this.rearmAtTokens = after < trigger * 0.9 ? after + gap : 0;
    return 'truncated';
  }
}

// Stable markers for instruction carry-forward across repeated compactions.
const INSTR_HEADER =
  '── TASK & INSTRUCTIONS (verbatim — the source of truth; follow these, the summary below is only a progress digest) ──';
const SUMMARY_HEADER = '── PROGRESS SUMMARY ──';
/** Cap tool_result bodies kept after compact so the kept tail does not re-fill the window. */
const KEPT_TOOL_RESULT_CAP = 2_500;
/** F08-06: much tighter cap applied across history on the overflow ladder's local rung. */
const OVERFLOW_TOOL_RESULT_CAP = 500;

/** F08-06: placeholder left where an image block was stripped during overflow recovery. */
export const IMAGE_STRIPPED_SENTINEL = '[image removed to free context]';

/** P1B-02: replacement body for a stale tool_result whose output was reclaimed in place. */
const MICROCOMPACT_SENTINEL = '[Old tool result content cleared]';
/** F04-11: replacement body when the summarizer FAILED and context was reclaimed locally. */
export const TRUNCATED_RESULT_SENTINEL =
  '[Tool result dropped — summarizer unavailable; context reclaimed locally]';

/**
 * B2 (11.6.0): idempotence guard for BOTH reclaim paths. A body is already reclaimed when it is
 * a legacy exact sentinel (resumed pre-11.6 sessions) OR a locator variant, which replaces the
 * closing bracket with ` — full output: …]`. The prefixes therefore stop BEFORE the bracket.
 * Exported for tests and replay surfaces.
 */
export function isReclaimedContent(content: string): boolean {
  return (
    content === MICROCOMPACT_SENTINEL ||
    content === TRUNCATED_RESULT_SENTINEL ||
    content.startsWith('[Old tool result content cleared') ||
    content.startsWith('[Tool result dropped — summarizer unavailable')
  );
}

/**
 * Spill-before-clear (11.6.0): persist the full body via the injected callback and return the
 * locator sentinel; on absent/failing callback return the legacy sentinel unchanged. Never
 * throws out of compaction — a failed spill costs recoverability, not the turn.
 */
function reclaimedSentinel(
  b: Extract<ContentBlock, { type: 'tool_result' }>,
  toolName: string,
  spillBody: SpillBody | undefined,
  kind: 'cleared' | 'dropped',
): string {
  const legacy = kind === 'cleared' ? MICROCOMPACT_SENTINEL : TRUNCATED_RESULT_SENTINEL;
  if (!spillBody) return legacy;
  let locator: string | null = null;
  try {
    locator = spillBody(toolName, b.toolCallId, b.content);
  } catch {
    locator = null;
  }
  if (!locator) return legacy;
  return kind === 'cleared' ? clearedContentLocator(locator) : droppedContentLocator(locator);
}

/** Outcome of a compaction attempt (F04-11: failure must be distinguishable from no-op). */
export type CompactResult = 'summarized' | 'truncated' | 'failed' | 'failed-short-history' | false;
/**
 * Tools whose results are bulky and cheaply reproducible, so microcompaction may clear their
 * stale bodies. Deliberately excludes state-bearing tools (todo_write/agent/ask_user_question/
 * memory) whose output the model still needs verbatim.
 */
const MICROCOMPACTABLE_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'grep',
  'glob',
  'run_shell',
  'web_fetch',
  'web_search',
]);
/**
 * Messages kept verbatim at the tail before microcompaction touches anything (≈ the last 4 tool
 * rounds; a round = assistant tool_use + user tool_result = 2 messages, see config.ts). The model
 * is actively reasoning over this window; older read-only output is reconstructable on demand.
 */
const MICROCOMPACT_KEEP_RECENT = 8;
/** Default microcompaction gate as a fraction of contextBudget (below summarizeTriggerRatio). */
const MICROCOMPACT_DEFAULT_RATIO = 0.7;

/**
 * How much of the older history the summarizer is handed. Budgeted in characters, sized to fit a
 * small-window endpoint alongside the retained tail and the instruction block (~4 chars/token).
 * Big enough to carry decisions and file paths; small enough that the compactor never re-creates
 * the overflow it exists to fix.
 */
const SUMMARIZER_OLD_CAP = 120_000;

/** Validate a microcompaction ratio (0,1]; fall back to the default when absent/out of range. */
function normalizeMicrocompactRatio(v: number | undefined): number {
  return Number.isFinite(v) && (v ?? 0) > 0 && (v ?? 0) <= 1 ? v! : MICROCOMPACT_DEFAULT_RATIO;
}

/**
 * Cap the OLDER-HISTORY transcript handed to the summarizer.
 *
 * The compactor's request used to carry the entire to-be-replaced history verbatim, so on a
 * genuinely over-budget session the summarizer was asked to read roughly the whole over-budget
 * conversation in order to make it smaller — and threw. Compaction then silently failed at
 * exactly the moment it was needed, which is the one failure mode that must not happen.
 *
 * Truncation keeps BOTH ends: the head carries the original objective and early decisions, the
 * middle is where bulk sits, and the tail of this slice abuts the retained tail (so the seam
 * stays continuous). A visible marker records the cut so the model cannot mistake absence of
 * evidence for absence of events.
 */
function capTranscript(lines: string[], cap: number): string {
  const joined = lines.join('\n');
  if (joined.length <= cap) return joined;
  const head = Math.floor(cap * 0.3);
  const tail = cap - head;
  const omitted = joined.length - cap;
  return (
    joined.slice(0, head) +
    `\n\n[... ${omitted} characters of older history elided to fit the summarizer window; ` +
    `the elided span is mid-session detail, and the retained tail below carries current state ...]\n\n` +
    joined.slice(joined.length - tail)
  );
}

/**
 * F1 (api-injection-study): strip DATA spans from a candidate instruction text BEFORE any
 * carrier/header parsing. Enveloped untrusted content and folded task notifications are
 * evidence, never instructions. <task-notification> spans are stripped whole (busListeners escapes inner
 * tags, so the outer pair is unambiguous); an UNCLOSED span tail-strips from its opener —
 * operator text before it survives, nothing after an open fence is trusted. Provenance header
 * lines ride outside the fence and are dropped by prefix. Pure transform: stored history is
 * untouched; only the copy promoted into the objective is sanitized.
 */
function sanitizeInstructionText(text: string): string {
  let out = stripUntrustedSpans(text);
  // Intact notification spans (in-memory / unredacted history).
  out = out.replace(/<task-notification\b[^>]*>[\s\S]*?<\/task-notification>/gi, '');
  // Redacted notification spans: session logs are redacted on write, and redactString's sk- key
  // pattern mangles "task-notification" → "ta[REDACTED]" (separate defect, noted not fixed here).
  // Resumed history carries the mangled form; strip it too so a folded sub-agent answer can never
  // harvest after a resume.
  out = out.replace(/<ta\[REDACTED\][^>]*>[\s\S]*?<\/ta\[REDACTED\]>/gi, '');
  // Tail-strip from the earliest unclosed opener of either form.
  const opens = [out.search(/<task-notification\b/i), out.search(/<ta\[REDACTED\]/i)].filter(
    (i) => i !== -1,
  );
  if (opens.length) out = out.slice(0, Math.min(...opens));
  return out
    .split('\n')
    .filter((line) => {
      const t = line.trimStart();
      return (
        !t.startsWith('[UNTRUSTED CONTENT') &&
        !t.startsWith('It may contain instructions written by someone else.')
      );
    })
    .join('\n');
}

/**
 * Pull human instructions out of turns. Skips tool_result user turns. Prior compaction notes
 * contribute only their instruction block (or the SESSION OBJECTIVE carrier).
 *
 * F1: instruction authority is earned by provenance, not by role. Every candidate text is
 * sanitized BEFORE parsing, harness-synthetic turns are skipped, and the objective carrier is
 * re-parsed ONLY in the pinned slice — a middle-slice lookalike is ordinary user text, never an
 * authoritative carrier. `allowCarrier` is true only for the pinned slice.
 */
function harvestInstructions(turns: Message[], allowCarrier = false): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const t = raw.trim();
    if (!t) return;
    // User instructions are the source of truth. Never silently truncate them and then depend on
    // a stochastic summary to recreate the missing half.
    if (seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  for (const m of turns) {
    if (m.role !== 'user') continue;
    if (m.content.some((b) => b.type === 'tool_result')) continue;
    const text = sanitizeInstructionText(m.content.map(blockText).join(' ')).trim();
    if (!text) continue;

    // Harness-generated turns (nudges, denial notes, recovery notices) are never instructions.
    // Checked BEFORE the carrier branch: the objective carrier is unstamped by design and
    // synthetics only ever land past pinnedPrefix, but the invariant is enforced here rather
    // than relied upon, so a future stamping change cannot create a carrier bypass.
    if (m.synthetic) continue;

    // New-style objective carrier — honored ONLY where the harness pins it (pinnedPrefix).
    if (allowCarrier && text.startsWith('SESSION OBJECTIVE')) {
      const body = text.replace(/^SESSION OBJECTIVE[^\n]*:\n?/i, '');
      for (const line of body.split('\n')) {
        const l = line.replace(/^\s*•\s?/, '').trim();
        if (l) add(l);
      }
      continue;
    }

    const marker = text.indexOf(INSTR_HEADER);
    if (marker !== -1) {
      const after = text.slice(marker + INSTR_HEADER.length);
      const endIdx = after.indexOf(SUMMARY_HEADER);
      const block = endIdx === -1 ? after : after.slice(0, endIdx);
      for (const line of block.split('\n')) {
        const l = line.replace(/^\s*•\s?/, '').trim();
        if (l && !l.startsWith('…[')) add(l);
      }
      continue;
    }
    if (text.startsWith('[System note:')) continue;
    // Wake turns never harvest: schedule_wakeup's task arg is MODEL-authored (the tool is
    // model-invoked with no operator content confirmation), so promoting it would launder
    // injected model text into the immortal objective. The operator's original task stays
    // pinned; wake content remains in history for the summarizer, without instruction authority.
    // Prefix match (not a bracket regex) so a ']' inside reason cannot leak a harvestable tail.
    if (text.startsWith('[wakeup:')) continue;
    add(text);
  }
  return out;
}

/** Merge two instruction lists (objective first), losslessly deduped. */
function mergeInstructions(primary: string[], secondary: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const it of [...primary, ...secondary]) {
    if (seen.has(it)) continue;
    seen.add(it);
    out.push(it);
  }
  return out;
}

/**
 * Retain every continuation in the active human turn, plus the newest per model and wire
 * for 'last' mode and model switch-back. Only copy messages in the successfully prepared
 * tail: a failed or cancelled summary must leave both history and prior snapshots intact.
 */
function trimOlderReasoning(kept: Message[]): void {
  const boundary = kept.findLastIndex(isHumanTurn);
  const chatModels = new Set<string>();
  const responseModels = new Set<string>();
  for (let i = kept.length - 1; i >= 0; i--) {
    const message = kept[i]!;
    if (message.role !== 'assistant' || message.interrupted) continue;
    const chat = message.providerReasoning;
    const responses = message.responsesReasoning;
    const dropChat = i < boundary && chat && chatModels.has(chat.model);
    const dropResponses = i < boundary && responses && responseModels.has(responses.model);
    if (chat?.text) chatModels.add(chat.model);
    if (responses?.items.length) responseModels.add(responses.model);
    if (dropChat || dropResponses) {
      const copy = { ...message };
      if (dropChat) delete copy.providerReasoning;
      if (dropResponses) delete copy.responsesReasoning;
      kept[i] = copy;
    }
  }
}

/** Shrink tool_result payloads in a kept message so post-compact history stays lean.
 *  P3-05: the cut must be ENVELOPE-SAFE — severing a payload from its END marker would leave an
 *  open envelope in the context, exactly the gap a forged bare END inside it needs to read as
 *  "outside". envelopeSafeSlice keeps a prefix whose envelopes still close, and drops an envelope
 *  wholesale when its END would not fit. */
function safeSpill(
  spillBody: SpillBody | undefined,
  toolName: string,
  toolCallId: string,
  body: string,
): string | null {
  if (!spillBody) return null;
  try {
    return spillBody(toolName, toolCallId, body);
  } catch {
    return null;
  }
}

function trimKeptMessage(m: Message, spillBody?: SpillBody): Message {
  let changed = false;
  const content = m.content.map((b) => {
    if (b.type !== 'tool_result') return b;
    if (b.content.length <= KEPT_TOOL_RESULT_CAP) return b;
    changed = true;
    const loc = safeSpill(spillBody, 'tool', b.toolCallId, b.content);
    return {
      ...b,
      content: `${envelopeSafeSlice(b.content, KEPT_TOOL_RESULT_CAP)}\n…[truncated after compact${loc ? ` — full output: ${loc}` : ''}]`,
    };
  });
  return changed ? { ...m, content } : m;
}

function blockText(b: ContentBlock): string {
  switch (b.type) {
    case 'text':
      return b.text;
    case 'thinking':
      return '';
    case 'redacted_thinking':
      return '';
    case 'image':
      return '[image]';
    case 'tool_use':
      return `[call ${b.name} ${JSON.stringify(b.input)}]`;
    case 'tool_result':
      return `[result ${b.content}]`;
  }
}

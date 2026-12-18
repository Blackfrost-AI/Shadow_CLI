import type { ProviderEvent } from './provider.js';

export interface LoopTrip {
  channel: 'thinking' | 'text' | 'tool_args';
  reason: string;
}

const TAIL_WINDOW = 8_192;
const CHECK_STRIDE = 256;
const PARAGRAPH_CHECK_STRIDE = 128;
const MIN_MATCHING_PARAGRAPHS = 8;
const MIN_PARAGRAPH_LENGTH = 48;
const ANCHOR_LEN = 24;
const MIN_PERIOD = 24;
const MAX_PERIOD = 1_200;
const MIN_REPEATS = 6;
const MIN_PERIODIC_SPAN = 960;
// Interleaved calls each need a tail, but never keep an unbounded set of model-generated IDs.
const MAX_TRACKED_TOOL_CALLS = 32;

/** Decorative separators (ASCII rules, markdown table dividers, indentation) are never loops. */
function isDecorativeUnit(unit: string): boolean {
  const compact = unit.replace(/[\s\-_=~*#|+.`]/g, '');
  return compact.length === 0;
}

/** Detect an uninterrupted run of the same character (e.g. runaway `\\\\\` JSON escapes). */
function detectCharRunaway(tail: string, channel: LoopTrip['channel']): string | null {
  const limit = channel === 'tool_args' ? 512 : channel === 'thinking' ? 1_024 : 2_048;
  if (tail.length < limit) return null;
  const last = tail[tail.length - 1]!;
  // Whitespace padding in wide ASCII tables/charts is benign in text; backslashes/quotes in tool JSON are not.
  if (channel === 'text' && (last === ' ' || last === '-' || last === '=' || last === '_')) return null;
  let count = 1;
  for (let i = tail.length - 2; i >= 0 && count < limit; i--) {
    if (tail[i] === last) count++;
    else break;
  }
  if (count >= limit) {
    const shown = last === '\n' ? '\\n' : last === '\t' ? '\\t' : last;
    return `detected ${count}+ repeated '${shown}' characters in ${channel} stream`;
  }
  return null;
}

/** Detect exact periodic repetition of a 24–1200 char span repeating >= 6 consecutive times. */
function detectPeriodicBlock(tail: string, channel: LoopTrip['channel']): string | null {
  if (tail.length < MIN_PERIODIC_SPAN) return null;
  const anchor = tail.slice(tail.length - ANCHOR_LEN);
  let searchFrom = tail.length - ANCHOR_LEN - 1;
  let checked = 0;
  while (searchFrom >= 0 && checked < 24) {
    const prev = tail.lastIndexOf(anchor, searchFrom);
    if (prev === -1) break;
    const period = tail.length - ANCHOR_LEN - prev;
    if (period > MAX_PERIOD) break;
    if (period >= MIN_PERIOD) {
      checked++;
      const unit = tail.slice(tail.length - period);
      if (!isDecorativeUnit(unit)) {
        const neededCopies = Math.max(MIN_REPEATS, Math.ceil(MIN_PERIODIC_SPAN / period));
        const span = neededCopies * period;
        if (tail.length >= span) {
          let allMatch = true;
          for (let k = 2; k <= neededCopies; k++) {
            const start = tail.length - k * period;
            if (tail.slice(start, start + period) !== unit) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            return `detected repeating ${period}-char block (${neededCopies}x consecutive) in ${channel} stream`;
          }
        }
      }
    }
    searchFrom = prev - 1;
  }
  return null;
}

// A short opening interjection can change even when the thought stays the same.
const LEAD_IN = /^(?:(?:now|okay|ok|good|great|right|well|so|yes|alright|then|finally)(?:[,.!?]| [—–])? ){1,2}/i;

function detectThinkingParagraphLoop(tail: string): string | null {
  if (tail.length < MIN_MATCHING_PARAGRAPHS * MIN_PARAGRAPH_LENGTH || !tail.includes('\n')) return null;
  // An excerpt of prose inside a code block can be deliberately repetitive.
  if (/(?:^|\n) {0,3}(?:```|~~~)/.test(tail)) return null;
  const paragraphs = tail.split(/\r?\n(?:[ \t]*\r?\n)+/);
  // At a stride boundary the newest paragraph is often still arriving.
  if (!/[.!?]\s*$/.test(paragraphs.at(-1)!)) paragraphs.pop();
  if (paragraphs.length < MIN_MATCHING_PARAGRAPHS) return null;
  const recent = paragraphs.slice(-10);
  const groups = new Map<string, { count: number; originals: Set<string>; cores: Set<string> }>();
  for (const paragraph of recent) {
    // Single-line prose only. Reject lists, indentation and code syntax.
    if (paragraph.length > 240 || !/^\p{L}[\p{L}\p{M}\p{N} ,.!?'’—–-]+[.!?] *$/u.test(paragraph)) continue;
    const original = paragraph.trim();
    const core = original.replace(/ +/g, ' ').replace(LEAD_IN, '').toLowerCase();
    if (core.length < MIN_PARAGRAPH_LENGTH) continue;
    const words = core.split(' ');
    if (words.length < 8) continue;
    // Group by both ends without comparing all paragraph pairs. Preserve every
    // number-bearing token, even in the middle, so changes like Q3 → Q4 count.
    const numbers = words.filter((word) => /\p{N}/u.test(word));
    const key = [...words.slice(0, 4), ...words.slice(-3), ...numbers].join(' ');
    const group = groups.get(key) ?? { count: 0, originals: new Set<string>(), cores: new Set<string>() };
    group.count++;
    group.originals.add(original);
    group.cores.add(core);
    groups.set(key, group);
  }
  for (const { count, originals, cores } of groups.values()) {
    // A few alternating phrasings are common in loops. Require exact repeats
    // as well so a series of distinct progress reports can continue.
    if (count >= MIN_MATCHING_PARAGRAPHS && count - originals.size >= 3 && cores.size <= 4) {
      return `detected reasoning loop (${count} near-identical paragraphs in the last ${recent.length})`;
    }
  }
  return null;
}

/** Detect oscillating hesitation loops inside `<think>` where 2–4 near-identical phrases repeat. */
function detectThinkingHesitationLoop(tail: string): string | null {
  if (tail.length < 2_400) return null;
  const rawSentences = tail.split(/[\n.!?]+/);
  const normalized: string[] = [];
  for (let i = rawSentences.length - 1; i >= 0 && normalized.length < 48; i--) {
    const clean = rawSentences[i]!.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (clean.length >= 18) normalized.push(clean);
  }
  if (normalized.length < 24) return null;
  const counts = new Map<string, number>();
  let maxCount = 0;
  for (const s of normalized) {
    const next = (counts.get(s) ?? 0) + 1;
    counts.set(s, next);
    if (next > maxCount) maxCount = next;
  }
  if (maxCount >= 12) {
    return `detected runaway reasoning loop (same thought repeated ${maxCount}x in last ${normalized.length} steps)`;
  }
  if (normalized.length >= 40 && counts.size / normalized.length <= 0.15) {
    return `detected low-entropy reasoning loop (${counts.size} distinct thoughts across ${normalized.length} steps)`;
  }
  return null;
}

/**
 * Stateful, O(1)-amortized in-stream repetition detector. Feed ProviderEvents as they arrive;
 * returns a LoopTrip the moment runaway token/reasoning/tool-arg repetition is confirmed so the
 * transport can abort the in-flight HTTP request immediately instead of burning GPU tokens.
 */
export class StreamLoopBreaker {
  private thinking = '';
  private thinkingSinceCheck = 0;
  private paragraphSinceCheck = 0;
  private text = '';
  private textSinceCheck = 0;
  private readonly toolArgs = new Map<string, { tail: string; sinceCheck: number }>();

  observe(ev: ProviderEvent): LoopTrip | null {
    if (ev.type === 'thinking' && ev.delta) {
      this.thinking = appendWindow(this.thinking, ev.delta);
      this.thinkingSinceCheck += ev.delta.length;
      if (this.thinkingSinceCheck >= CHECK_STRIDE) {
        this.thinkingSinceCheck = 0;
        const reason =
          detectCharRunaway(this.thinking, 'thinking') ??
          detectPeriodicBlock(this.thinking, 'thinking') ??
          detectThinkingHesitationLoop(this.thinking);
        if (reason) return { channel: 'thinking', reason };
      }
      this.paragraphSinceCheck += ev.delta.length;
      if (this.paragraphSinceCheck >= PARAGRAPH_CHECK_STRIDE) {
        this.paragraphSinceCheck %= PARAGRAPH_CHECK_STRIDE;
        const reason = detectThinkingParagraphLoop(this.thinking);
        if (reason) return { channel: 'thinking', reason };
      }
      return null;
    }
    if (ev.type === 'text' && ev.delta) {
      this.text = appendWindow(this.text, ev.delta);
      this.textSinceCheck += ev.delta.length;
      if (this.textSinceCheck >= CHECK_STRIDE) {
        this.textSinceCheck = 0;
        const reason =
          detectCharRunaway(this.text, 'text') ??
          detectPeriodicBlock(this.text, 'text');
        if (reason) return { channel: 'text', reason };
      }
      return null;
    }
    if (ev.type === 'tool_call') {
      this.toolArgs.delete(ev.call.id);
    } else if (ev.type === 'tool_call_partial' && ev.jsonDelta) {
      const state = this.toolArgs.get(ev.id) ?? { tail: '', sinceCheck: 0 };
      // Refresh the active call's position so lengthy parallel calls survive short-lived ones.
      this.toolArgs.delete(ev.id);
      if (this.toolArgs.size >= MAX_TRACKED_TOOL_CALLS) {
        const oldest = this.toolArgs.keys().next().value;
        if (oldest !== undefined) this.toolArgs.delete(oldest);
      }
      this.toolArgs.set(ev.id, state);
      state.tail = appendWindow(state.tail, ev.jsonDelta);
      state.sinceCheck += ev.jsonDelta.length;
      if (state.sinceCheck >= CHECK_STRIDE) {
        state.sinceCheck = 0;
        const reason =
          detectCharRunaway(state.tail, 'tool_args') ??
          detectPeriodicBlock(state.tail, 'tool_args');
        if (reason) return { channel: 'tool_args', reason };
      }
      return null;
    }
    return null;
  }
}

function appendWindow(buf: string, delta: string): string {
  const next = buf + delta;
  return next.length > TAIL_WINDOW ? next.slice(next.length - TAIL_WINDOW) : next;
}

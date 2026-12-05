import type { ProviderEvent } from './provider.js';

export interface LoopTrip {
  channel: 'thinking' | 'text' | 'tool_args';
  reason: string;
}

const TAIL_WINDOW = 8_192;
const CHECK_STRIDE = 256;
const ANCHOR_LEN = 24;
const MIN_PERIOD = 24;
const MAX_PERIOD = 1_200;
const MIN_REPEATS = 6;
const MIN_PERIODIC_SPAN = 960;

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
  private text = '';
  private textSinceCheck = 0;
  private toolArgs = '';
  private toolArgsSinceCheck = 0;
  private activeToolId = '';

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
    if (ev.type === 'tool_call_partial' && ev.jsonDelta) {
      if (ev.id && ev.id !== this.activeToolId) {
        this.activeToolId = ev.id;
        this.toolArgs = '';
        this.toolArgsSinceCheck = 0;
      }
      this.toolArgs = appendWindow(this.toolArgs, ev.jsonDelta);
      this.toolArgsSinceCheck += ev.jsonDelta.length;
      if (this.toolArgsSinceCheck >= CHECK_STRIDE) {
        this.toolArgsSinceCheck = 0;
        const reason =
          detectCharRunaway(this.toolArgs, 'tool_args') ??
          detectPeriodicBlock(this.toolArgs, 'tool_args');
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

/**
 * WP-03 — auto-review approver.
 *
 * A separate, tool-less reviewer call that decides a pending approval: APPROVE | DENY | ASK with a
 * one-line reason. It is advisory to the loop: a `deny` rule can never be overridden by a review,
 * and denial limits (3 consecutive, or 10 in the last 50) demote the verdict to ASK so a stuck
 * reviewer degrades to the human gate instead of silently approving everything.
 */
import type { Provider } from '../provider/provider.js';

export type AutoReviewVerdict = 'approve' | 'deny' | 'ask';

export interface AutoReviewResult {
  verdict: AutoReviewVerdict;
  reason: string;
}

export interface AutoReviewRequest {
  tool: string;
  risk: string;
  preview: string;
}

const MAX_CONSECUTIVE_DENIES = 3;
const MAX_DENIES_IN_WINDOW = 10;
const DENY_WINDOW = 50;

/** Tracks denial limits for an auto-reviewer (one per session). */
export class AutoReviewLimits {
  private recent: boolean[] = [];
  private consecutive = 0;

  record(verdict: AutoReviewVerdict): void {
    if (verdict === 'approve') {
      this.consecutive = 0;
      this.recent.push(false);
    } else if (verdict === 'deny') {
      this.consecutive += 1;
      this.recent.push(true);
    } else {
      this.consecutive = 0;
      this.recent.push(false);
    }
    if (this.recent.length > DENY_WINDOW) this.recent.splice(0, this.recent.length - DENY_WINDOW);
  }

  /** When the reviewer has denied too often lately, stop trusting its verdicts: demote to ask. */
  saturated(): boolean {
    if (this.consecutive >= MAX_CONSECUTIVE_DENIES) return true;
    const denials = this.recent.filter(Boolean).length;
    return denials >= MAX_DENIES_IN_WINDOW;
  }
}

function parseReview(text: string): AutoReviewResult | null {
  const m = /^\s*(APPROVE|DENY|ASK)\s*\|\s*(.+)$/im.exec(text.trim());
  if (!m) return null;
  const v = m[1]!.toLowerCase() as AutoReviewVerdict;
  const reason = m[2]!.trim().slice(0, 200).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return { verdict: v, reason };
}

/**
 * Ask a separate, tool-less reviewer call for a verdict on a pending approval.
 * Never throws; any failure yields { verdict: 'ask' } so the human gate decides.
 */
export async function autoReview(
  req: AutoReviewRequest,
  provider: Provider,
  model: string,
  signal?: AbortSignal,
  limits?: AutoReviewLimits,
): Promise<AutoReviewResult> {
  const prompt = `You are a permission reviewer for Shadow, an autonomous coding agent.
Decide whether this tool call should run. Be conservative: approve only routine, scoped work.
Tool: ${req.tool}
Risk: ${req.risk}
Preview:
${req.preview.slice(0, 4000)}
Respond with exactly one line: APPROVE | short reason, DENY | short reason, or ASK | short reason.`;
  let text = '';
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  const combined = signal ? AbortSignal.any([ac.signal, signal]) : ac.signal;
  try {
    for await (const ev of provider.send({
      model,
      system: 'You are a strict permission reviewer. Output only the one-line verdict.',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      tools: [],
      maxOutputTokens: 48,
      signal: combined,
    })) {
      if (combined.aborted) break;
      if (ev.type === 'text') text += ev.delta;
      if (ev.type === 'done') break;
    }
  } catch {
    return { verdict: 'ask', reason: 'auto-review unavailable' };
  } finally {
    clearTimeout(timer);
  }
  const parsed = parseReview(text);
  if (!parsed) return { verdict: 'ask', reason: 'auto-review returned no parseable verdict' };
  if (limits) {
    const wasSaturated = limits.saturated();
    limits.record(parsed.verdict);
    if (wasSaturated && parsed.verdict !== 'ask') {
      return { verdict: 'ask', reason: `auto-review: ${parsed.reason} (limits saturated — human decides)` };
    }
  }
  return parsed;
}

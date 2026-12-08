// src/app/activity.ts — the activity sub-window.
//
// The transcript folds a burst of tool calls into one row (`Ran 20 commands · ✗1 failed`). This is
// where you go to see what was actually in it: a scrollable document of every call, with the full
// command and its output.
//
// It is a plain scrollable Component rather than a list-plus-pane, because the thing you are
// looking for is usually output — a stack trace, a diff, an exit code — and a two-pane layout
// spends half the width on an index you can already infer from the order.

import type { Component, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui';
import { isKeyRelease, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';

import { C } from '../tui/theme.js';
import { groupKind } from '../tui/toolDisplay.js';
import { takeByWidth } from '../util/width.js';
import { style } from './ansi.js';
import { panelRows } from './panel.js';
import { isKeyChar } from './overlayInput.js';

/** One tool call, as the panel needs it. */
export interface ToolDetail {
  /** 1-based position in the session — the number shown beside the call. */
  n: number;
  /** The turn the call happened in — the panel groups by this with 8.7-style summaries. */
  turn: number;
  name: string;
  arg?: string;
  ok: boolean;
  durationMs: number;
  summary: string;
  /** The call's input JSON (capped), from 8.7's toolDetail shape. */
  inputJson?: string;
  /** stdout / diff / answer body, already capped at commit time. */
  body?: string[];
  meta?: string;
}

/** Per-turn summary, the activityLabel shape: counts by the display classifier. */
export function turnSummary(counts: { command: number; read: number; search: number; edit: number; other: number }): string {
  const parts: string[] = [];
  if (counts.command) parts.push(`${counts.command} command${counts.command === 1 ? '' : 's'}`);
  if (counts.edit) parts.push(`${counts.edit} edit${counts.edit === 1 ? '' : 's'}`);
  if (counts.read) parts.push(`${counts.read} file read${counts.read === 1 ? '' : 's'}`);
  if (counts.search) parts.push(`${counts.search} search${counts.search === 1 ? '' : 'es'}`);
  const other = counts.other;
  if (other) parts.push(`${other} other action${other === 1 ? '' : 's'}`);
  return parts.length ? parts.join(', ') : 'thinking only';
}

const MAX_BODY_LINES = 200;

/** Cap a captured body so the panel can never hold a multi-megabyte dump. */
export function capBody(raw: string[]): string[] {
  if (raw.length <= MAX_BODY_LINES) return raw;
  const omitted = raw.length - MAX_BODY_LINES;
  return [`… ${omitted} earlier lines omitted …`, ...raw.slice(-MAX_BODY_LINES)];
}

export class ActivityPanel implements Component {
  private offset = 0;
  private cachedWidth = -1;
  private cachedDoc: string[] | null = null;
  private pendingFocusN: number | undefined;

  constructor(
    private details: ToolDetail[],
    private onClose: () => void,
    private getRows: () => number,
    focusN?: number,
  ) {
    this.pendingFocusN = focusN;
  }

  invalidate(): void {
    this.cachedDoc = null;
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    const page = Math.max(1, this.viewportRows() - 2);
    const last = Math.max(0, this.doc().length - this.viewportRows());
    if (matchesKey(data, 'escape') || isKeyChar(data, 'q')) {
      this.onClose();
      return;
    }
    if (matchesKey(data, 'up') || isKeyChar(data, 'k')) {
      this.offset = Math.max(0, this.offset - 1);
      return;
    }
    if (matchesKey(data, 'down') || isKeyChar(data, 'j')) {
      this.offset = Math.min(last, this.offset + 1);
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.offset = Math.max(0, this.offset - page);
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.offset = Math.min(last, this.offset + page);
      return;
    }
    if (isKeyChar(data, 'g') || matchesKey(data, 'home')) {
      this.offset = 0;
      return;
    }
    if (isKeyChar(data, 'G') || matchesKey(data, 'end')) {
      this.offset = last;
      return;
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'wheel') {
      const last = Math.max(0, this.doc().length - this.viewportRows());
      this.offset = Math.max(0, Math.min(last, this.offset + (event.wheelDelta ?? 0)));
      return { handled: true, render: true };
    }
    return { handled: true };
  }

  private viewportRows(): number {
    return Math.max(6, Math.min(this.getRows() - 6, 30));
  }

  /** The whole document, one string per row. Rebuilt only when the width changes. */
  private doc(): string[] {
    return this.cachedDoc ?? [];
  }

  private build(width: number): { lines: string[]; lineByN: Map<number, number> } {
    const out: string[] = [];
    const lineByN = new Map<number, number>();
    const total = this.details.length;
    if (!total) {
      out.push(style.dim('No tool calls in this session yet.'));
      return { lines: out, lineByN };
    }
    let lastTurn = -1;
    for (const d of this.details) {
      if (d.turn !== lastTurn) {
        lastTurn = d.turn;
        const calls = this.details.filter((x) => x.turn === d.turn);
        const counts = { command: 0, read: 0, search: 0, edit: 0, other: 0 };
        for (const c of calls) {
          const k = groupKind(c.name);
          counts[k === 'list' || k === 'view' ? 'other' : k]++;
        }
        const failed = calls.filter((c) => !c.ok).length;
        const tail = failed ? style.yellow(` · ✗${failed} failed`) : '';
        out.push(`${style.dim(`— turn ${d.turn} —`)} ${style.dim(turnSummary(counts))}${tail}`);
      }
      lineByN.set(d.n, out.length);
      const glyph = d.ok ? style.green('✓') : style.red('✗');
      const num = style.dim(String(d.n).padStart(3));
      const name = style.bold(truncateToWidth(d.name, 14, '…'));
      const secs = d.durationMs >= 100 ? style.dim(` ${(d.durationMs / 1000).toFixed(1)}s`) : '';
      out.push(`${glyph} ${num}  ${name}${secs}`);
      if (d.arg) {
        for (const line of wrapIndent(d.arg, Math.max(10, width - 8))) out.push(`       ${style.fg(C.body, line)}`);
      }
      if (d.inputJson) {
        for (const line of d.inputJson.split('\n').slice(0, 6)) {
          out.push(`       ${style.dim(truncateToWidth(line, Math.max(10, width - 16), '…'))}`);
        }
      }
      if (!d.ok) out.push(`       ${style.red(truncateToWidth(d.summary, Math.max(10, width - 14), '…'))}`);
      else if (d.summary) out.push(`       ${style.dim(truncateToWidth(d.summary, Math.max(10, width - 14), '…'))}`);
      if (d.body?.length) {
        const label = d.meta === 'diff' ? 'diff' : d.meta === 'answer' ? 'answer' : 'output';
        out.push(`       ${style.dim(`⌄ ${label} ${d.body.length} lines`)}`);
        for (const line of d.body) {
          const color = line.startsWith('+') ? C.green : line.startsWith('-') ? C.red : C.dim;
          out.push(`         ${style.fg(color, truncateToWidth(line, Math.max(10, width - 16), '…'))}`);
        }
      }
      out.push('');
    }
    return { lines: out, lineByN };
  }

  render(width: number): string[] {
    const innerW = Math.max(20, width - 4);
    if (this.cachedWidth !== width || !this.cachedDoc) {
      this.cachedWidth = width;
      const built = this.build(innerW);
      this.cachedDoc = built.lines;
      if (this.pendingFocusN !== undefined) {
        const targetRow = built.lineByN.get(this.pendingFocusN);
        if (targetRow !== undefined) this.offset = targetRow;
        this.pendingFocusN = undefined;
      }
    }
    const doc = this.cachedDoc;
    const rows = this.viewportRows();
    const last = Math.max(0, doc.length - rows);
    if (this.offset > last) this.offset = last;
    const window = doc.slice(this.offset, this.offset + rows);

    const hiddenAbove = this.offset;
    const hiddenBelow = Math.max(0, doc.length - this.offset - rows);
    const scroll =
      hiddenAbove || hiddenBelow
        ? style.dim(
            `${hiddenAbove ? `↑${hiddenAbove}` : ''}${hiddenAbove && hiddenBelow ? ' ' : ''}${hiddenBelow ? `↓${hiddenBelow}` : ''}`,
          )
        : '';
    const total = this.details.length;
    const failed = this.details.filter((d) => !d.ok).length;
    const title = `Activity · ${total} call${total === 1 ? '' : 's'}${failed ? ` · ✗${failed} failed` : ''}`;
    const body = scroll ? [scroll, ...window] : window;
    return panelRows(title, body, width, '↑/↓ scroll · PgUp/PgDn page · g/G ends · esc close');
  }
}

/** Wrap a command to the available width without slicing ANSI reset bytes off plain text. */
function wrapIndent(text: string, width: number): string[] {
  const w = Math.max(10, width);
  const out: string[] = [];
  let rest = text.replace(/\s+/g, ' ').trim();
  while (rest && out.length < 6) {
    // Use takeByWidth (plain text in → plain text out): truncateToWidth appends `\x1b[0m`
    // (4 bytes), which made `rest.slice(cut.length)` delete 4 real characters per wrapped line!
    const { head, rest: tail } = takeByWidth(rest, w);
    if (!head) break;
    out.push(head);
    rest = tail;
  }
  if (rest) out[out.length - 1] = truncateToWidth(out[out.length - 1]! + '…', w, '…');
  return out;
}


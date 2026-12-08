import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui';
import type { Component, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui';
import type { ChangeSet, ChangedFile } from '../state/gitChanges.js';
import { approvalText } from '../util/approvalText.js';
import { panelRows } from './panel.js';
import { style } from './ansi.js';
import { C } from '../tui/theme.js';
import type { ReviewAction } from '../state/reviewActions.js';
import { isKeyChar, printableText } from './overlayInput.js';

/** Read-only by default. Optional mutation callbacks receive exact file/hunk scope; the host
 * must show the backend preview and obtain explicit confirmation before applying it. */
export class ChangeReview implements Component {
  private cursor = 0;
  private offset = 0;
  private detail: string[] | null = null;
  constructor(private options: {
    changes: ChangeSet; diff: (file: ChangedFile) => string; rows: () => number;
    repaint: () => void; close: () => void; review?: () => void;
    action?: (file: ChangedFile, action: ReviewAction, hunkIndex?: number) => void;
  }) {}
  invalidate(): void {}
  render(width: number): string[] {
    const height = Math.max(1, this.options.rows() - 8);
    const { changes } = this.options;
    const start = Math.max(0, this.cursor - height + 1);
    const lines = this.detail ? this.detail.slice(this.offset, this.offset + height).map((line) => {
      const safe = approvalText(line);
      return style.fg(line.startsWith('+') ? C.green : line.startsWith('-') ? C.red : C.dim, safe);
    }) : changes.summary.slice(start, start + height).map((line, i) => i + start === this.cursor ? style.fg(C.accent, `› ${approvalText(line)}`) : `  ${approvalText(line)}`);
    const selected = this.selectedHunk();
    const title = this.detail && selected !== undefined ? `${changes.title} · hunk ${selected + 1}` : changes.title;
    return panelRows(title, lines, width, this.detail
      ? `↑/↓ scroll · n/p hunk${this.options.action ? ' · s/u/d hunk · S/U/D file' : ''} · Esc files`
      : `↑/↓ files · Enter diff${this.options.review ? ' · r review' : ''}${this.options.action ? ' · s stage · u unstage · d restore' : ''} · Esc close`);
  }
  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, 'escape')) {
      if (this.detail) { this.detail = null; this.offset = 0; this.options.repaint(); }
      else this.options.close();
      return;
    }
    if (!this.detail && (isKeyChar(data, 'r') || isKeyChar(data, 'R')) && this.options.review) { this.options.review(); return; }
    const ch = printableText(data);
    if (this.options.action && ch && /^[sudSUD]$/.test(ch)) {
      const file = this.options.changes.files[this.cursor];
      const action = ch.toLowerCase() === 's' ? 'stage' : ch.toLowerCase() === 'u' ? 'unstage' : 'restore';
      const hunk = this.detail && ch === ch.toLowerCase() ? this.selectedHunk() : undefined;
      if (file && (!this.detail || ch !== ch.toLowerCase() || hunk !== undefined)) this.options.action(file, action, hunk);
      return;
    }
    if (!this.detail && matchesKey(data, 'enter')) {
      const file = this.options.changes.files[this.cursor];
      if (file) {
        try { this.detail = this.options.diff(file).split('\n'); }
        catch (error) { this.detail = [(error as Error).message]; }
        this.offset = 0;
      }
    } else if (this.detail) {
      const delta = matchesKey(data, 'up') || isKeyChar(data, 'k') ? -1 : matchesKey(data, 'down') || isKeyChar(data, 'j') ? 1 : matchesKey(data, 'pageUp') ? -10 : matchesKey(data, 'pageDown') ? 10 : 0;
      this.offset = Math.max(0, Math.min(Math.max(0, this.detail.length - 1), this.offset + delta));
      if (isKeyChar(data, 'n') || isKeyChar(data, 'N')) { const next = this.detail.findIndex((line, i) => i > this.offset && line.startsWith('@@')); if (next >= 0) this.offset = next; }
      if (isKeyChar(data, 'p') || isKeyChar(data, 'P')) { for (let i = this.offset - 1; i >= 0; i--) if (this.detail[i]!.startsWith('@@')) { this.offset = i; break; } }
    } else if (matchesKey(data, 'up') || isKeyChar(data, 'k')) this.cursor = Math.max(0, this.cursor - 1);
    else if (matchesKey(data, 'down') || isKeyChar(data, 'j')) this.cursor = Math.min(Math.max(0, this.options.changes.files.length - 1), this.cursor + 1);
    this.options.repaint();
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'wheel') {
      const delta = event.wheelDelta ?? 0;
      if (this.detail) {
        this.offset = Math.max(0, Math.min(Math.max(0, this.detail.length - 1), this.offset + delta));
      } else {
        this.cursor = Math.max(0, Math.min(Math.max(0, this.options.changes.files.length - 1), this.cursor + (delta >= 0 ? 1 : -1)));
      }
      this.options.repaint();
      return { handled: true, render: true };
    }
    return { handled: true };
  }
  private selectedHunk(): number | undefined {
    if (!this.detail) return undefined;
    const starts = this.detail.flatMap((line, index) => line.startsWith('@@') ? [index] : []);
    if (!starts.length) return undefined;
    let selected = 0;
    for (let i = 0; i < starts.length; i++) if (starts[i]! <= this.offset) selected = i;
    return selected;
  }
}

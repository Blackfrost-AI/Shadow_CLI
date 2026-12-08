import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui';
import type { Component, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui';
import { approvalText } from '../util/approvalText.js';
import { GLYPHS } from '../tui/glyphs.js';
import { C } from '../tui/theme.js';
import { style } from './ansi.js';
import { panelRows } from './panel.js';
import { digitInput, isKeyChar, printableText } from './overlayInput.js';

/** A choice is committed only by Enter, including multi-digit numbered choices. */
export class ChoicePicker<T> implements Component {
  private cursor: number;
  private typed = '';
  private query = '';
  private searching = false;
  constructor(private options: {
    title: string; items: T[]; label: (item: T) => string; selected?: number;
    choose: (item: T) => void; close: () => void; repaint: () => void; rows: () => number;
  }) { this.cursor = options.selected ?? 0; }
  invalidate(): void {}
  private filtered(): T[] {
    return this.query ? this.options.items.filter((item) => this.options.label(item).toLocaleLowerCase().includes(this.query.toLocaleLowerCase())) : this.options.items;
  }
  render(width: number): string[] {
    const { label } = this.options;
    const items = this.filtered();
    const max = Math.max(1, Math.min(12, this.options.rows() - 6));
    const start = Math.min(Math.max(0, this.cursor - max + 1), Math.max(0, items.length - max));
    const lines = items.slice(start, start + max).map((item, offset) => {
      const i = start + offset;
      const text = `${i + 1}. ${approvalText(label(item))}`;
      return i === this.cursor ? style.fg(C.accent, GLYPHS.promptPrefix + text) : style.dim('  ' + text);
    });
    if (start) lines.unshift(style.dim(`↑ ${start} more`));
    if (start + max < items.length) lines.push(style.dim(`↓ ${items.length - start - max} more`));
    if (!lines.length) lines.push(style.dim('No matching choices.'));
    return panelRows(this.options.title, lines, width, this.searching ? `Search: ${approvalText(this.query)} · Enter choose · Esc clear` : this.typed ? `Choice ${this.typed} · Enter confirm · Esc cancel` : '↑/↓ or number · / search · Enter confirm · Esc cancel');
  }
  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    const items = this.filtered();
    if (matchesKey(data, 'escape')) {
      if (this.searching || this.query) { this.searching = false; this.query = ''; this.cursor = 0; this.options.repaint(); }
      else this.options.close();
      return;
    }
    if (matchesKey(data, 'enter')) {
      const i = this.typed ? Number(this.typed) - 1 : this.cursor;
      if (items[i] !== undefined) this.options.choose(items[i]!);
      return;
    }
    if (this.searching && !matchesKey(data, 'up') && !matchesKey(data, 'down')) {
      const ch = printableText(data);
      if (matchesKey(data, 'backspace')) this.query = this.query.slice(0, -1);
      else if (ch) this.query = (this.query + ch).slice(0, 150);
      this.cursor = 0; this.typed = '';
    } else if (isKeyChar(data, '/')) { this.searching = true; this.typed = ''; }
    else if (digitInput(data)) {
      this.typed = (this.typed + digitInput(data)!).slice(0, 6);
      const i = Number(this.typed) - 1;
      if (items[i] !== undefined) this.cursor = i;
    } else if (matchesKey(data, 'up') || isKeyChar(data, 'k')) {
      if (items.length) this.cursor = (this.cursor - 1 + items.length) % items.length;
      this.typed = '';
    } else if (matchesKey(data, 'down') || isKeyChar(data, 'j')) {
      if (items.length) this.cursor = (this.cursor + 1) % items.length;
      this.typed = '';
    } else if (matchesKey(data, 'backspace')) this.typed = this.typed.slice(0, -1);
    else return;
    this.options.repaint();
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const items = this.filtered();
    if (event.type === 'wheel' && items.length) {
      const delta = (event.wheelDelta ?? 0) >= 0 ? 1 : -1;
      this.cursor = Math.max(0, Math.min(items.length - 1, this.cursor + delta));
      this.typed = '';
      this.options.repaint();
      return { handled: true, render: true };
    }
    if (event.type === 'click' && items.length) {
      const max = Math.max(1, Math.min(12, this.options.rows() - 6));
      const start = Math.min(Math.max(0, this.cursor - max + 1), Math.max(0, items.length - max));
      // panelRows layout: row 0 top border, row 1 title, row 2 blank, row 3+ body (+1 if "↑ N more" header).
      const bodyStart = 3 + (start > 0 ? 1 : 0);
      const localY = event.y;
      const idx = start + (localY - bodyStart);
      if (idx >= start && idx < Math.min(items.length, start + max) && items[idx] !== undefined) {
        this.cursor = idx;
        this.options.choose(items[idx]!);
        return { handled: true, render: true };
      }
    }
    return { handled: true };
  }
}

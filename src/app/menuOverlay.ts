/**
 * Drill-in command menu overlay. Renders the menuTree data as a navigable list:
 *  - ↑/↓ (or j/k / Ctrl+P/Ctrl+N) move
 *  - 1-9 jump directly to a visible numbered row
 *  - / opens live search (searches across all commands at root, or within the current submenu)
 *  - Enter/→ drills into a submenu or dispatches a command
 *  - Esc clears search first, then goes back one level, then closes at root
 *  - ← / Backspace goes back one level (when not typing a search query)
 */
import type { Component, OverlayHandle, TuiAltScreen, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui';
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { C } from '../tui/theme.js';
import { style } from './ansi.js';
import { digitInput, isKeyChar, printableText } from './overlayInput.js';
import {
  buildMenuTree,
  flattenMenuLeaves,
  menuBreadcrumb,
  type MenuLeaf,
  type MenuNode,
} from './menuTree.js';

const MAX_VISIBLE = 12;

export class MenuOverlay implements Component {
  private root: MenuNode[] = buildMenuTree();
  /** Stack of submenu ids from the root; empty = root menu. */
  private path: string[] = [];
  private selected = 0;
  private scroll = 0;
  private searching = false;
  private query = '';
  private handle?: OverlayHandle;

  constructor(
    private tui: TuiAltScreen,
    /** Dispatch a command leaf (e.g. '/model') through the host's runSlash. */
    private onCommand: (command: string, leaf?: MenuLeaf) => void,
    private onClose?: () => void,
  ) {}

  show(): OverlayHandle {
    this.handle = this.tui.showOverlay(this, {
      width: '75%',
      maxHeight: '75%',
      anchor: 'center',
      margin: 2,
    });
    this.tui.requestRender();
    return this.handle;
  }

  private close(): void {
    this.handle?.hide();
    this.onClose?.();
    this.tui.requestRender();
  }

  /** Current level's nodes, resolved from the path (or search results when filtering). */
  private level(): MenuNode[] {
    let nodes = this.root;
    for (const id of this.path) {
      const next = nodes.find((n) => n.kind === 'submenu' && n.id === id);
      if (!next || next.kind !== 'submenu') {
        nodes = this.root;
        break;
      }
      nodes = next.children;
    }
    if (!this.query) return nodes;
    const q = this.query.toLowerCase();
    // At root, search across EVERY command leaf so `/menu` doubles as a command palette.
    const pool: MenuNode[] = this.path.length === 0 ? flattenMenuLeaves(this.root) : nodes;
    return pool.filter((node) => {
      const haystack =
        node.kind === 'command'
          ? `${node.command} ${node.label} ${node.detail ?? ''}`
          : `${node.label} ${node.detail ?? ''}`;
      return haystack.toLowerCase().includes(q);
    });
  }

  private goBack(): boolean {
    if (this.path.length === 0) return false;
    this.path.pop();
    this.selected = 0;
    this.scroll = 0;
    return true;
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    const nodes = this.level();
    if (matchesKey(data, 'escape')) {
      if (this.searching || this.query) {
        this.searching = false;
        this.query = '';
        this.selected = 0;
        this.scroll = 0;
        this.tui.requestRender();
        return;
      }
      if (!this.goBack()) this.close();
      else this.tui.requestRender();
      return;
    }
    if (this.searching) {
      if (matchesKey(data, 'up') || matchesKey(data, 'ctrl+p')) {
        this.selected = Math.max(0, this.selected - 1);
        this.clampScroll(nodes.length);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, 'down') || matchesKey(data, 'ctrl+n')) {
        this.selected = Math.min(Math.max(0, nodes.length - 1), this.selected + 1);
        this.clampScroll(nodes.length);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, 'enter')) {
        this.activateNode(nodes[this.selected]);
        return;
      }
      if (matchesKey(data, 'backspace')) {
        this.query = this.query.slice(0, -1);
        this.selected = 0;
        this.scroll = 0;
        this.tui.requestRender();
        return;
      }
      const ch = printableText(data);
      if (ch) {
        this.query = (this.query + ch).slice(0, 80);
        this.selected = 0;
        this.scroll = 0;
        this.tui.requestRender();
      }
      return;
    }
    if (isKeyChar(data, '/')) {
      this.searching = true;
      this.selected = 0;
      this.scroll = 0;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'left') || matchesKey(data, 'backspace')) {
      if (this.goBack()) this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'up') || matchesKey(data, 'ctrl+p') || isKeyChar(data, 'k')) {
      this.selected = Math.max(0, this.selected - 1);
      this.clampScroll(nodes.length);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'ctrl+n') || isKeyChar(data, 'j')) {
      this.selected = Math.min(Math.max(0, nodes.length - 1), this.selected + 1);
      this.clampScroll(nodes.length);
      this.tui.requestRender();
      return;
    }
    const dig = digitInput(data);
    if (dig && /^[1-9]$/.test(dig)) {
      const idx = Number(dig) - 1;
      if (nodes[idx]) {
        this.selected = idx;
        this.clampScroll(nodes.length);
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, 'enter') || matchesKey(data, 'right')) {
      this.activateNode(nodes[this.selected]);
      return;
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const nodes = this.level();
    if (event.type === 'wheel' && nodes.length) {
      const delta = (event.wheelDelta ?? 0) >= 0 ? 1 : -1;
      this.selected = Math.max(0, Math.min(nodes.length - 1, this.selected + delta));
      this.clampScroll(nodes.length);
      this.tui.requestRender();
      return { handled: true, render: true };
    }
    return { handled: true };
  }

  private activateNode(node: MenuNode | undefined): void {
    if (!node) return;
    if (node.kind === 'submenu') {
      this.path.push(node.id);
      this.searching = false;
      this.query = '';
      this.selected = 0;
      this.scroll = 0;
      this.tui.requestRender();
    } else {
      // Close the menu first so any overlay opened by the command (e.g. model picker or
      // InputPrompt) takes focus cleanly.
      this.close();
      this.onCommand(node.command, node);
    }
  }

  private clampScroll(count: number): void {
    if (this.selected < this.scroll) this.scroll = this.selected;
    else if (this.selected >= this.scroll + MAX_VISIBLE) this.scroll = this.selected - MAX_VISIBLE + 1;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, count - MAX_VISIBLE)));
  }

  render(width: number): string[] {
    const w = Math.max(24, width);
    const inner = w - 4;
    const nodes = this.level();
    const crumbs = menuBreadcrumb(this.root, this.path).join(' › ');
    const title = this.query ? `${crumbs} · /${this.query}` : crumbs;
    const lines: string[] = [];
    const border = (s: string) => style.fg(C.border ?? C.dim, s);
    const pad = (s: string) => {
      const vis = visibleWidth(s);
      return s + ' '.repeat(Math.max(0, inner - vis));
    };
    const truncatedTitle = truncateToWidth(title, Math.max(4, inner - 3));
    lines.push(border(`╭─ ${truncatedTitle} ` + '─'.repeat(Math.max(0, inner - visibleWidth(truncatedTitle) - 3)) + '╮'));
    if (nodes.length === 0) {
      lines.push(border('│') + pad(style.fg(C.dim, this.query ? '  No matching commands.' : '  (empty)')) + border('│'));
    }
    const end = Math.min(nodes.length, this.scroll + MAX_VISIBLE);
    for (let i = this.scroll; i < end; i++) {
      const node = nodes[i]!;
      const isSel = i === this.selected;
      const num = i < 9 ? `${i + 1}. ` : '   ';
      const marker = node.kind === 'submenu' ? '▸' : '·';
      const label = `${num}${marker} ${node.label}`;
      const detail = node.detail ? `  ${node.detail}` : '';
      let text = truncateToWidth(label + detail, inner - 2);
      if (isSel) text = style.bg(C.accent, style.fg(C.bg ?? '#000000', ` ${text} `));
      else text = ` ${text} `;
      lines.push(border('│') + pad(text) + border('│'));
    }
    const hint = this.searching
      ? `Search: ${this.query} · ↑↓ move · Enter open · Esc clear`
      : this.path.length > 0
        ? '↑↓/jk/1-9 move · / search · Enter open · Esc back'
        : '↑↓/jk/1-9 move · / search all · Enter open · Esc close';
    lines.push(border('├' + '─'.repeat(inner) + '┤'));
    lines.push(border('│') + pad(style.fg(C.dim, ` ${truncateToWidth(hint, inner - 2)}`)) + border('│'));
    lines.push(border('╰' + '─'.repeat(inner) + '╯'));
    return lines;
  }
}

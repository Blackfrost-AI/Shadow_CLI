// Fullscreen composition. Components read live state; layout owns the available space.
import { CURSOR_MARKER, Editor, ScrollView, Spacer, VStack, getKeybindings, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { AutocompleteProvider, Component, EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui';
import type { TodoItem } from '../agent/todo.js';
import type { SubAgentView } from '../tui/subagentPanel.js';
import { BORDER, GLYPHS, SPACING } from '../tui/glyphs.js';
import { centeredRow } from './contentLayout.js';
import { C } from '../tui/theme.js';
import { formatDuration } from '../tui/format.js';
import { approvalText } from '../util/approvalText.js';
import { SubAgentsCell } from './subagents.js';
import { ToastCell, type Toast } from './toast.js';
import { bgAnsi, RESET, style } from './ansi.js';
import { vimNormalKey } from '../tui/vim.js';

export interface ShadowLayoutState {
  version: string;
  workspace: string;
  providerModel: string;
  autonomy: string;
  planMode: boolean;
  bypass: boolean;
  running: boolean;
  startedAt: number;
  tick: number;
  reducedMotion: boolean;
  queued: number;
  toolLine: string | null;
  todos: TodoItem[];
  agents: SubAgentView[];
  /** Live toast rows; empty when nothing is showing. Formatting happens at render width. */
  toasts: Toast[];
  contextPct: number;
  costUSD: number;
  goal: string | null;
  missionLine: string;
  /** One-line ops summary (§9); '' when no ops run. Same strip slot rules as missionLine. */
  opsLine: string;
  mcpConnecting: boolean;
  mcpFailed: boolean;
  /** Null while idle; an em dash means a running stream has no reliable rate yet. */
  tokPerSec: string | null;
  /** Optional live badges for the composer & status bar. */
  attachCount?: number;
  effort?: string;
  fastMode?: boolean;
  /** Custom footer line rendered from a user `/statusline` shell command. */
  statusLine?: string;
  /** Modal (NORMAL/INSERT) composer editing enabled via `/vim`. */
  vimMode?: boolean;
}

const safe = (text: string) => approvalText(text).replace(/\s+/g, ' ').trim();
const cut = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), '…');
const STATUS_SPACER_MIN_ROWS = 16;

function rule(label: string, width: number): string {
  const text = cut(` ${label} `, Math.max(0, width - 2));
  return style.fg(C.border ?? C.dim, BORDER.topLeft + text + BORDER.horizontal.repeat(Math.max(0, width - visibleWidth(text) - 2)) + BORDER.topRight);
}

function fill(line: string, width: number, background: string): string {
  const row = cut(line, width);
  return bgAnsi(background) + row.replaceAll(RESET, RESET + bgAnsi(background)) + ' '.repeat(Math.max(0, width - visibleWidth(row))) + RESET;
}

export class ShadowHeader implements Component {
  constructor(private state: () => ShadowLayoutState) {}
  invalidate(): void {}
  render(width: number): string[] {
    const s = this.state();
    const brand = style.fg(C.accent, `${GLYPHS.assistant} SHADOW`) + style.dim(`  ${safe(s.version)}`);
    const workspace = style.dim(safe(s.workspace));
    const hint = width >= 90 ? style.dim('Ctrl+Shift+F search') : '';
    const room = Math.max(0, width - visibleWidth(brand) - visibleWidth(hint) - 8);
    const left = brand + (room >= 8 ? '  ' + cut(workspace, room) : '');
    const row = '  ' + left + ' '.repeat(Math.max(0, width - visibleWidth(left) - visibleWidth(hint) - 4)) + hint + '  ';
    return [fill(row, width, C.panel ?? C.menuBg), style.fg(C.border ?? C.dim, BORDER.horizontal.repeat(width))];
  }
}

export class ShadowStatus implements Component {
  constructor(private state: () => ShadowLayoutState, private now = Date.now) {}
  invalidate(): void {}
  render(width: number): string[] {
    const s = this.state();
    const mode = s.bypass ? 'BYPASS' : s.planMode ? 'PLAN' : s.autonomy;
    const color = s.bypass || s.planMode ? C.yellow : C.accent;
    const parts = [style.fg(color, safe(mode))];
    if (s.running) {
      const frame = GLYPHS.spinner[(s.reducedMotion ? 0 : s.tick) % GLYPHS.spinner.length]!;
      parts.push(style.fg(C.accent, `${frame} working ${formatDuration((this.now() - s.startedAt) / 1000)}`));
      parts.push(style.dim('Esc interrupt'));
    }
    if (s.queued) parts.push(style.fg(C.yellow, `${s.queued} queued`));
    if (s.mcpConnecting) parts.push(style.dim('MCP connecting'));
    else if (s.mcpFailed) parts.push(style.fg(C.yellow, 'MCP failed'));

    // Keep session activity on the left and compact totals on the right, with equal
    // outer margins. Drop whole optional items when space is tight rather than clip them.
    const available = Math.max(0, width - SPACING.page * 2);
    const separatorText = width >= 100 ? '  ·  ' : ' · ';
    const separator = style.dim(separatorText);
    const groupGap = width >= 100 ? 6 : 3;
    let left = parts.join(separator);
    const summaries: string[] = [];
    if (s.missionLine && width >= 110) summaries.push(style.dim(cut(safe(s.missionLine), 28)));
    if (s.opsLine && width >= 110) summaries.push(style.dim(cut(safe(s.opsLine), 34)));
    const activeAgents = s.agents.filter((agent) => !agent.done).length;
    if (activeAgents) summaries.push(style.dim(`${activeAgents} agent${activeAgents === 1 ? '' : 's'}`));
    if (s.todos.length) summaries.push(style.dim(`${s.todos.filter((t) => t.status === 'completed').length}/${s.todos.length} tasks`));
    if (s.running && s.tokPerSec) summaries.push(style.dim(s.tokPerSec));
    if (s.effort && width >= 105) {
      summaries.push(style.dim(`${safe(s.effort)}${s.fastMode ? '·fast' : ''}`));
    }
    if (width >= 70) {
      const pct = Math.max(0, Math.min(100, Math.round(s.contextPct * 100)));
      summaries.push(style.fg(pct > 85 ? C.red : pct > 70 ? C.yellow : C.dim, `ctx ${pct}%`));
    }
    if (width >= 90 && s.costUSD > 0) summaries.push(style.dim(`$${s.costUSD.toFixed(4)}`));
    let right = '';
    for (const summary of summaries) {
      const next = right ? right + separator + summary : summary;
      if (visibleWidth(left) + groupGap + visibleWidth(next) <= available) right = next;
    }
    const leftRoom = Math.max(0, available - (right ? visibleWidth(right) + groupGap : 0));
    const detail = s.running ? width >= 100 ? s.toolLine : null : s.providerModel;
    const detailRoom = leftRoom - visibleWidth(left) - separatorText.length;
    if (detail && detailRoom >= 8) left += separator + style.dim(cut(safe(detail), Math.min(40, detailRoom)));
    left = cut(left, leftRoom);
    const padding = ' '.repeat(SPACING.page);
    const gap = ' '.repeat(Math.max(0, available - visibleWidth(left) - visibleWidth(right)));
    const rows = [fill(padding + left + gap + right + padding, width, C.panel ?? C.menuBg)];
    if (s.statusLine) {
      rows.push(fill(padding + style.dim(cut(safe(s.statusLine), available)) + padding, width, C.panel ?? C.menuBg));
    }
    return rows;
  }
}

/** The editor keeps its own cursor/wrapping logic. Crop around its cursor only on short screens,
 * and map mouse coordinates back to those original rows so clicks still edit the visible text. */
export class ShadowEditor extends Editor {
  private rowMap: number[] = [];
  private shadowAutocomplete: (AutocompleteProvider & { consumeAppliedSubmit?: () => boolean }) | null = null;
  private vimModal: 'insert' | 'normal' = 'insert';
  private vimPendingOp = '';
  constructor(tui: TUI, theme: EditorTheme, private getState: () => ShadowLayoutState, private rows: () => number) {
    super(tui, theme, { paddingX: SPACING.page, autocompleteMaxVisible: 8 });
  }
  /** pi-tui Editor internals needed for NORMAL-mode cursor placement. */
  private internals(): {
    state: { lines: string[]; cursorLine: number; cursorCol: number };
    setCursorCol(col: number): void;
  } {
    return this as unknown as {
      state: { lines: string[]; cursorLine: number; cursorCol: number };
      setCursorCol(col: number): void;
    };
  }
  override setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.shadowAutocomplete = provider as AutocompleteProvider & { consumeAppliedSubmit?: () => boolean };
    super.setAutocompleteProvider(provider);
  }
  /** Handle a NORMAL-mode key. Returns true when consumed. */
  private handleVimNormal(data: string): boolean {
    const st = this.internals();
    if (data === '\x1b') return true; // stay in NORMAL
    if (data === '\r' || data === '\n') {
      // Enter still submits; the next prompt starts in INSERT.
      this.vimModal = 'insert';
      this.vimPendingOp = '';
      super.handleInput(data);
      return true;
    }
    // Multi-byte escape sequences (arrows, page keys, ctrl chords) keep their handlers.
    const chars = [...data];
    if (chars.length !== 1 || data.charCodeAt(0) < 32) return false;
    const line = st.state.lines[st.state.cursorLine] ?? '';
    const res = vimNormalKey(line, st.state.cursorCol, this.vimPendingOp, chars[0]!);
    this.vimPendingOp = res.pendingOp;
    if (res.input !== line) st.state.lines[st.state.cursorLine] = res.input;
    st.setCursorCol(Math.max(0, Math.min(res.cursor, res.input.length)));
    if (res.mode === 'insert') this.vimModal = 'insert';
    this.onChange?.(this.getText());
    return true;
  }
  override handleInput(data: string): void {
    if (this.getState().vimMode === true) {
      if (this.vimModal === 'insert') {
        if (data === '\x1b') {
          // Esc enters NORMAL mode and clamps the caret off the end of the line.
          this.vimModal = 'normal';
          this.vimPendingOp = '';
          const st = this.internals();
          const line = st.state.lines[st.state.cursorLine] ?? '';
          st.setCursorCol(Math.max(0, Math.min(st.state.cursorCol, Math.max(0, line.length - 1))));
          return;
        }
      } else {
        if (this.handleVimNormal(data)) return;
      }
    }
    const confirmingAutocomplete =
      this.isShowingAutocomplete() && getKeybindings().matches(data, 'tui.select.confirm');
    super.handleInput(data);
    if (confirmingAutocomplete && !this.isShowingAutocomplete() && this.shadowAutocomplete?.consumeAppliedSubmit?.()) {
      super.handleInput(data);
    }
  }
  protected override renderTopBorder(width: number, hidden: number): string {
    const s = this.getState();
    const img = s.attachCount && s.attachCount > 0 ? ` · ${s.attachCount} img` : '';
    const vim = s.vimMode === true ? (this.vimModal === 'normal' ? ' · NORMAL' : ' · INSERT') : '';
    return rule(`${s.planMode ? 'Plan' : s.running ? 'Queue a follow-up' : 'Message'}${img}${vim}${hidden ? ` · ↑ ${hidden}` : ''}`, width);
  }
  protected override renderBottomBorder(width: number, hidden: number): string {
    const hint = hidden ? `↓ ${hidden}` : width >= 65 ? 'Enter send · Shift+Enter newline · / commands · @ files' : 'Enter send · / commands';
    return rule(hint, width).replace(BORDER.topLeft, BORDER.bottomLeft).replace(BORDER.topRight, BORDER.bottomRight);
  }
  override render(width: number): string[] {
    const lines = super.render(width);
    // Replace existing padding, preserving the editor's exact two-cell input geometry.
    if (width >= 5 && lines[1]?.startsWith('  ')) lines[1] = style.fg(C.accent, GLYPHS.promptPrefix) + lines[1].slice(2);
    const height = this.rows();
    const reserved = height >= STATUS_SPACER_MIN_ROWS ? 6 : height >= 10 ? 5 : 2;
    const budget = Math.max(1, Math.min(lines.length, height - reserved));
    this.rowMap = lines.map((_, i) => i);
    if (lines.length > budget) {
      const cursor = Math.max(1, lines.findIndex((line) => line.includes(CURSOR_MARKER)));
      const start = Math.max(0, Math.min(lines.length - budget, cursor - Math.floor(budget / 2)));
      this.rowMap = this.rowMap.slice(start, start + budget);
    }
    return this.rowMap.map((i) => lines[i]!);
  }
  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return super.handleMouse({ ...event, y: this.rowMap[event.y] ?? event.y });
  }
}

export function shadowLayout(
  document: Component,
  editor: Component,
  state: () => ShadowLayoutState,
  rows?: () => number,
): { root: VStack; scroll: ScrollView; agents: SubAgentsCell } {
  const scroll = new ScrollView(document, {
    primary: true, follow: 'end', scrollbar: 'auto',
    scrollbarThumbStyle: (text) => style.fg(C.border ?? C.dim, text),
    scrollbarTrackStyle: (text) => style.dim(text),
  });
  // Live agent dock. It returns [] when idle, and VStack measures height by rendering, so a
  // quiet dock costs zero rows; when agents are running it takes 1–4 rows above the status bar.
  const agents = new SubAgentsCell(() => state().agents, () => rows?.() ?? 24);
  // Toast stack: non-blocking, max 2, rendered above the dock so a passing notice never covers
  // in-flight work. Also zero-height when empty.
  const toasts = new ToastCell(() => state().toasts);
  const content = (component: Component): Component => centeredRow(component);
  const root = new VStack([
    { component: content(new ShadowHeader(state)), basis: 2, shrink: 0, visible: ({ height }) => height >= 10 },
    { component: content(scroll), basis: 0, grow: 1, shrink: 1, minSize: 0 },
    { component: content(editor), basis: 'auto', shrink: 0 },
    { component: content(toasts), basis: 'auto', shrink: 0, visible: ({ height }) => height >= 12 },
    { component: content(agents), basis: 'auto', shrink: 0, visible: ({ height }) => height >= 12 },
    { component: content(new Spacer(1)), basis: 1, shrink: 0, visible: ({ height }) => height >= STATUS_SPACER_MIN_ROWS },
    { component: content(new ShadowStatus(state)), basis: 1, shrink: 0 },
  ]);
  return { root, scroll, agents };
}

import { BORDER, GLYPHS, stripPrompt } from './glyphs.js';
// src/tui/flatten.ts — Flatten Shadow's TranscriptItems into styled display lines.
//
// Each TranscriptItem is rendered to an array of ViewportLines (1 terminal row each), preserving
// the stock TranscriptRow's styling (markdown spans, code highlighting, tables, tool tags, reasoning
// toggles, finding cards). The stock FlatItem renderer maps these lines to Ink <Text> rows inside
// <Static>, so they scroll into native scrollback and are never repainted.
//
// Design informed by parity research; implementation is original.

import { parseMarkdown, renderTableLines } from '../util/markdown.js';
import { highlight } from '../util/highlight.js';
import type { CodeRole } from '../util/highlight.js';
import type { MdSpan, MdBlock } from '../util/markdown.js';
import { segmentTableLine, TABLE_COLLAPSE_THRESHOLD } from '../util/tableStyle.js';
import { CHART_LANGS, parseChartSpec, renderChart } from '../util/chart.js';
import type { ChartSpan } from '../util/chart.js';
import { hyperlink, splitOsc8Link, supportsHyperlinks } from '../util/hyperlinks.js';
import { inlineImageEsc, formatBytes, supportsInlineImages } from '../util/termImage.js';
import { renderBrand, renderToolResult, renderToolChild, renderReasoning, renderToolStack } from './rows.js';
import type { BannerLine, BrandInfo, ToolInfo, ToolRun } from './rows.js';
import { collapseKind, isCollapsibleTool, type CollapseKind } from './toolDisplay.js';
import { displayWidth, takeByWidth, nextCluster, stripInvisible } from '../util/width.js';
import { formatDuration } from './format.js';
import { approvalText } from '../util/approvalText.js';

export { TABLE_COLLAPSE_THRESHOLD };

// OSC 8 hyperlinks: stable for the process (env-derived), so resolve once at module load.
const LINKS = supportsHyperlinks();
// Inline images: likewise TTY+terminal-derived and stable. Gated so image escapes never leak into
// piped/redirected output (only emit when stdout is a real TTY on a capable terminal).
const IMG = supportsInlineImages();

/** Tool/blocked bodies longer than this fold by default (Ctrl-O expands). 1–3 lines stay inline
 *  (including short edit hunks — the header already carries `+N −M` for scanning). */
export const TOOL_BODY_COLLAPSE_THRESHOLD = 3;
/**
 * Hard cap on lines painted when a body is expanded. Scrollback stays usable even if a tool
 * returned thousands of lines; a dim note reports how many were elided.
 */
export const TOOL_BODY_EXPAND_CAP = 80;

type BodyLine = { text: string; color?: string; dimColor?: boolean; bold?: boolean };

/** Label for the one-row fold (`⌄ output N lines · ^O` / `⌄ diff N lines · ^O` / `⌄ answer N lines · ^O`). */
function toolBodyLabel(meta: string | undefined): string {
  if (meta === 'diff') return 'diff';
  if (meta === 'answer') return 'answer'; // a sub-agent's answer body (agent tool) reads as "answer", not "output"
  if (meta === 'output') return 'output';
  return 'output';
}

/**
 * Append a tool/blocked child body under a ⏺ header (or as a standalone child item).
 * Collapsed (default for >threshold lines): exactly ONE row via renderToolChild.
 * Expanded / short: ⎿-branched content, hard-capped at TOOL_BODY_EXPAND_CAP.
 */
function appendToolBody(
  out: ViewportLine[],
  kp: string,
  body: BodyLine[],
  collapsed: boolean,
  theme: ViewportTheme,
  cols: number,
  color: string | undefined,
  meta: string | undefined,
): void {
  if (body.length === 0) return;
  const collapsible = body.length > TOOL_BODY_COLLAPSE_THRESHOLD;
  // Diffs: when collapsed and long, show a 2-line teaser (first +/− hunk) so you can see
  // WHAT changed without Ctrl-O — then the fold row for the rest. Other tool bodies stay
  // fully hidden when folded (shell dumps stay quiet).
  if (collapsible && collapsed && meta === 'diff') {
    const PREVIEW = 2;
    const teaser = body.slice(0, PREVIEW);
    teaser.forEach((l, i) => {
      const gutter: StyledSpan = i === 0 ? { text: `${GLYPHS.resultPrefix}`, color: theme.dim } : { text: '    ' };
      out.push({
        key: `${kp}tp${i}`,
        spans: truncateSpans(
          [gutter, { text: l.text ?? '', color: l.color ?? color, dim: l.dimColor, bold: l.bold }],
          cols,
        ),
      });
    });
    const rest = body.length - PREVIEW;
    if (rest > 0) {
      out.push({
        key: `${kp}fold`,
        spans: truncateSpans(renderToolChild(toolBodyLabel(meta), rest, theme), cols),
      });
    }
    return;
  }
  if (collapsible && collapsed) {
    out.push({
      key: `${kp}fold`,
      spans: truncateSpans(renderToolChild(toolBodyLabel(meta), body.length, theme), cols),
    });
    return;
  }
  // Expanded (or short enough to stay inline): ⎿ branch, hard-capped so a huge body can't
  // flood native scrollback even after Ctrl-O. Keep the TAIL — the ingest cap (capTranscriptBody)
  // tail-prefers for the same reason: the end of a build/test run is usually the signal.
  const over = body.length > TOOL_BODY_EXPAND_CAP;
  const shown = over ? body.slice(-TOOL_BODY_EXPAND_CAP) : body;
  if (over) {
    const hidden = body.length - TOOL_BODY_EXPAND_CAP;
    out.push({
      key: `${kp}cap`,
      spans: truncateSpans(
        [
          { text: `${GLYPHS.resultPrefix}`, color: theme.dim },
          { text: `… +${hidden} earlier ${hidden === 1 ? 'line' : 'lines'} elided`, color: theme.dim },
        ],
        cols,
      ),
    });
  }
  shown.forEach((l, i) => {
    const gutter: StyledSpan = i === 0 && !over ? { text: `${GLYPHS.resultPrefix}`, color: theme.dim } : { text: '    ' };
    out.push({
      key: `${kp}l${i}`,
      spans: truncateSpans(
        [gutter, { text: l.text ?? '', color: l.color ?? color, dim: l.dimColor, bold: l.bold }],
        cols,
      ),
    });
  });
}

// ── types ────────────────────────────────────────────────────────────────────

/** A styled text run within a single terminal row. */
export interface StyledSpan {
  text: string;
  color?: string;
  /** Background fill (hex). Used for the inline-code "chip" — a non-color cue so code is legible
   *  even where the foreground hue isn't perceptible (WCAG 1.4.1). */
  bg?: string;
  dim?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** One terminal row of the flattened transcript. */
export interface ViewportLine {
  key: string;
  spans: StyledSpan[];
}

/** Color roles the flattener needs (passed from the active theme's `C` palette). */
export interface ViewportTheme {
  fg: string;
  /** Explicit low-contrast gray (#b6bcc3, AA+) for quiet text. NEVER the faint SGR-2 attribute —
   *  the ADA pass banned it as unreadable, so v2 rows use this hue for all de-emphasis. */
  dim: string;
  green: string;
  cyan: string;
  yellow: string;
  red: string;
  purple: string;
  /** Subtle fill behind inline code (the "chip"). Optional — falls back to color-only if unset. */
  codeBg?: string;
  /** Bright white for BOLD text only. Body text uses the softer `fg`, so bold visibly pops —
   *  truecolor #ffffff body rendered heavy/bloomy in Terminal.app and blended with bold. */
  bright?: string;
  /** The tint of a user turn's text. Optional — falls back to `green`. */
  user?: string;
  /**
   * The BACKGROUND BAND behind a user turn. The user's own words are the only thing in the
   * transcript that gets a filled row, which is what makes "mine" versus "the model's" readable
   * at a glance without a per-line gutter glyph. Optional — falls back to the theme's `menuBg`,
   * which every theme already defines as its subtle fill tone.
   */
  userBg?: string;
  /** Theme accent for assistant attribution; optional for renderers without an accent role. */
  accent?: string;
}

// ── wrapping ─────────────────────────────────────────────────────────────────

/**
 * Wrap a list of styled spans into rows of at most `cols` COLUMNS. Newlines within span text start
 * new rows.
 *
 * This used to count UTF-16 code units and call that "a documented approximation" for CJK. It was
 * not an approximation — every transcript row renders inside `<Text wrap="truncate">`
 * (tui.tsx:1383), so a row measured at `cols` characters but occupying 2×`cols` columns had its
 * overflow DELETED rather than wrapped. A 40-segment CJK answer lost 17 segments outright, with no
 * marker and no way to scroll them back. Measurement now goes through ./width.js, which is the same
 * measure the composer uses.
 */
export function wrapSpans(spans: StyledSpan[], cols: number): StyledSpan[][] {
  const w = Math.max(1, cols);
  const rows: StyledSpan[][] = [];
  let cur: StyledSpan[] = [];
  let curW = 0;

  const flush = (): void => {
    rows.push(cur);
    cur = [];
    curW = 0;
  };

  for (const sp of spans) {
    const parts = sp.text.split('\n');
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) flush(); // newline → new row
      let text = parts[p]!;
      while (text.length > 0) {
        const room = w - curW;
        if (room <= 0) {
          flush();
          continue;
        }
        const { head, rest, width } = takeByWidth(text, room);
        if (head === '') {
          // The next cluster is wider than the room left. Wrap and retry on a full row; if the row
          // was ALREADY empty the cluster is wider than `cols` itself, so emit it alone — better one
          // over-wide row than an infinite loop.
          if (curW > 0) {
            flush();
            continue;
          }
          const cluster = nextCluster(stripInvisible(text), 0) || text.slice(0, 1);
          cur.push({ ...sp, text: cluster });
          text = text.slice(cluster.length + (text.length - stripInvisible(text).length));
          flush();
          continue;
        }
        cur.push({ ...sp, text: head });
        curW += width;
        text = rest;
        if (text.length > 0) flush(); // couldn't take it all → the row is full
      }
    }
  }
  if (cur.length > 0 || rows.length === 0) flush();
  return rows;
}

/**
 * Word-aware wrap: break at spaces (dropping the space at the wrap point) so prose never splits
 * mid-word — the char-based wrapper made paragraphs read like DOS output, snapping "sciencedaily"
 * into "sci / encedaily" at the terminal edge. A single token wider than the width still
 * hard-splits (URLs/code tokens can exceed any measure). Newlines start new rows. Styles are
 * preserved per token.
 */
/** Count of OSC 8-style escapes in `s` — an ODD count means a link was opened but not closed, so
 *  the naive whitespace split cut INSIDE a hyperlink; the halves must be re-merged before a row
 *  boundary can land there (a committed row with an unterminated link escape styles everything
 *  after it as the link's URL). */
function oscCount(s: string): number {
  return (s.match(/\x1b\]/g) ?? []).length;
}

/**
 * Whitespace tokenizer that never splits between the two halves of a hyperlink: split on runs
 * (keeping the separators, like split(/(\s+)/)), then re-glue tokens while their OSC count is odd.
 */
function splitOscAware(text: string): string[] {
  const naive = text.split(/(\s+)/);
  const out: string[] = [];
  for (let i = 0; i < naive.length; i++) {
    let tok = naive[i]!;
    if (tok === '') continue;
    while (oscCount(tok) % 2 === 1 && i + 1 < naive.length) tok += naive[++i]!;
    out.push(tok);
  }
  return out;
}

export function wrapSpansWord(spans: StyledSpan[], cols: number): StyledSpan[][] {
  const w = Math.max(1, cols);
  const rows: StyledSpan[][] = [];
  let cur: StyledSpan[] = [];
  let curW = 0;
  const flush = (): void => {
    rows.push(cur);
    cur = [];
    curW = 0;
  };
  // Fill the current row with as much of `token` as fits, then keep wrapping until it's placed.
  // Replaces three near-identical `.slice(0, w - curLen)` loops, all of which cut by CHARACTER and
  // so produced over-wide rows for CJK — the rows Ink then truncated away.
  const emitHardSplit = (sp: StyledSpan, token: string): void => {
    // Preserve OSC 8 hyperlinks across wrapped line boundaries: split the visible label and
    // re-wrap every emitted chunk in the same hyperlink instead of letting stripInvisible drop it.
    const osc = splitOsc8Link(token);
    let rest = osc ? osc.label : token;
    const wrapText = (s: string): string => (osc ? hyperlink(s, osc.url) : s);
    while (rest !== '') {
      const room = w - curW;
      if (room <= 0) {
        flush();
        continue;
      }
      const { head, rest: tail, width } = takeByWidth(rest, room);
      if (head === '') {
        if (curW > 0) {
          flush(); // retry on a full-width row
          continue;
        }
        const cluster = nextCluster(stripInvisible(rest), 0) || rest.slice(0, 1); // wider than `cols` itself
        cur.push({ ...sp, text: wrapText(cluster) });
        rest = rest.slice(cluster.length + (rest.length - stripInvisible(rest).length));
        flush();
        continue;
      }
      cur.push({ ...sp, text: wrapText(head) });
      curW += width;
      rest = tail;
      if (rest !== '') flush();
    }
  };
  // True until the first WORD of the current LOGICAL line is emitted. Leading whitespace at a
  // logical-line start is INDENTATION (nested bullets, user-typed alignment) and must be kept;
  // only the space at a WRAP point (row start mid-line) is droppable. The old unconditional
  // "never lead a row with space" ate every nested list's indent.
  let atLineStart = true;
  for (const sp of spans) {
    const parts = sp.text.split('\n');
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) {
        flush();
        atLineStart = true; // an explicit newline starts a new logical line
      }
      // Tokenize into word / whitespace runs, styling each with the span's format. OSC-aware so a
      // multi-word link label stays ONE token (the escape pair brackets it).
      for (const tok of splitOscAware(parts[p]!)) {
        if (tok === '') continue;
        const isSpace = /^\s+$/.test(tok);
        const tw = displayWidth(tok);
        if (isSpace) {
          if (curW === 0 && !atLineStart) continue; // drop only the wrap-point space
          if (curW + tw <= w) {
            cur.push({ ...sp, text: tok });
            curW += tw;
          } else if (atLineStart) {
            emitHardSplit(sp, tok); // indentation wider than the measure
          } else {
            flush(); // the space IS the wrap point
          }
          continue;
        }
        atLineStart = false;
        if (curW + tw <= w) {
          cur.push({ ...sp, text: tok });
          curW += tw;
          continue;
        }
        // Doesn't fit. If the row so far is ONLY indentation, keep it and split the word right
        // after it (popping it would erase the indent and flush a bogus empty row). Otherwise
        // start a fresh row (dropping the trailing wrap space), then hard-split an over-wide token.
        if (curW > 0 && curW < w && cur.every((s) => /^\s+$/.test(s.text))) {
          emitHardSplit(sp, tok);
          continue;
        }
        if (curW > 0) {
          if (cur.length && /^\s+$/.test(cur[cur.length - 1]!.text)) cur.pop();
          flush();
        }
        emitHardSplit(sp, tok);
      }
    }
  }
  if (cur.length && /^\s+$/.test(cur[cur.length - 1]!.text)) cur.pop();
  if (cur.length > 0 || rows.length === 0) flush();
  return rows;
}

/** One row, truncated to `cols` with a dim ellipsis — for rows that must NEVER wrap (tool results). */
export function truncateSpans(spans: StyledSpan[], cols: number): StyledSpan[] {
  const w = Math.max(4, cols);
  const out: StyledSpan[] = [];
  let len = 0;
  for (const sp of spans) {
    const sw = displayWidth(sp.text);
    if (len + sw <= w) {
      out.push(sp);
      len += sw;
      continue;
    }
    // Doesn't fit → an ellipsis must be appended, so guarantee room for it: trim already-emitted
    // spans back until there's a free column (a span that filled EXACTLY to `w` would otherwise let
    // the row reach w+1 and wrap — the one thing this function exists to prevent).
    const room = w - 1 - len;
    if (room > 0) {
      const { head, width } = takeByWidth(sp.text, room);
      if (head !== '') {
        out.push({ ...sp, text: head });
        len += width;
      }
    } else {
      while (out.length && len >= w) {
        const last = out[out.length - 1]!;
        const lastW = displayWidth(last.text);
        if (lastW <= 1) {
          out.pop();
          len -= lastW;
        } else {
          // Trim by COLUMNS, not characters: one CJK glyph frees two columns, and slicing by
          // character count here could leave the row still over-wide (or split a surrogate pair).
          const keep = Math.max(0, lastW - (len - (w - 1)));
          const { head, width } = takeByWidth(last.text, keep);
          out[out.length - 1] = { ...last, text: head };
          len -= lastW - width;
          if (head === '') out.pop();
        }
      }
    }
    out.push({ text: '…', ...(sp.color !== undefined ? { color: sp.color } : {}) });
    return out;
  }
  return out;
}

/** Convert a single logical line (spans) into ViewportLines. Word-wrapped by default; pass
 *  'char' for content where exact columns matter (code — spaces are indentation, not wrap points). */
function wrapLine(keyPrefix: string, spans: StyledSpan[], cols: number, mode: 'word' | 'char' = 'word'): ViewportLine[] {
  const wrapped = mode === 'char' ? wrapSpans(spans, cols) : wrapSpansWord(spans, cols);
  return wrapped.map((rowSpans, i) => ({
    key: `${keyPrefix}.${i}`,
    spans: rowSpans,
  }));
}

/**
 * Wrap `body` with a HANGING prefix: the first row carries `first` (bullet/quote-bar/etc.), every
 * continuation row carries `cont` (alignment spaces, or the repeated quote bar). Both prefixes must
 * render at the same width so wrapped rows align under the text, not under the marker — the wrapped
 * "second line of a bullet" flushing left was the single most un-clean thing in transcript prose.
 */
function wrapHanging(
  keyPrefix: string,
  first: StyledSpan[],
  cont: StyledSpan[],
  body: StyledSpan[],
  cols: number,
): ViewportLine[] {
  // F05-07: measure the prefix in DISPLAY columns, not UTF-16 units — a bullet like '▪ ' or a
  // wide marker counted double/too little via .length and shifted every wrapped continuation row.
  const prefixW = first.reduce((n, s) => n + displayWidth(s.text), 0);
  const inner = Math.max(4, cols - prefixW);
  return wrapSpansWord(body, inner).map((rowSpans, i) => ({
    key: `${keyPrefix}.${i}`,
    spans: [...(i === 0 ? first : cont), ...rowSpans],
  }));
}

// ── code role → color ─────────────────────────────────────────────────────────

function codeStyle(role: CodeRole, theme: ViewportTheme): { color: string; dim: boolean } {
  switch (role) {
    case 'keyword': return { color: theme.purple, dim: false };
    case 'string': return { color: theme.green, dim: false };
    case 'comment': return { color: theme.dim, dim: false };
    case 'number': return { color: theme.cyan, dim: false };
    default: return { color: theme.fg, dim: false };
  }
}

// ── markdown block → styled spans ─────────────────────────────────────────────

function mdSpanToStyled(s: MdSpan, theme: ViewportTheme): StyledSpan {
  // Inline code → cyan on a subtle chip (the bg is the non-color cue). Link LABEL → cyan (it must
  // read as a link, not blend into prose); the " (url)" tail → dim so the address recedes.
  // Bold gets the BRIGHT tier so it pops against the softer body gray (weight + brightness).
  if (s.code) return { text: s.text, color: theme.cyan, bg: theme.codeBg, italic: s.italic };
  if (s.linkLabel) {
    // When the terminal renders OSC 8 hyperlinks, wrap the label as a real clickable link (the URL
    // becomes the click target / hover), underline it so clickable links are visibly clear, and
    // DROP the dim " (url)" tail below — no duplication.
    if (LINKS && s.url) return { text: hyperlink(s.text, s.url), color: theme.cyan, underline: true, italic: s.italic };
    return { text: s.text, color: theme.cyan, italic: s.italic };
  }
  if (s.link) {
    // The dim URL tail is only shown when we are NOT hyperlinking the label (fallback for terminals
    // without OSC 8, or a link that somehow lost its url). Otherwise it's empty — the label carries it.
    if (LINKS) return { text: '', color: theme.dim };
    return { text: s.text, color: theme.dim, italic: s.italic };
  }
  if (s.bold) return { text: s.text, color: theme.bright ?? theme.fg, bold: true, italic: s.italic };
  return { text: s.text, color: theme.fg, italic: s.italic };
}

/** Map a chart span role to theme styling: title→bright bold, label→fg, bar→cyan
 *  (the single series hue — labels/values never wear it), value/axis→dim. */
function chartSpanToStyled(s: ChartSpan, theme: ViewportTheme): StyledSpan {
  switch (s.role) {
    case 'title':
      return { text: s.text, color: theme.bright ?? theme.fg, bold: true };
    case 'label':
      return { text: s.text, color: theme.fg };
    case 'bar':
      return { text: s.text, color: theme.cyan };
    default:
      return { text: s.text, color: theme.dim };
  }
}

/**
 * Paint one rendered table line: box-drawing chrome in dim, header cell text bold+bright,
 * body cell text in fg. Vertical-fallback lines stay plain fg (or dim for `— row N —`).
 */
function tableLineSpans(line: string, theme: ViewportTheme, isHeader: boolean): StyledSpan[] {
  if (line.startsWith('—')) return [{ text: line, color: theme.dim }];
  const segs = segmentTableLine(line);
  return segs.map((seg) => {
    if (seg.kind === 'border') return { text: seg.text, color: theme.dim };
    return {
      text: seg.text,
      color: isHeader ? (theme.bright ?? theme.fg) : theme.fg,
      bold: isHeader,
    };
  });
}

/** CommonMark soft-break reflow: a single newline inside paragraph/quote prose is a SPACE, not a
 *  row break — a model that hard-wraps its prose at ~72 columns used to render as a ragged
 *  72-column block on a wide terminal, half the width unused. Matches the live preview's rule
 *  (markdown.ts wrapSpans collapses whitespace runs to one space). Structure blocks (headings,
 *  list items, code) keep their lines — a code line must never reflow. */
const reflowSoftBreaks = (spans: StyledSpan[]): StyledSpan[] =>
  spans.map((s) => (s.text.includes('\n') ? { ...s, text: s.text.replace(/\n/g, ' ') } : s));

function blockToLines(
  block: MdBlock,
  cols: number,
  theme: ViewportTheme,
  keyPrefix: string,
  /** When true, GFM tables with more than TABLE_COLLAPSE_THRESHOLD body rows fold to one line. */
  foldLargeTables = false,
  tableHint = 'Ctrl+O',
): ViewportLine[] {
  const out: ViewportLine[] = [];
  switch (block.type) {
    case 'heading': {
      // Hierarchy: EVERY heading is bold (WCAG 1.4.1 — state without color); cue depth by hue,
      // underline and italic.
      //
      // Before: H3, H4, H5 and H6 all resolved to the SAME style (bright + bold), so a long
      // answer gave you no way to tell a sub-sub-section from a sub-sub-sub-section — three of
      // the six levels were pixel-identical. That is the "get lost while reading" failure: you
      // can see a heading but not where you are in the structure.
      //
      // The ladder deliberately avoids `theme.bright`, because the theme reserves bright for
      // INLINE BOLD text — parking any heading there made `### Subsection` indistinguishable
      // from a `**bold phrase**` on its own line. Each level now differs from its neighbours on
      // two independent channels, so no heading can be confused with body bold or with a
      // sibling level:
      //   H1  purple + bold + underline   (document title, heaviest)
      //   H2  cyan   + bold + underline   (section)
      //   H3  fg     + bold               (subsection — underline stops here)
      //   H4  fg     + bold + italic
      //   H5  dim    + bold               (dim is AA+ gray, never faint SGR-2)
      //   H6  dim    + bold + italic      (deepest)
      // H1/H2 get a SHORT underline matching the title width — a full-terminal rule was the
      // loudest thing in the transcript and fought the content.
      const hue =
        block.level <= 1
          ? theme.purple
          : block.level === 2
            ? theme.cyan
            : block.level >= 5
              ? theme.dim
              : theme.fg;
      const deepItalic = block.level === 4 || block.level >= 6;
      const spans = block.spans
        .filter((s) => !(LINKS && s.link))
        .map((s) => ({
          text: LINKS && s.linkLabel && s.url ? hyperlink(s.text, s.url) : s.text,
          color: s.linkLabel ? theme.cyan : hue,
          bold: true,
          underline: !!(LINKS && s.linkLabel && s.url),
          italic: s.italic || deepItalic,
        }));
      out.push(...wrapLine(`${keyPrefix}h`, spans, cols));
      if (block.level <= 2) {
        const titleW = Math.min(
          cols,
          // displayWidth, not .length — a CJK/emoji title underlined 1-per-char was shorter than
          // its text (2-col glyphs), longer for combining marks.
          Math.max(3, block.spans.reduce((n, s) => n + displayWidth(s.text), 0)),
        );
        out.push({ key: `${keyPrefix}hu`, spans: [{ text: '─'.repeat(titleW), color: theme.dim }] });
      }
      break;
    }
    case 'paragraph': {
      const spans = reflowSoftBreaks(block.spans.map(s => mdSpanToStyled(s, theme)));
      out.push(...wrapLine(`${keyPrefix}p`, spans, cols));
      break;
    }
    case 'list': {
      const bullets = ['•', '◦', '▪', '‣'];
      // Number ONLY top-level ordered items, with a dedicated counter — using the global item index
      // `j` made a nested sub-bullet inflate the next top-level number (1. / ◦ sub / 3.).
      let ordinal = block.start ?? 1;
      block.items.forEach((itemSpans, j) => {
        const depth = block.depths?.[j] ?? 0;
        const indent = '  '.repeat(depth);
        // Numbering must follow the ITEM, not the block. A block-level `ordered` flag took its
        // value from the first item only, so a numbered sub-list (`1. a / 1. sub / 2. b`) rendered
        // its sub-steps as bullets — a numbered procedure with numbered sub-steps read as a
        // bulleted list and the model's structure was lost. `orderedItems`/`ordinals` come from
        // the parser; the old block-level expression stays as the fallback for ASTs built before
        // those fields existed (and for the flat, unmixed case where it is still correct).
        const itemOrdered = block.orderedItems?.[j] ?? (block.ordered && depth === 0);
        const itemOrdinal = block.ordinals?.[j] ?? ordinal;
        let marker: string;
        if (itemOrdered) {
          marker = `${depth === 0 ? ordinal++ : itemOrdinal}. `;
        } else {
          marker = `${bullets[Math.min(depth, bullets.length - 1)]} `;
        }
        // Hanging wrap: continuation rows align under the TEXT (not the bullet), and the nested
        // indent survives because it lives in the prefix, not in wrappable body spans.
        out.push(
          ...wrapHanging(
            `${keyPrefix}l${j}`,
            [{ text: indent + marker, color: theme.fg }],
            [{ text: ' '.repeat(indent.length + marker.length) }],
            itemSpans.map(s => mdSpanToStyled(s, theme)),
            cols,
          ),
        );
      });
      break;
    }
    case 'quote': {
      // The │ bar repeats on EVERY wrapped row — a quote whose second line loses the bar just reads
      // as a stray dim paragraph.
      //
      // Paragraph structure inside the quote is preserved. `reflowSoftBreaks` correctly turns a
      // single `\n` (the model's own hard wrap) into a space so the text re-flows to terminal
      // width, but it also swallowed `\n\n`, so:
      //     > First quoted paragraph.
      //     >
      //     > Second quoted paragraph.
      // rendered as ONE run-on line with a doubled space where the paragraph break was. Split on
      // blank lines first, emit a spacer row between paragraphs, and reflow each paragraph
      // independently.
      const quoteStyle = (s: MdSpan): StyledSpan => {
        if (LINKS && s.link) return { text: '', color: theme.dim };
        if (LINKS && s.linkLabel && s.url) {
          return { text: hyperlink(s.text, s.url), color: theme.cyan, underline: true, italic: s.italic };
        }
        return { text: s.text, color: s.linkLabel ? theme.cyan : theme.dim, italic: s.italic };
      };
      const paragraphs: StyledSpan[][] = [];
      let current: StyledSpan[] = [];
      for (const s of block.spans) {
        // A span may itself carry the blank-line break; split it across paragraphs.
        const parts = s.text.split(/\n[ \t]*\n/);
        parts.forEach((part, pi) => {
          if (pi > 0) {
            if (current.length) paragraphs.push(current);
            current = [];
          }
          if (part !== '') current.push(quoteStyle({ ...s, text: part }));
        });
      }
      if (current.length) paragraphs.push(current);
      if (paragraphs.length === 0) paragraphs.push([]);

      paragraphs.forEach((paraSpans, pi) => {
        if (pi > 0) {
          // Blank quote row: the bar with nothing after it, so the paragraphs read as separate
          // quoted blocks rather than one wrapped run.
          out.push({ key: `${keyPrefix}qgap${pi}`, spans: [{ text: '│', color: theme.yellow }] });
        }
        out.push(
          ...wrapHanging(
            `${keyPrefix}q${pi}`,
            [{ text: '│ ', color: theme.yellow }],
            [{ text: '│ ', color: theme.yellow }],
            reflowSoftBreaks(paraSpans),
            cols,
          ),
        );
      });
      break;
    }
    case 'code': {
      // Fenced ```chart|graph|spark blocks render as REAL unicode charts (bars /
      // braille lines / sparklines) once the fence closes; while still streaming —
      // or when the spec doesn't parse — they stay an ordinary code block, so a
      // sloppy model can never crash the canvas or paint half a chart.
      if (block.closed && CHART_LANGS.has((block.lang || '').toLowerCase())) {
        try {
          const spec = parseChartSpec(block.code);
          if (spec) {
            renderChart(spec, Math.min(cols, 72)).forEach((spans, ci) => {
              out.push({
                key: `${keyPrefix}ch${ci}`,
                spans: truncateSpans(
                  spans.map((s) => chartSpanToStyled(s, theme)),
                  cols,
                ),
              });
            });
            break;
          }
        } catch {
          // parseChartSpec is strict (ambiguous specs return null and render as a code block), so a
          // throw here means a pathological VALID spec hit an edge in the geometry math. A model's
          // chart must never crash the whole canvas — fall through to the plain code block below.
        }
      }
      const codeSpans = highlight(block.code || ' ', block.lang);
      // Quiet code (design law: ONE border in the app = the composer). No ╭─/╰─ frame —
      // a dim language label + a │ gutter per line is enough to bound code without boxing.
      // Live stream Markdown (tui.tsx) mirrors this so preview ≡ committed.
      if (block.lang) {
        out.push({
          key: `${keyPrefix}clang`,
          spans: [{ text: block.lang, color: theme.dim, italic: true }],
        });
      }
      const styled = codeSpans.map(cs => ({ text: cs.text, color: codeStyle(cs.role, theme).color }));
      wrapSpans(styled, Math.max(1, cols - 2)).forEach((row, ri) => {
        out.push({ key: `${keyPrefix}c${ri}`, spans: [{ text: '│ ', color: theme.dim }, ...row] });
      });
      break;
    }
    case 'table': {
      const bodyRows = block.rows.length;
      // Large tables fold independently of activity; the caller supplies their expansion hint.
      if (foldLargeTables && bodyRows > TABLE_COLLAPSE_THRESHOLD) {
        const colsN = block.align.length;
        const n = `${bodyRows}×${colsN}`;
        out.push({
          key: `${keyPrefix}tfold`,
          spans: [{ text: `  ▸ table ${n} · ${tableHint}`, color: theme.dim }],
        });
        break;
      }
      const lines = renderTableLines(block, cols);
      // Grid form: HEADER TEXT is every line between the ╭─╮ top border and the first ├─┼─┤
      // separator (wrapped header cells span several lines). Borders/│ stay dim; cells are fg.
      const isGrid = /^[╭┌]/.test(lines[0] ?? '');
      const sepIdx = isGrid ? lines.findIndex((l) => l.startsWith('├')) : -1;
      // A grid line is already laid out to exactly `cols`, so wrapping is a no-op there. The
      // VERTICAL fallback emits `Label: value` prose lines that can exceed the width, and those
      // must wrap on WORD boundaries — char-wrapping them produced `Op`/`enAI` and
      // `executio`/`n`, which reads as corruption rather than a wrap.
      const wrapMode = isGrid ? 'char' : 'word';
      lines.forEach((l, j) => {
        const isHeader = isGrid && j > 0 && (sepIdx < 0 || j < sepIdx);
        out.push(...wrapLine(`${keyPrefix}t${j}`, tableLineSpans(l, theme, isHeader), cols, wrapMode));
      });
      break;
    }
    case 'rule': {
      out.push({ key: `${keyPrefix}r`, spans: [{ text: '─'.repeat(Math.max(1, cols)), color: theme.dim }] });
      break;
    }
  }
  return out;
}

// ── item kind → color ─────────────────────────────────────────────────────────

function kindColor(kind: string, theme: ViewportTheme): string | undefined {
  switch (kind) {
    case 'user': return theme.user ?? theme.green;
    case 'assistant': return theme.fg;
    case 'tool': return theme.cyan;
    case 'blocked': return theme.yellow;
    case 'error': return theme.red;
    default: return undefined;
  }
}

// ── the main flattener ────────────────────────────────────────────────────────

export interface FlattenItem {
  id: number | string;
  kind: string;
  activityId?: number;
  text: string;
  color?: string;
  dimColor?: boolean;
  bold?: boolean;
  meta?: string;
  tight?: boolean;
  title?: string;
  severity?: string;
  lines?: BannerLine[];
  /** v2 structured payloads (pinned/cell path). When present, the row renderer owns all styling
   *  and `text`/`lines` are the plain fallback used only by the stock Ink components. */
  brand?: BrandInfo;
  tool?: ToolInfo;
  /** Inline image (a `/image` echo, a `view_image` result, or a fetched markdown `![](url)`).
   *  Rendered as a durable text placeholder + the terminal's inline-image escape when supported. */
  image?: { bytes: string; mediaType: string; alt?: string; source?: string };
  /** Reasoning wall-clock (ms), when known — drives `thought for Ns` in the fold header. */
  durationMs?: number;
  /** Fullscreen thinking panel; older renderers retain their existing fold presentation. */
  reasoningState?: 'streaming' | 'complete' | 'interrupted' | 'stopped';
  /** Collaboration Mode: which model produced this assistant turn. When set, the ⏺ bullet becomes a
   *  colored `⏺ handle  provider/model` header (drawn once per turn) and the body indents under it. */
  speaker?: { handle: string; color: string; model: string };
}

/**
 * Flatten a single TranscriptItem into ViewportLines (1 terminal row each), wrapped at `cols`.
 * `collapsed` controls whether collapsible items (reasoning, large tool output) show a summary
 * or full content. P3 (collapsible blocks) drives this flag.
 */
export function flattenItem(
  item: FlattenItem,
  cols: number,
  collapsed: boolean,
  theme: ViewportTheme,
  /** True when this assistant item CONTINUES the same turn (a previous assistant item precedes it):
   *  the ⏺ turn bullet is drawn ONCE per contiguous run, so continuations get the 2-col indent only. */
  continuation = false,
  /**
   * Fold GFM tables with more than TABLE_COLLAPSE_THRESHOLD body rows to one summary line.
   * The stock TUI expands tables per answer with /expand; activity output has its own viewer.
   */
  foldLargeTables = false,
  /** Tool-call stacking: when this tool item is part of a run of ≥2 consecutive tools, the run
   *  collapses to one header row (pos 0 draws it; pos>0 is absorbed). Undefined = render normally. */
  toolRun?: ToolRun,
): ViewportLine[] {
  // Some endpoints stream whitespace in the reasoning channel. It must not create an empty
  // panel (or even a blank separator); keep the original text for any later meaningful delta.
  if (item.kind === 'reasoning' && !item.text.trim()) return [];
  const kp = `i${item.id}`;
  const out: ViewportLine[] = [];
  const color = item.color ?? kindColor(item.kind, theme);
  // Spacing (design law: one blank = block boundary, never two):
  //  - user turns ALWAYS open with a blank (new question = air), even if `tight`
  //  - assistant / reasoning / finding respect `tight` so multi-block answers hug
  //  - signal tools (writes/shell/network/agent) and the OPENING of a read/search stack
  //    get a blank so mutations never blend into recon — absorbed stack children never gap
  const signalTool =
    item.kind === 'tool' &&
    item.tool &&
    (toolRun ? toolRun.pos === 0 : !isCollapsibleTool(item.tool.name));
  //  - system / error / blocked / image are their OWN blocks (a /help table, a theme confirmation,
  //    a failure) and used to weld onto the end of the answer above them with no separator at all
  const ownBlock =
    item.kind === 'assistant' ||
    item.kind === 'activity' ||
    item.kind === 'reasoning' ||
    item.kind === 'finding' ||
    item.kind === 'system' ||
    item.kind === 'error' ||
    item.kind === 'blocked' ||
    item.kind === 'image';
  const gap = item.kind === 'user' ? 1 : item.tight ? 0 : ownBlock || signalTool ? 1 : 0;
  // Gap blank line
  if (gap > 0) out.push({ key: `${kp}gap`, spans: [{ text: '' }] });

  // ── brand mark (v2: ✦ sparkle, replaces the bordered card) ──
  // No leading gap (it opens the session) and no trailing blank — the following turn's own leading
  // gap is the single separator, so we never stack two blanks (design law: one blank = block boundary).
  if (item.kind === 'banner' && item.brand) {
    renderBrand(item.brand, theme, cols).forEach((spans, i) => out.push(...wrapLine(`${kp}br${i}`, spans, cols)));
    return out;
  }

  // ── inline image (durable placeholder + terminal-native pixels when supported) ──
  // Models can't emit images; these come from /image echoes, view_image results, or fetched
  // markdown ![](url). The placeholder is text — it survives scroll-up (inline pixels usually
  // DON'T on iTerm2/Kitty), so the image is never truly lost. When the terminal supports inline
  // images, the escape paints the real pixels on the row below the placeholder.
  if (item.kind === 'image' && item.image) {
    const bytes = Buffer.from(item.image.bytes, 'base64');
    const alt = item.image.alt || 'image';
    const type = (item.image.mediaType || 'image').replace(/^image\//, '');
    out.push({
      key: `${kp}imglabel`,
      spans: truncateSpans([{ text: `🖼 ${alt} · ${type} ${formatBytes(bytes.length)}`, color: theme.dim }], cols),
    });
    const esc = IMG ? inlineImageEsc(bytes, { cols: Math.max(8, cols - 4), name: alt }) : null;
    if (esc) out.push({ key: `${kp}imgpix`, spans: [{ text: esc, color: theme.dim }] });
    return out;
  }

  // ── tool result (v2: one calm row + optional nested body) ──
  // Header is always exactly one truncated row. When `lines` are nested on the same item
  // (shell stdout / edit diff from tool_end), they render as a child: folded to one
  // `⌄ output N lines · ^O` row by default, or under a ⎿ branch when expanded / short.
  if (item.kind === 'tool' && item.tool) {
    // Read/search stacking: a run of ≥2 consecutive collapsible tools collapses to ONE summary
    // (`Read 3 files, Grep 2 patterns`). Writes/edits/shell never join a run. pos 0 draws the
    // header; pos>0 is absorbed when collapsed. Ctrl-O expands to the full per-tool ledger.
    if (toolRun) {
      if (toolRun.pos > 0) {
        if (toolRun.collapsed) return out; // absorbed into the run header — emits zero rows
      } else {
        out.push({ key: `${kp}stack`, spans: truncateSpans(renderToolStack(toolRun, theme), cols) });
        if (toolRun.collapsed) return out; // collapsed: the header is the whole run
      }
    }
    const hint = item.activityId ? ` · /activity ${item.activityId}` : '';
    const header = truncateSpans(renderToolResult(item.tool, theme), Math.max(4, cols - displayWidth(hint)));
    out.push({ key: `${kp}tool`, spans: truncateSpans([...header, { text: hint, color: theme.dim }], cols) });
    if (item.lines && item.lines.length > 0) {
      appendToolBody(out, kp, item.lines, collapsed, theme, cols, color, item.meta);
    }
    return out;
  }

  // ── finding (bordered card) ──
  if (item.kind === 'finding') {
    const sev = item.severity ?? 'info';
    const bColor = sev === 'error' ? theme.red : sev === 'warn' ? theme.yellow : theme.cyan;
    // truncateSpans: a long finding title used to paint past `cols` and terminal-hard-wrap,
    // splitting the card's top border across two rows.
    out.push({
      key: `${kp}ft`,
      spans: truncateSpans([{ text: `╭─ ${item.title ?? 'Finding'} ─`, color: bColor }], cols),
    });
    // Index the loop (F4): every source line reused the key `${kp}fb`, and wrapLine restarts its
    // own counter at 0 per call — so a 3-line finding that wrapped produced 6 rows carrying only
    // 4 distinct keys. React then reconciles two different rows onto one key, which silently
    // drops or mis-orders body lines. Reachable on any grep with matches.
    ;(item.text || '').split('\n').forEach((line, li) => {
      out.push(...wrapLine(`${kp}fb${li}`, [{ text: line, color: theme.fg }], cols - 2));
    });
    out.push({ key: `${kp}fb2`, spans: [{ text: '╰──', color: bColor }] });
    return out;
  }

  // ── reasoning (v2: ∴ thought for Ns + fold child / expanded body) ──
  if (item.kind === 'reasoning') {
    if (item.reasoningState) {
      // Show the live tail while thinking, then fold it away when an answer or tool starts.
      // The complete original stays on the item for Ctrl+O, including interrupted reasoning.
      const duration = formatDuration((item.durationMs ?? 0) / 1000);
      const label = item.reasoningState === 'streaming' ? `Thinking · ${duration}`
        : item.reasoningState === 'complete' ? item.durationMs === undefined ? 'Thinking · complete' : `Thought for ${duration}`
          : `Thinking ${item.reasoningState} · ${duration}`;
      if (collapsed && item.reasoningState !== 'streaming') {
        out.push({ key: `${kp}rh`, spans: truncateSpans([
          { text: `∴ ${label} · Ctrl+O expand`, color: theme.dim },
        ], cols) });
        return out;
      }
      const edge = (key: string, left: string, title: string, right: string): ViewportLine => {
        const head = takeByWidth(` ${title} `, Math.max(0, cols - 2)).head;
        return { key, spans: [{ text: left + head + BORDER.horizontal.repeat(Math.max(0, cols - 2 - displayWidth(head))) + right, color: theme.dim }] };
      };
      out.push(edge(`${kp}rh`, BORDER.topLeft, `∴ ${label}`, BORDER.topRight));
      // Bound every compact projection before wrapping — the LIVE stream included. The old
      // clip was gated on `collapsed`, but a streaming trace is never collapsed, so every
      // delta wrapped the FULL accumulated text (measured ~39ms/frame at 640k chars →
      // quadratic per thinking turn); the expanded default made settled traces pay it too.
      // Streaming always shows only the last 4 rows, so dropping the head before layout is
      // O(1) per token and visually identical for multi-line reasoning. (A single unbroken
      // >4000-char line can shift the wrap phase by a few words — the same tail-slice heuristic
      // the collapsed path already uses.) Settled+expanded still renders the complete original
      // for Ctrl+O. The complete text stays on the item either way.
      const previewChars = 4000;
      const expandedMaxChars = 32_000;
      const compactProjection = collapsed || item.reasoningState === 'streaming';
      const clipped = compactProjection
        ? item.text.length > previewChars
        : item.text.length > expandedMaxChars;
      const sliceLimit = compactProjection ? previewChars : expandedMaxChars;
      const text = (clipped ? item.text.slice(-sliceLimit) : item.text).split('\n').map(approvalText).join('\n').trim();
      const body = wrapLine(`${kp}rb`, [{ text, color: theme.dim }], Math.max(1, cols - 4));
      const hidden = (collapsed && (clipped || body.length > 4)) || (!compactProjection && clipped);
      const shown = compactProjection ? body.slice(-4) : body;
      for (const line of shown) {
        const used = line.spans.reduce((n, span) => n + displayWidth(span.text), 0);
        out.push({ key: line.key, spans: [
          { text: BORDER.vertical + ' ', color: theme.dim }, ...line.spans,
          { text: ' '.repeat(Math.max(1, cols - 3 - used)) + BORDER.vertical, color: theme.dim },
        ] });
      }
      out.push(edge(`${kp}rf`, BORDER.bottomLeft,
        `${hidden ? '… earlier thinking · ' : ''}Ctrl+O ${collapsed ? 'expand' : 'compact'}`, BORDER.bottomRight));
      return out;
    }
    // Collapsed: header + `⌄ N lines · ^O`. Expanded: header only here; body is dim markdown below.
    renderReasoning(item.text, collapsed, theme, item.durationMs ?? 0).forEach((spans, i) =>
      out.push(...wrapLine(`${kp}rh${i}`, spans, cols)),
    );
    if (!collapsed && item.text) {
      out.push({ key: `${kp}rgap`, spans: [{ text: '' }] });
      parseMarkdown(item.text).forEach((b, bi) => {
        if (bi > 0) out.push({ key: `${kp}rbgap${bi}`, spans: [{ text: '' }] });
        for (const ln of blockToLines(b, cols - 2, theme, `${kp}rb${bi}`, foldLargeTables)) {
          out.push({ key: ln.key, spans: [{ text: '  ' }, ...ln.spans.map((s) => ({ ...s, color: theme.dim, bold: false }))] });
        }
      });
    }
    return out;
  }

  // ── user prompt (a full-width background band, no gutter glyph) ──
  // The user's turn is the only FILLED row in the transcript. A per-line ▌ gutter was doing this
  // job before, but a glyph repeated down every wrapped row is visual noise sitting in the same
  // column as the answer text, and the model's own prose had nothing marking it at all — so the
  // eye had to read the marker to know whose words it was looking at. A background band is read
  // pre-attentively: the shape of the paragraph tells you before you read a word. Body is
  // theme.fg — the same readable tier as answers. Text is verbatim (no markdown pass).
  //
  // The band's inset lives here (two columns of leading space inside the fill) and the fill
  // itself is applied by the cell, which is the only layer that knows the terminal width.
  if (item.kind === 'user' && !item.lines) {
    const raw = stripPrompt(item.text);
    raw.split('\n').forEach((ln, i) => {
      const spans: StyledSpan[] = [
        { text: i === 0 ? `${GLYPHS.user} ` : '  ', color: theme.user, bg: theme.userBg },
        { text: ln || ' ', color: theme.fg, bg: theme.userBg },
      ];
      const inner = Math.max(4, cols - 2);
      const rows = wrapLine(`${kp}u${i}`, spans, inner);
      // A blank line still occupies a row: .split('\n') must not lose the user's blank lines, and
      // an empty wrap result would drop the row from the band entirely.
      out.push(...(rows.length ? rows : [{ key: `${kp}u${i}.0`, spans }]));
    });
    return out;
  }

  // ── assistant (markdown) ──
  if (item.kind === 'assistant' && !item.lines) {
    // the reference client vocabulary: a ⏺ bullet in a 2-col left gutter marks the assistant turn; the body
    // aligns under it (continuation rows indented 2). This is what visually distinguishes an answer
    // from a tool/system row and anchors the turn.
    const bodyLines: ViewportLine[] = [];
    parseMarkdown(item.text).forEach((b, bi) => {
      if (bi > 0) bodyLines.push({ key: `${kp}bg${bi}`, spans: [{ text: '' }] }); // one blank between blocks
      bodyLines.push(...blockToLines(b, cols - 2, theme, `${kp}b${bi}`, foldLargeTables, `/expand ${item.id}`));
    });
    // Ordinary replies read as Markdown. Only collaboration needs per-message attribution;
    // the active model is already visible in the footer.
    const spk = item.speaker;
    if (spk && spk.handle !== 'SHADOW' && !continuation) {
      out.push({
        key: `${kp}spk`,
        spans: truncateSpans([
          { text: '◆ ', color: spk.color },
          { text: spk.handle, color: spk.color, bold: true },
          { text: `  ${spk.model}`, color: theme.dim },
        ], cols),
      });
    }
    bodyLines.forEach((ln, index) => {
      const gutter: StyledSpan = !continuation && index === 0 && (!spk || spk.handle === 'SHADOW')
        ? { text: `${GLYPHS.assistant} `, color: theme.accent ?? theme.cyan }
        : { text: '  ' };
      out.push({ key: ln.key, spans: [gutter, ...ln.spans] });
    });
    return out;
  }

  // ── tool / blocked / system / banner / user / error (line-array items) ──
  const body = item.lines ?? [{ text: item.text, color, dimColor: item.dimColor, bold: item.bold }];

  // Standalone tool/blocked child (legacy sibling body, or a diff pushed without a ToolInfo
  // header). Same fold rules as the nested path: one-row ⌄ summary when collapsed.
  if ((item.kind === 'tool' || item.kind === 'blocked') && item.meta) {
    appendToolBody(out, kp, body, collapsed, theme, cols, color, item.meta);
    return out;
  }

  body.forEach((l, i) => {
    const spans = l.spans
      ? l.spans.map((span) => ({ color: l.color ?? color ?? theme.fg, dim: l.dimColor, bold: l.bold, ...span }))
      : [{ text: l.text ?? '', color: l.color ?? color, dim: l.dimColor, bold: l.bold }];
    out.push(...wrapLine(`${kp}l${i}`, spans, cols));
  });
  return out;
}

/**
 * P3-02 instrumentation — how much transcript work tool-run grouping actually does. The
 * acceptance criterion ("a spinner tick must not run transcript logic") is a claim about these
 * numbers: while a turn runs with no NEW committed lines, the memoized TUI call site hits the
 * appendable cache below and `itemsScanned` does not move. Tests snapshot deltas, never absolutes
 * (the counters are process-global and other suites share them).
 */
export const toolRunsStats = {
  /** Full O(n) passes (first computation, Ctrl-O toggle, resets, cache invalidation). */
  full: 0,
  /** Append-extensions that reused a cache (only the tail stretch re-scanned; 0 items on a pure hit). */
  incremental: 0,
  /** Cumulative item slots scanned across both paths. */
  itemsScanned: 0,
};

/**
 * Scan `items` from `start` to the end, grouping runs into `runs`. Callers must pick a `start`
 * that sits on a run boundary (index 0, or an index whose PREVIOUS item is not a collapsible
 * tool) — then the forward walk sees exactly the same maximal stretches as a from-scratch pass.
 */
function groupRunsFrom(
  items: FlattenItem[],
  start: number,
  allExpanded: boolean,
  runs: Map<number, ToolRun>,
): void {
  let i = start;
  while (i < items.length) {
    const item = items[i]!;
    const name = item.kind === 'tool' ? item.tool?.name : undefined;
    if (item.kind !== 'tool' || !name || !isCollapsibleTool(name)) {
      i++;
      continue;
    }
    // Extend over consecutive collapsible tools only — a write/shell/etc. breaks the run.
    let j = i;
    while (j < items.length) {
      const n = items[j]!.kind === 'tool' ? items[j]!.tool?.name : undefined;
      if (!n || !isCollapsibleTool(n)) break;
      j++;
    }
    const len = j - i;
    if (len >= 2) {
      let okCount = 0;
      let failCount = 0;
      let totalMs = 0;
      const kinds: Partial<Record<CollapseKind, number>> = {};
      let hint: string | undefined;
      for (let k = i; k < j; k++) {
        const t = items[k]!.tool;
        if (t) {
          if (t.ok) okCount++;
          else failCount++;
          totalMs += t.durationMs;
          const kind = collapseKind(t.name);
          kinds[kind] = (kinds[kind] ?? 0) + 1;
          if (t.arg) hint = t.arg; // last path/pattern — live "currently on …" cue
        }
      }
      for (let k = i; k < j; k++) {
        runs.set(k, {
          pos: k - i,
          len,
          okCount,
          failCount,
          totalMs,
          collapsed: !allExpanded,
          kinds,
          hint,
        });
      }
    }
    i = j;
  }
}

/**
 * Group consecutive COLLAPSIBLE tool items (reads/greps/globs/views) into runs for stacking.
 * Writes, edits, shell, agents, and network tools BREAK the group and always render as their
 * own row — so a long recon burst collapses to `⏺ Read 5 files, Grep 2 patterns` while an
 * `Update(src/foo.ts) — +12 −3` never gets buried. Returns a map keyed by item index → the run
 * descriptor, but ONLY for items in a run of ≥2 (single tools never stack).
 * `allExpanded` (Ctrl-O) flips every run's `collapsed` false at once. One pass, O(n).
 */
export function computeToolRuns(items: FlattenItem[], allExpanded: boolean): Map<number, ToolRun> {
  toolRunsStats.full++;
  toolRunsStats.itemsScanned += items.length;
  const runs = new Map<number, ToolRun>();
  groupRunsFrom(items, 0, allExpanded, runs);
  return runs;
}

/**
 * Append-only incremental state for `computeToolRunsAppendable`.
 *
 * `tailStart` is the first index of the trailing contiguous stretch of collapsible tool items
 * (`items.length` when the array does not END with one). That stretch is the ONLY region an
 * append can change: everything before it is closed by a non-collapsible item (or the start of
 * the array), so its descriptors are final until a reset replaces the whole array.
 */
export interface ToolRunsCache {
  items: readonly FlattenItem[];
  allExpanded: boolean;
  runs: Map<number, ToolRun>;
  tailStart: number;
}

/** Index of the trailing collapsible-tool stretch (items.length when the tail is not one). */
function tailStretchStart(items: FlattenItem[]): number {
  let s = items.length;
  while (s > 0) {
    const it = items[s - 1]!;
    const name = it.kind === 'tool' ? it.tool?.name : undefined;
    if (!name || !isCollapsibleTool(name)) break;
    s--;
  }
  return s;
}

/**
 * Incremental variant of `computeToolRuns` for an APPEND-ONLY transcript (the TUI's `committed`
 * array: pushLine appends; /clear and context repaints replace the array wholesale). Reuses the
 * previous cache when `items` is an extension of it — validity is an O(1) identity check at the
 * old boundary (plus the head), which is exact under the append-only invariant: a wholesale
 * replacement necessarily changes element identity and falls back to the full pass. Extending
 * only re-scans from `cache.tailStart`, so a long session pays O(new tail) per committed line
 * instead of O(transcript), and a render with NO new lines pays zero scanning. A change of
 * `allExpanded` touches every descriptor's `collapsed` flag → always a full pass.
 *
 * The returned `runs` map is the cache's own map (mutated in place on extension) — callers get
 * ONE live object, so memoized consumers never hold a stale snapshot.
 */
export function computeToolRunsAppendable(
  items: FlattenItem[],
  allExpanded: boolean,
  cache?: ToolRunsCache,
): { runs: Map<number, ToolRun>; cache: ToolRunsCache } {
  const n = cache?.items.length ?? 0;
  if (
    cache &&
    cache.allExpanded === allExpanded &&
    n <= items.length &&
    (n === 0 || (items[0] === cache.items[0] && items[n - 1] === cache.items[n - 1]))
  ) {
    toolRunsStats.incremental++;
    if (n === items.length) return { runs: cache.runs, cache }; // nothing appended: zero scanning
    toolRunsStats.itemsScanned += items.length - cache.tailStart;
    for (const k of [...cache.runs.keys()]) {
      if (k >= cache.tailStart) cache.runs.delete(k);
    }
    groupRunsFrom(items, cache.tailStart, allExpanded, cache.runs);
    const next: ToolRunsCache = { items, allExpanded, runs: cache.runs, tailStart: tailStretchStart(items) };
    return { runs: cache.runs, cache: next };
  }
  toolRunsStats.full++;
  toolRunsStats.itemsScanned += items.length;
  const runs = new Map<number, ToolRun>();
  groupRunsFrom(items, 0, allExpanded, runs);
  const next: ToolRunsCache = { items, allExpanded, runs, tailStart: tailStretchStart(items) };
  return { runs, cache: next };
}

/** True when this item has a foldable body (reasoning always; tool bodies over the threshold). */
export function itemIsCollapsible(item: {
  kind: string;
  lines?: unknown[];
  text?: string;
  tool?: unknown;
}): boolean {
  if (item.kind === 'reasoning') return true;
  if (item.kind === 'tool' || item.kind === 'blocked') {
    const n = item.lines?.length
      ?? (typeof item.text === 'string' && item.text ? item.text.split('\n').length : 0);
    // Header-only tool rows (tool info, no body) are never collapsible.
    if (n === 0) return false;
    return n > TOOL_BODY_COLLAPSE_THRESHOLD;
  }
  return false;
}

/**
 * Flatten the entire committed transcript into ViewportLines. `collapsedIds` controls which
 * collapsible items are collapsed. Memoizable per (items, cols, collapsedIds).
 */
export function flattenTranscript(
  items: FlattenItem[],
  cols: number,
  collapsedIds: Set<string | number>,
  theme: ViewportTheme,
): ViewportLine[] {
  const all: ViewportLine[] = [];
  for (const item of items) {
    const collapsed = itemIsCollapsible(item) && collapsedIds.has(item.id);
    // Large tables fold by default in the calm transcript view (same as the stock FlatItem path
    // with !showAllExpanded). Callers that want full grids pass foldLargeTables=false via flattenItem.
    all.push(...flattenItem(item, cols, collapsed, theme, false, true));
  }
  return all;
}

// ── P3-03 · epoch-independent flatten memo (F05-05) ───────────────────────────
// A <Static key={staticEpoch}> remount (Ctrl-O fold toggle, editor return, app:redraw) recreates
// EVERY FlatItem instance, so an in-component useMemo cannot survive it — before this cache the
// whole transcript was re-flattened synchronously on every remount even when nothing about the
// layout changed. This memo lives OUTSIDE the component so a remount reuses the wrap work
// whenever the layout inputs are unchanged ("Ctrl-O at unchanged width reuses wrap work").
//
// Keyed on the ITEM OBJECT, not item.id: ids restart at 0 for every TuiApp mount (lineId is a
// per-instance ref), so id keys would collide across instances in one process (tests, probes)
// and serve one transcript's rows for another's. Object identity never collides, and committed is
// append-only with entries never mutated in place, so the identity is stable for the item's whole
// lifetime and the cached rows stay valid. A WeakMap means /clear and context-repaint need no
// reset call at all — once the items leave committed and are GC'd, their entries go with them.
//
// Per item, EVERY layout variant stays cached (the inner key includes cols + collapsed), so
// Ctrl-O toggling back and forth and repainting at unchanged width re-wrap nothing either way.
export const flattenCacheStats = { hits: 0, misses: 0 };

const flattenCache = new WeakMap<FlattenItem, Map<string, ViewportLine[]>>();

function toolRunCacheKey(r: ToolRun): string {
  return `${r.pos}.${r.len}.${r.okCount}.${r.failCount}.${r.totalMs}.${r.collapsed ? 1 : 0}.${r.hint ?? ''}.${JSON.stringify(r.kinds)}`;
}

/** Snapshot the palette VALUES into the variant key. The theme object handed in (tui.tsx's
 *  PIN_THEME) is a bundle of getters over the mutable `C` palette — `/theme` is an in-place
 *  Object.assign(C, …), so the theme REFERENCE never changes while its colors do. A
 *  reference-compare (`hit.theme === theme`) would therefore serve pre-switch rows forever after
 *  a theme change; reading the values at key time makes a palette swap invalidate every variant. */
function themeSig(t: ViewportTheme): string {
  return `${t.fg},${t.dim},${t.green},${t.cyan},${t.yellow},${t.red},${t.purple},${t.codeBg ?? ''},${t.bright ?? ''},${t.user ?? ''},${t.accent ?? ''}`;
}

/**
 * `flattenItem` with the epoch-independent memo. The variant key covers every input that changes
 * the wrapped output: (tight, cols, collapsed, continuation, foldLargeTables, toolRun descriptor,
 * palette values). Returns the SAME array instance on a hit.
 */
export function flattenItemCached(
  item: FlattenItem,
  cols: number,
  collapsed: boolean,
  theme: ViewportTheme,
  continuation = false,
  foldLargeTables = false,
  toolRun?: ToolRun,
): ViewportLine[] {
  const sig = `${item.tight ? 1 : 0}|${cols}|${collapsed ? 1 : 0}|${continuation ? 1 : 0}|${foldLargeTables ? 1 : 0}|${toolRun ? toolRunCacheKey(toolRun) : ''}|${themeSig(theme)}`;
  let variants = flattenCache.get(item);
  if (variants) {
    const hit = variants.get(sig);
    if (hit) {
      flattenCacheStats.hits++;
      return hit;
    }
  } else {
    variants = new Map();
    flattenCache.set(item, variants);
  }
  flattenCacheStats.misses++;
  const lines = flattenItem(item, cols, collapsed, theme, continuation, foldLargeTables, toolRun);
  variants.set(sig, lines);
  return lines;
}

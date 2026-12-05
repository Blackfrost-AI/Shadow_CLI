/**
 * Extracted Pi-TUI helpers for ShadowApp — keeps `src/app/app.ts` lean and modular
 * while providing full pi-tui@1.8.0 native features (clipboard copy/paste, non-resetting
 * search highlights, argv-safe external editor, neutral ImageBlock, error hints, PiGate).
 */
import { spawnSync } from 'node:child_process';
import type { EditorTheme, SelectListTheme, TuiAltScreenOptions } from '@earendil-works/pi-tui';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { ApprovalDecision, ApprovalGate, ApprovalRequest } from '../agent/approval.js';
import type { ContentBlock } from '../provider/provider.js';
import type { FlattenItem } from '../tui/flatten.js';
import { C } from '../tui/theme.js';
import { openEditorFile } from '../tui/externalEditor.js';
import { copyToClipboard, readClipboard } from '../util/clipboard.js';
import { providerErrorHint } from '../util/errorHints.js';
import { openExternalUrl } from '../util/openLink.js';
import { redactString } from '../util/redact.js';
import { sanitizeTerminalEscapes } from '../util/scrub.js';
import { capBody, type ToolDetail } from './activity.js';
import { RESET, fgAnsi, style } from './ansi.js';

/**
 * FIFO interactive approval gate. Supports concurrent gated calls without orphaning resolvers
 * and fails closed ('deny') on pre-aborted or mid-flight aborted signals.
 */
export class PiGate implements ApprovalGate {
  private queue: Array<{ req: ApprovalRequest; resolve: (d: ApprovalDecision) => void }> = [];
  show: (req: ApprovalRequest | null) => void = () => {};

  request(req: ApprovalRequest): Promise<ApprovalDecision> {
    if (req.signal?.aborted) return Promise.resolve('deny');
    return new Promise<ApprovalDecision>((resolve) => {
      const entry = { req, resolve };
      this.queue.push(entry);
      req.signal?.addEventListener('abort', () => this.drop(entry), { once: true });
      if (this.queue.length === 1) this.show(req);
    });
  }

  respond(d: ApprovalDecision): void {
    const head = this.queue.shift();
    if (!head) return;
    this.show(this.queue[0]?.req ?? null);
    head.resolve(d);
  }

  private drop(entry: { req: ApprovalRequest }): void {
    const i = this.queue.findIndex((e) => e === entry);
    if (i < 0) return;
    const wasHead = i === 0;
    const removed = this.queue.splice(i, 1)[0];
    removed?.resolve('deny');
    if (wasHead) this.show(this.queue[0]?.req ?? null);
  }

  get awaiting(): boolean {
    return this.queue.length > 0;
  }

  cancel(): void {
    const pending = this.queue.splice(0);
    this.show(null);
    for (const entry of pending) entry.resolve('deny');
  }
}

/** Build native pi-tui@1.8.0 TuiAltScreenOptions: non-resetting search styles, redacted clipboard
 *  selection copy (with trailing whitespace stripped), right-click paste, and clickable links. */
export function buildAltScreenOptions(opts: {
  linkClickOpen?: boolean;
  onRightClickPaste?: (text: string) => void;
}): TuiAltScreenOptions {
  return {
    // Non-resetting ANSI toggles so search highlights don't blow away surrounding row styling.
    searchMatchStyle: (text) => `\x1b[4m${fgAnsi(C.cyan)}${text}\x1b[24;39m`,
    searchCurrentMatchStyle: (text) => `\x1b[1;7m${text}\x1b[22;27m`,
    searchNavigationButtonStyle: (text, hovered) =>
      hovered ? `\x1b[1;7m${fgAnsi(C.accent)}${text}\x1b[22;27;39m` : style.fg(C.accent, text),
    scrollToEndIndicator: () => style.fg(C.accent, ' ↓ Latest · End '),
    openUrl: opts.linkClickOpen ? (url: string) => void openExternalUrl(url) : undefined,
    copySelection: async (raw: string) => {
      // Strip trailing padding spaces from full-bleed rows and redact any credentials before
      // placing selected text onto the system clipboard.
      const cleaned = raw
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/, ''))
        .join('\n');
      const safe = redactString(cleaned);
      const ok = await copyToClipboard(safe);
      return ok ? true : 'Clipboard helper unavailable';
    },
    onRightClickPaste: opts.onRightClickPaste
      ? () => {
          void readClipboard().then((text) => {
            if (text) opts.onRightClickPaste!(text);
          });
        }
      : undefined,
  };
}

/** Build provider-neutral ImageBlock array for queued /image attachments. */
export function buildTurnImageBlocks(
  images: ReadonlyArray<{ mediaType: string; data: string }>,
): ContentBlock[] {
  return images.map((im) => ({
    type: 'image' as const,
    mediaType: im.mediaType,
    data: im.data,
  }));
}

/** Sanitize an error message and attach any actionable provider recovery hint. */
export function formatErrorWithHint(rawMessage: string): { main: string; hint: string | null } {
  const clean = sanitizeTerminalEscapes(rawMessage, false);
  const hint = providerErrorHint(rawMessage);
  return {
    main: `  ! ${clean}`,
    hint: hint ? `  ↳ ${sanitizeTerminalEscapes(hint, false)}` : null,
  };
}

/** Parse a `$VISUAL` / `$EDITOR` command string into argv without invoking a shell. */
export function parseEditorCommand(cmd: string): { bin: string; args: string[] } {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i]!;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else if (ch === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i]!;
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  const [bin = 'vi', ...args] = tokens;
  return { bin, args };
}

/** Open `draft` in the user's editor using argv-safe `spawnSync` (no `shell: true`). */
export function launchExternalEditorSync(
  editorCmd: string,
  draft: string,
): { ok: true; text: string } | { ok: false; error: string } {
  const session = openEditorFile(draft);
  try {
    const { bin, args } = parseEditorCommand(editorCmd);
    const res = spawnSync(bin, [...args, session.file], { stdio: 'inherit', shell: false });
    if (res.error) return { ok: false, error: res.error.message };
    return { ok: true, text: session.read() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally {
    session.cleanup();
  }
}

export function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return visibleWidth(flat) > max ? truncateToWidth(flat, Math.max(4, max), '…') : flat;
}

export function previewOf(input: unknown): string {
  const o = input as Record<string, unknown> | undefined;
  if (o && typeof o === 'object') {
    if (typeof o.command === 'string') return `$ ${oneLine(o.command, 80)}`;
    if (typeof o.path === 'string') return o.path;
    if (typeof o.url === 'string') return o.url;
    if (typeof o.pattern === 'string') return o.pattern;
  }
  return '';
}

export function selectListTheme(): SelectListTheme {
  return {
    selectedPrefix: (t) => fgAnsi(C.cyan) + t + RESET,
    selectedText: (t) => '\x1b[1m' + fgAnsi(C.fg) + t + RESET,
    description: (t) => fgAnsi(C.dim) + t + RESET,
    scrollInfo: (t) => fgAnsi(C.dim) + t + RESET,
    noMatch: (t) => fgAnsi(C.dim) + t + RESET,
  };
}

export function editorTheme(): EditorTheme {
  return {
    borderColor: (s: string) => fgAnsi(C.border ?? C.dim) + s + RESET,
    selectList: selectListTheme(),
  };
}

/** Pure tool-end payload builder for both the /activity ledger and the committed transcript item. */
export function buildToolCommitPayload(
  call: { id?: string; name: string; input?: unknown },
  result: {
    ok: boolean;
    summary?: string;
    data?: unknown;
    meta?: {
      durationMs?: number;
      diff?: { tag: string; text: string }[];
      findings?: { body: string; severity?: 'info' | 'warn' | 'error' }[];
    };
  } | undefined,
  n: number,
  turn: number,
): {
  detail: ToolDetail;
  item: Partial<FlattenItem> & { text: string };
  capturedGrep: { callId: string; bodies: string[] } | null;
} {
  let capturedGrep: { callId: string; bodies: string[] } | null = null;
  const input = (call.input ?? {}) as Record<string, unknown>;
  const rawArg =
    typeof input.command === 'string'
      ? oneLine(input.command, 200)
      : typeof input.path === 'string'
        ? input.path
        : typeof input.pattern === 'string'
          ? input.pattern
          : typeof input.url === 'string'
            ? input.url
            : undefined;
  const arg = rawArg === undefined ? undefined : sanitizeTerminalEscapes(rawArg, false);
  const summary = sanitizeTerminalEscapes(oneLine(String(result?.summary ?? (result?.ok ? 'ok' : 'failed')), 120), false);
  const durationMs = Number(result?.meta?.durationMs ?? 0);

  const sd = result?.data as { stdout?: string; stderr?: string; answer?: string } | undefined;
  const shellOut = [sd?.stdout ?? '', sd?.stderr ?? ''].join('\n').replace(/^\n+|\n+$/g, '');
  const diff = result?.meta?.diff;
  let body: string[] | undefined;
  let meta: string | undefined;
  if (shellOut.trim()) {
    meta = 'output';
    body = capBody(shellOut.split('\n'));
  } else if (diff?.length) {
    meta = 'diff';
    body = capBody(diff.map((d) => `${d.tag} ${d.text}`));
  } else if (call.name === 'agent' && sd?.answer?.trim()) {
    meta = 'answer';
    body = capBody(sd.answer.split('\n'));
  } else if (call.name === 'grep') {
    const findings = (result?.meta?.findings ?? [])
      .filter((finding) => (finding.severity ?? 'info') === 'info' && finding.body.trim())
      .map((finding) => finding.body);
    if (findings.length) {
      meta = 'output';
      body = capBody(findings.flatMap((finding) => finding.split('\n')));
      if (call.id) capturedGrep = { callId: call.id, bodies: findings };
    }
  }
  if (body) body = body.map((l) => sanitizeTerminalEscapes(l, meta !== 'answer'));

  let inputJson: string | undefined;
  try {
    const j = JSON.stringify(call.input ?? {}, null, 2);
    if (j && j !== '{}') {
      const capped = j.length > 400 ? j.slice(0, 400) + '…' : j;
      inputJson = sanitizeTerminalEscapes(capped, false);
    }
  } catch {
    inputJson = undefined;
  }

  const safeName = sanitizeTerminalEscapes(call.name, false);
  return {
    capturedGrep,
    detail: { n, turn, name: safeName, arg, ok: !!result?.ok, durationMs, summary, inputJson, body, meta },
    item: {
      kind: 'tool',
      text: '',
      tool: { name: safeName, arg, ok: !!result?.ok, durationMs, summary },
      lines: body?.map((l) => ({
        text: l,
        color: meta === 'diff' ? (l.startsWith('+') ? C.green : l.startsWith('-') ? C.red : undefined) : undefined,
        dimColor: meta !== 'diff' || !/^[+-]/.test(l),
      })),
      meta,
    },
  };
}

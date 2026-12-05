/**
 * Pure approval-time diff builder for permission dialogs (F10-04).
 *
 * Extracted from overlays.tsx so both the Shadow Pi-TUI dialog (`src/app/dialogs.ts`)
 * and the legacy Ink overlay (`src/tui/overlays.tsx`) share one implementation without
 * pulling React/Ink into the default Pi-TUI path.
 */
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { diffLines, type DiffLine } from '../util/diff.js';
import { formatDiffStats } from './format.js';
import { isWriteTool } from './toolDisplay.js';
import { approvalText } from '../util/approvalText.js';

export interface ApprovalDiff {
  /** Operative fields only (`edit_file src/a.ts`) — the model-writable description is excluded. */
  header: string;
  /** `+N −M` over the WHOLE change, so the stat stays honest when the body is capped. */
  stats: string;
  /** At most the requested cap, sanitized to single-row text. */
  lines: DiffLine[];
  /** Diff lines elided beyond the cap. */
  hidden: number;
}

const APPROVAL_DIFF_WORK_CAP = 400;

function defaultRead(path: string): string | null {
  try {
    const abs = isAbsolute(path) ? path : resolvePath(process.cwd(), path);
    if (statSync(abs).size > 2_000_000) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function cleanDiffText(s: string): string {
  return approvalText(s.replace(/\t/g, '  '));
}

function fileDiffOf(
  name: string,
  input: Record<string, unknown>,
  readFile: (path: string) => string | null,
): { header: string; lines: DiffLine[] } | null {
  const bound = { maxLines: APPROVAL_DIFF_WORK_CAP };
  if (name === 'edit_file') {
    const { path, old_string: oldS, new_string: newS } = input;
    if (typeof oldS !== 'string' || typeof newS !== 'string') return null;
    return { header: `edit_file ${typeof path === 'string' ? path : ''}`, lines: diffLines(oldS, newS, bound) };
  }
  if (name === 'multi_edit') {
    const { path, edits } = input;
    if (!Array.isArray(edits) || edits.length === 0) return null;
    const lines: DiffLine[] = [];
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i] as Record<string, unknown> | null | undefined;
      const o = e?.old_string;
      const n = e?.new_string;
      if (typeof o !== 'string' || typeof n !== 'string') return null;
      if (edits.length > 1) lines.push({ tag: ' ', text: `— edit ${i + 1}/${edits.length} —` });
      lines.push(...diffLines(o, n, bound));
      if (lines.length >= APPROVAL_DIFF_WORK_CAP) break;
    }
    const suffix = edits.length > 1 ? ` (${edits.length} edits)` : '';
    return { header: `multi_edit ${typeof path === 'string' ? path : ''}${suffix}`, lines };
  }
  if (name === 'write_file') {
    const { path, content } = input;
    if (typeof path !== 'string' || typeof content !== 'string') return null;
    const old = readFile(path);
    if (old === null) {
      const ls = content.split('\n');
      if (ls.length > 1 && ls[ls.length - 1] === '') ls.pop();
      return {
        header: `write_file ${path}`,
        lines: ls.slice(0, APPROVAL_DIFF_WORK_CAP).map((text) => ({ tag: '+' as const, text })),
      };
    }
    return { header: `write_file ${path}`, lines: diffLines(old, content, bound) };
  }
  const patch = input.patch;
  if (typeof patch !== 'string' || !patch.trim()) return null;
  const lines: DiffLine[] = [];
  const files: string[] = [];
  for (const raw of patch.replace(/\r\n/g, '\n').split('\n')) {
    if (raw.startsWith('*** Begin Patch') || raw.startsWith('*** End Patch')) continue;
    const fileHdr = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(raw);
    if (fileHdr) files.push(fileHdr[1]!.trim());
    if (raw.startsWith('+')) lines.push({ tag: '+', text: raw.slice(1) });
    else if (raw.startsWith('-')) lines.push({ tag: '-', text: raw.slice(1) });
    else if (raw.startsWith(' ')) lines.push({ tag: ' ', text: raw.slice(1) });
    else lines.push({ tag: ' ', text: raw });
    if (lines.length >= APPROVAL_DIFF_WORK_CAP) break;
  }
  while (lines.length && lines[lines.length - 1]!.tag === ' ' && lines[lines.length - 1]!.text === '') lines.pop();
  if (lines.length === 0) return null;
  const header = files.length === 1 ? `apply_patch ${files[0]!}` : `apply_patch (${files.length} files)`;
  return { header, lines };
}

/** Build the bounded approval-time diff for a pending file-mutating call; null → caller keeps
 *  the one-line preview (non-file tool, malformed input, no net change, or tiny cap). */
export function buildApprovalDiff(
  call: { name: string; input: unknown } | undefined,
  maxLines: number,
  readFile: (path: string) => string | null = defaultRead,
): ApprovalDiff | null {
  if (!call || maxLines < 1 || !isWriteTool(call.name)) return null;
  if (!call.input || typeof call.input !== 'object') return null;
  try {
    const built = fileDiffOf(call.name, call.input as Record<string, unknown>, readFile);
    if (!built || built.lines.length === 0) return null;
    if (call.name !== 'apply_patch' && !built.lines.some((l) => l.tag !== ' ')) return null;
    const stats = formatDiffStats(built.lines.map((l) => ({ text: `${l.tag} ${l.text}` })));
    const shown = built.lines.slice(0, maxLines).map((l) => ({ tag: l.tag, text: cleanDiffText(l.text) }));
    return {
      header: approvalText(built.header).replace(/\s+/g, ' ').trim(),
      stats,
      lines: shown,
      hidden: built.lines.length - shown.length,
    };
  } catch {
    return null;
  }
}

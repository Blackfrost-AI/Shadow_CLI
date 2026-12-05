/**
 * `apply_patch` — the Codex/Grok edit grammar, as a first-class Shadow tool.
 *
 * Codex and Grok models are trained to edit files by emitting a single patch envelope
 * (`*** Begin Patch` … `*** End Patch`) rather than str_replace-style edits. Without a
 * landing spot, such a patch is either rejected as an unknown tool or silently committed
 * as prose with no file written. This tool parses that grammar and applies it
 * ALL-OR-NOTHING: every file op is planned and validated first; if any hunk fails to
 * locate, nothing is written.
 *
 * Grammar (carved from the 0.141.0 Codex / 0.2.59 Grok binaries):
 *   *** Begin Patch
 *   *** Add File: <path>          { +line }
 *   *** Delete File: <path>
 *   *** Update File: <path>       [ *** Move to: <newpath> ] { @@ [ctx] { " "|"+"|"-" line } }
 *   *** End Patch
 */
import { readFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Tool, ToolResult } from './types.js';
import { ok, fail } from './types.js';
import { resolveWithin } from '../safety/workspaceJail.js';
import { atomicWrite } from './util.js';
import { saveCheckpoint, saveCheckpointAbsent } from '../state/checkpoints.js';
import { diffLines, type DiffLine } from '../util/diff.js';
import { formatAfterWrite } from '../agent/formatter.js';

// ── grammar markers ──────────────────────────────────────────────────────────
const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const ADD = '*** Add File: ';
const DELETE = '*** Delete File: ';
const UPDATE = '*** Update File: ';
const MOVE = '*** Move to: ';
const EOF_MARKER = '*** End of File';

// ── parsed shapes ─────────────────────────────────────────────────────────────
export type HunkLine = { type: 'context' | 'add' | 'remove'; text: string };
export interface Hunk {
  header?: string;
  lines: HunkLine[];
}
export type PatchOp =
  | { kind: 'add'; path: string; lines: string[] }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo?: string; hunks: Hunk[] };

export type ParseResult = { ok: true; ops: PatchOp[] } | { ok: false; error: string };

const isMarker = (l: string): boolean =>
  l.startsWith(ADD) || l.startsWith(DELETE) || l.startsWith(UPDATE) || l === END || l.startsWith(BEGIN);

/** Parse patch text into file operations. Pure. */
export function parsePatch(text: string): ParseResult {
  const all = text.replace(/\r\n/g, '\n').split('\n');
  // Find the Begin marker; ignore any leading prose/fence.
  let i = all.findIndex((l) => l.trimEnd() === BEGIN || l.startsWith(BEGIN));
  if (i === -1) return { ok: false, error: `patch must start with '${BEGIN}'` };
  i += 1;

  const ops: PatchOp[] = [];
  while (i < all.length) {
    const line = all[i]!;
    if (line.trimEnd() === END || line.startsWith(END)) return { ok: true, ops };
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    if (line.startsWith(ADD)) {
      const path = line.slice(ADD.length).trim();
      i += 1;
      const lines: string[] = [];
      while (i < all.length && !isMarker(all[i]!)) {
        const l = all[i]!;
        lines.push(l.startsWith('+') ? l.slice(1) : l); // lenient: strip + if present
        i += 1;
      }
      ops.push({ kind: 'add', path, lines });
      continue;
    }

    if (line.startsWith(DELETE)) {
      ops.push({ kind: 'delete', path: line.slice(DELETE.length).trim() });
      i += 1;
      continue;
    }

    if (line.startsWith(UPDATE)) {
      const path = line.slice(UPDATE.length).trim();
      i += 1;
      let moveTo: string | undefined;
      if (i < all.length && all[i]!.startsWith(MOVE)) {
        moveTo = all[i]!.slice(MOVE.length).trim();
        i += 1;
      }
      const hunks: Hunk[] = [];
      let cur: Hunk | undefined;
      while (i < all.length && !isMarker(all[i]!)) {
        const l = all[i]!;
        if (l.startsWith('@@')) {
          cur = { header: l.slice(2).trim() || undefined, lines: [] };
          hunks.push(cur);
        } else if (l === EOF_MARKER) {
          // end-of-file hint — no content
        } else {
          if (!cur) {
            cur = { lines: [] };
            hunks.push(cur);
          }
          if (l.startsWith('+')) cur.lines.push({ type: 'add', text: l.slice(1) });
          else if (l.startsWith('-')) cur.lines.push({ type: 'remove', text: l.slice(1) });
          else if (l.startsWith(' ')) cur.lines.push({ type: 'context', text: l.slice(1) });
          else cur.lines.push({ type: 'context', text: l }); // lenient: blank/unprefixed → context
        }
        i += 1;
      }
      if (hunks.length === 0) return { ok: false, error: `Update File "${path}" has no hunks` };
      ops.push({ kind: 'update', path, moveTo, hunks });
      continue;
    }

    return { ok: false, error: `unexpected line in patch: ${JSON.stringify(line.slice(0, 80))}` };
  }
  return { ok: false, error: `patch must end with '${END}'` };
}

// ── hunk application (fuzzy context matching ≈ Codex seek_sequence) ────────────
type EqFn = (a: string, b: string) => boolean;
const EQ: EqFn[] = [
  (a, b) => a === b,
  (a, b) => a.replace(/\s+$/, '') === b.replace(/\s+$/, ''), // trailing-ws tolerant
  (a, b) => a.trim() === b.trim(), // full-trim tolerant
];

function matchAt(hay: string[], needle: string[], at: number, eq: EqFn): boolean {
  for (let k = 0; k < needle.length; k++) if (!eq(hay[at + k]!, needle[k]!)) return false;
  return true;
}

/** Find `needle` as a contiguous run in `hay` at/after `start`, returning position + match tier. */
function seekSequenceWithTier(hay: string[], needle: string[], start: number): { at: number; tier: number } {
  if (needle.length === 0) return { at: start, tier: 0 };
  for (let tier = 0; tier < EQ.length; tier++) {
    const eq = EQ[tier]!;
    for (let i = Math.max(0, start); i + needle.length <= hay.length; i++) {
      if (matchAt(hay, needle, i, eq)) return { at: i, tier };
    }
  }
  return { at: -1, tier: -1 };
}

/** Find `needle` as a contiguous run in `hay` at/after `start`, exact then whitespace-fuzzy. -1 if none. */
export function seekSequence(hay: string[], needle: string[], start: number): number {
  return seekSequenceWithTier(hay, needle, start).at;
}

/** Compute uniform indent delta when a full-trim fuzzy match (`tier === 2`) aligned an indented block. */
function computeIndentDelta(origLines: string[], hunkOldLines: string[]): { addPrefix: string; stripLen: number } | null {
  let addPrefix: string | null = null;
  let stripLen: number | null = null;
  for (let k = 0; k < hunkOldLines.length; k++) {
    const orig = origLines[k]!;
    const hunk = hunkOldLines[k]!;
    if (orig.trim() === '' || hunk.trim() === '') continue;
    const origIndent = orig.match(/^[ \t]*/)?.[0] ?? '';
    const hunkIndent = hunk.match(/^[ \t]*/)?.[0] ?? '';
    if (origIndent.startsWith(hunkIndent)) {
      const extra = origIndent.slice(hunkIndent.length);
      if (stripLen !== null && stripLen > 0) return null;
      if (addPrefix === null) addPrefix = extra;
      else if (addPrefix !== extra) return null;
      stripLen = 0;
    } else if (hunkIndent.startsWith(origIndent)) {
      const rm = hunkIndent.length - origIndent.length;
      if (addPrefix !== null && addPrefix.length > 0) return null;
      if (stripLen === null) stripLen = rm;
      else if (stripLen !== rm) return null;
      addPrefix = '';
    } else {
      return null;
    }
  }
  if ((addPrefix && addPrefix.length > 0) || (stripLen && stripLen > 0)) {
    return { addPrefix: addPrefix ?? '', stripLen: stripLen ?? 0 };
  }
  return null;
}

export type ApplyResult = { ok: true; content: string } | { ok: false; error: string };

/** Apply a file's hunks to its content. Pure — no fs. */
export function applyHunks(content: string, hunks: Hunk[]): ApplyResult {
  // Preserve the file's line-ending style: work in LF internally (so context lines and patch-supplied
  // added lines are compared/stored uniformly), then rejoin with the detected EOL. Without this a CRLF
  // file ends up with CRLF context lines and LF added/edited lines (mixed endings).
  const crlf = /\r\n/.test(content);
  const eol = crlf ? '\r\n' : '\n';
  const endsNl = /\r?\n$/.test(content);
  const norm = content.replace(/\r\n/g, '\n');
  const lines = norm === '' ? [] : (endsNl ? norm.slice(0, -1) : norm).split('\n');
  let cursor = 0;

  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter((l) => l.type !== 'add').map((l) => l.text);

    if (oldLines.length === 0) {
      // Pure insertion: after the header's context line if we can find it, else append.
      const adds = hunk.lines.map((l) => l.text);
      let at = lines.length;
      if (hunk.header) {
        const h = seekSequence(lines, [hunk.header], cursor);
        if (h !== -1) at = h + 1;
      }
      lines.splice(at, 0, ...adds);
      cursor = at + adds.length;
      continue;
    }

    const { at, tier } = seekSequenceWithTier(lines, oldLines, cursor);
    if (at === -1) {
      const ctx = oldLines.slice(0, 3).join(' / ');
      return { ok: false, error: `could not locate context to patch (near: ${JSON.stringify(ctx)})` };
    }
    // When full-trim fuzzy matching (`tier === 2`) aligned an indented block, shift added lines by
    // the uniform leading-whitespace delta so Python/YAML/indented code doesn't lose indentation.
    const indentDelta = tier === 2 ? computeIndentDelta(lines.slice(at, at + oldLines.length), oldLines) : null;
    // Rebuild the region: keep ORIGINAL context lines verbatim (preserve their whitespace),
    // drop removed lines, insert added lines. Only the +/- deltas change the file.
    const seg: string[] = [];
    let p = at;
    for (const hl of hunk.lines) {
      if (hl.type === 'context') seg.push(lines[p++]!);
      else if (hl.type === 'remove') p++;
      else {
        let addedText = hl.text;
        if (indentDelta && addedText.trim() !== '') {
          if (indentDelta.addPrefix) addedText = indentDelta.addPrefix + addedText;
          else if (indentDelta.stripLen > 0 && /^[ \t]+/.test(addedText)) {
            const lead = addedText.match(/^[ \t]*/)?.[0] ?? '';
            addedText = addedText.slice(Math.min(indentDelta.stripLen, lead.length));
          }
        }
        seg.push(addedText);
      }
    }
    lines.splice(at, oldLines.length, ...seg);
    cursor = at + seg.length;
  }

  if (lines.length === 0) return { ok: true, content: '' };
  return { ok: true, content: lines.join(eol) + (endsNl ? eol : '') };
}

// ── the tool ──────────────────────────────────────────────────────────────────
const inputSchema = z.object({
  patch: z
    .string()
    .min(1)
    .describe(
      'A patch in the codex patch format. Envelope: `*** Begin Patch` … `*** End Patch`. Inside, one or ' +
        'more file ops, each starting with a header: `*** Add File: <path>` (every following line is a `+` line ' +
        'with the initial contents), `*** Delete File: <path>` (nothing follows), or `*** Update File: <path>` ' +
        '(optionally then `*** Move to: <newpath>`, then `@@` hunks whose lines start with ` ` context, `+` ' +
        'added, or `-` removed). Paths stay inside the workspace. Applied all-or-nothing.',
    ),
});
type ApplyPatchInput = z.infer<typeof inputSchema>;

export interface ApplyPatchData {
  added: number;
  updated: number;
  deleted: number;
  files: string[];
}

type WriteAction = { kind: 'write'; abs: string; rel: string; before: string; after: string };
type DeleteAction = { kind: 'delete'; abs: string; rel: string };
type Action = WriteAction | DeleteAction;

export const applyPatch: Tool<ApplyPatchInput, ApplyPatchData> = {
  name: 'apply_patch',
  description:
    'Apply a multi-file patch in the codex patch format (`*** Begin Patch` … `*** End Patch`, with ' +
    '`*** Add File:` / `*** Update File:` / `*** Delete File:` sections). The standard edit grammar for ' +
    'Codex/GPT-5 and Grok models. Applied all-or-nothing — if any hunk does not match, nothing is written. ' +
    'For single targeted edits, edit_file is also available.',
  risk: 'write',
  inputSchema,
  async run(input, ctx): Promise<ToolResult<ApplyPatchData>> {
    const start = Date.now();
    const F = (code: string, msg: string) => fail('apply_patch', 'write', Date.now() - start, code, msg);

    const parsed = parsePatch(input.patch);
    if (!parsed.ok) return F('bad_patch', parsed.error);

    const roots = [ctx.workspaceRoot, ...(ctx.additionalRoots ?? [])];
    const resolve = (p: string): string | null => {
      try {
        return resolveWithin(roots, p);
      } catch {
        return null;
      }
    };

    // Plan every op in memory first (all-or-nothing): a single failure writes nothing.
    const actions: Action[] = [];
    // Overlay of planned content per path (null = planned-deleted), so multiple ops on the
    // same file in one patch stack on each other instead of each reading stale disk.
    const pending = new Map<string, string | null>();
    const plannedExists = (p: string): boolean => (pending.has(p) ? pending.get(p) !== null : existsSync(p));
    let added = 0,
      updated = 0,
      deleted = 0;
    for (const op of parsed.ops) {
      const abs = resolve(op.path);
      if (!abs) return F('outside_workspace', `path "${op.path}" is outside the workspace`);

      if (op.kind === 'add') {
        if (plannedExists(abs)) return F('exists', `Add File: "${op.path}" already exists`);
        const content = op.lines.length ? op.lines.join('\n') + '\n' : '';
        actions.push({ kind: 'write', abs, rel: op.path, before: '', after: content });
        pending.set(abs, content);
        added += 1;
      } else if (op.kind === 'delete') {
        if (!plannedExists(abs)) return F('not_found', `Delete File: "${op.path}" does not exist`);
        // F07-11: deleting a file that exists ON DISK is a destructive write on that file and
        // gets the same read-before-write contract as edit_file. (A file created earlier in
        // THIS patch is exempt — the patch authored it, so it is already known.) The old code
        // ran check() on updates and nothing on deletes, so apply_patch could blind-delete a
        // file the model had never read.
        if (!pending.has(abs) && ctx.readTracker && !ctx.readTracker.hasSeen(abs)) {
          return F(
            'read_required',
            `You must use the read_file tool on "${op.path}" before deleting it. (Exact string match alone is not sufficient — read it in this conversation first.)`,
          );
        }
        actions.push({ kind: 'delete', abs, rel: op.path });
        pending.set(abs, null);
        deleted += 1;
      } else {
        // Baseline = latest planned content for this path, else disk.
        let before: string;
        if (pending.has(abs)) {
          const cur = pending.get(abs);
          if (cur == null) return F('not_found', `Update File: "${op.path}" was deleted earlier in this patch`);
          before = cur;
        } else {
          try {
            before = readFileSync(abs, 'utf8');
          } catch (e) {
            return F('not_found', `Update File: "${op.path}" could not be read: ${(e as Error).message}`);
          }
          // F07-11: the same read-before-write contract edit_file enforces — hasSeen BEFORE the
          // mtime check, edit_file's exact error shape. The old code called check() only, which
          // catches a file that CHANGED since it was read but not one that was NEVER read: an
          // apply_patch hunk could rewrite a file the model had never seen this run. Files the
          // patch itself created earlier (the `pending.has(abs)` branch above) stay exempt.
          if (ctx.readTracker && !ctx.readTracker.hasSeen(abs)) {
            return F(
              'read_required',
              `You must use the read_file tool on "${op.path}" before patching it. (Exact string match alone is not sufficient — read it in this conversation first.)`,
            );
          }
          const guard = ctx.readTracker?.check(abs);
          if (guard && !guard.ok) return F('read_required', guard.reason);
        }
        const applied = applyHunks(before, op.hunks);
        if (!applied.ok) return F('hunk_failed', `Update File "${op.path}": ${applied.error}`);

        if (op.moveTo) {
          const destAbs = resolve(op.moveTo);
          if (!destAbs) return F('outside_workspace', `Move to "${op.moveTo}" is outside the workspace`);
          if (destAbs !== abs && plannedExists(destAbs)) {
            return F('exists', `Move to "${op.moveTo}" — destination already exists (would overwrite)`);
          }
          actions.push({ kind: 'write', abs: destAbs, rel: op.moveTo, before, after: applied.content });
          pending.set(destAbs, applied.content);
          if (destAbs !== abs) {
            actions.push({ kind: 'delete', abs, rel: op.path });
            pending.set(abs, null);
          }
        } else {
          actions.push({ kind: 'write', abs, rel: op.path, before, after: applied.content });
          pending.set(abs, applied.content);
        }
        updated += 1;
      }
    }

    const touched = [...new Set(actions.map((a) => a.rel))];
    if (ctx.dryRun) {
      return ok('apply_patch', 'write', Date.now() - start, `[dry-run] would apply patch: +${added} ~${updated} -${deleted} (${touched.join(', ')}).`, {
        added,
        updated,
        deleted,
        files: touched,
      });
    }

    // Execute. Planning validated everything, so a failure here is unexpected I/O — roll back
    // every change made so far so the patch stays all-or-nothing on disk too.
    const diff: DiffLine[] = [];
    const undo: Array<() => void> = [];
    try {
      for (const a of actions) {
        if (a.kind === 'write') {
          const prior = existsSync(a.abs) ? readFileSync(a.abs, 'utf8') : null;
          // apply_patch wrote NO checkpoint either — and its in-memory `undo` stack only survives
          // this call, so a deleted file was unrecoverable the moment the tool returned while
          // /rewind still reported success. Record the pre-patch state (or its ABSENCE, so a
          // rewind can delete a file the patch created).
          if (ctx.checkpoint) {
            if (prior === null) saveCheckpointAbsent(ctx.workspaceRoot, ctx.checkpoint.sessionId, ctx.checkpoint.turn, a.abs);
            else saveCheckpoint(ctx.workspaceRoot, ctx.checkpoint.sessionId, ctx.checkpoint.turn, a.abs, prior);
          }
          mkdirSync(dirname(a.abs), { recursive: true });
          atomicWrite(a.abs, a.after);
          undo.push(() => (prior === null ? unlinkSync(a.abs) : atomicWrite(a.abs, prior)));
          // markRead only records the mtime; markSeen is what authorizes a LATER edit. write_file
          // and multi_edit both do both, and apply_patch alone skipping markSeen meant its own
          // output could not be edited or deleted afterwards — the next call was refused with
          // "read it first" for a file the tool had just created (the in-patch exemption only
          // covers ops inside the SAME patch).
          ctx.readTracker?.markRead(a.abs);
          ctx.readTracker?.markSeen(a.abs);
          const d = diffLines(a.before, a.after);
          if (d.length) diff.push({ tag: ' ', text: `--- ${a.rel}` }, ...d);
        } else {
          const prior = existsSync(a.abs) ? readFileSync(a.abs, 'utf8') : null;
          if (ctx.checkpoint && prior !== null) {
            saveCheckpoint(ctx.workspaceRoot, ctx.checkpoint.sessionId, ctx.checkpoint.turn, a.abs, prior);
          }
          try {
            unlinkSync(a.abs);
          } catch {
            /* already gone — the desired end state */
          }
          if (prior !== null) undo.push(() => atomicWrite(a.abs, prior));
        }
      }
    } catch (e) {
      for (const revert of undo.reverse()) {
        try {
          revert();
        } catch {
          /* best-effort rollback */
        }
      }
      return F('write_failed', `patch write failed (rolled back): ${(e as Error).message}`);
    }

    // Auto-format after write (plan 2.1, v1): format every file the patch WROTE (never the
    // deletes), after the whole patch landed. Never fails the patch — formatter errors ride
    // back as one-line notes. Re-mark each formatted file so the readTracker mtimes include
    // the formatter's rewrite (else the next edit trips the stale-on-disk guard).
    const formatNotes: string[] = [];
    const formatted = new Set<string>();
    for (const a of actions) {
      if (a.kind !== 'write' || formatted.has(a.abs)) continue;
      formatted.add(a.abs);
      const note = await formatAfterWrite(a.abs, ctx);
      if (note) formatNotes.push(note);
      ctx.readTracker?.markRead(a.abs);
      ctx.readTracker?.markSeen(a.abs);
    }
    const noteSuffix = formatNotes.length ? `\n${formatNotes.join('\n')}` : '';

    const res = ok('apply_patch', 'write', Date.now() - start, `Applied patch: +${added} added, ~${updated} updated, -${deleted} deleted (${touched.join(', ')}).${noteSuffix}`, {
      added,
      updated,
      deleted,
      files: touched,
    });
    if (diff.length) res.meta.diff = diff;
    return res;
  },
};

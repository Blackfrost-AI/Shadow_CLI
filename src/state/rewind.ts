import { isAbsolute, join, relative, resolve } from 'node:path';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolveWithin } from '../safety/workspaceJail.js';
import { atomicWrite } from '../tools/util.js';
import { listCheckpointsForTurn, listCheckpointTurns, restoreCheckpoint } from './checkpoints.js';
import { hydrateContext, type ContextSnapshotData, type HydrateOptions } from './snapshot.js';
import { SessionLog } from './session.js';
import type { Context } from '../agent/context.js';
import type { Message } from '../provider/provider.js';
import { coerceSessionState, type SessionStateSnapshot } from './sessionState.js';

export interface RewindResult {
  /** Current file contents retained before a guarded code rewind, including newly created files. */
  safetyBackupPath?: string;
  sessionState?: SessionStateSnapshot;
  /** Absent for a `scope: 'code'` rewind — the conversation was deliberately left untouched. */
  context?: Context;
  restoredFiles: string[];
  /** Files created after the target turn and removed by the rewind. */
  deletedFiles: string[];
  /**
   * Files whose OLDEST backup was missing, so a NEWER backup won instead — they land in a state
   * later than the rewind target. Empty when every chain was complete.
   */
  partialFiles: string[];
  turn: number;
  /** Byte offset of the durable snapshot selected from the journal. Export lineage uses this to
   * discard only turns after the rewind point while preserving earlier audit events. */
  snapshotOffset: number;
}

/** One rewindable snapshot turn for the /rewind picker (F08-07). */
export interface RewindableTurn {
  /** Snapshot turn index, in the same unit rewindToTurn consumes. */
  turn: number;
  /** The user prompt that produced this turn — for composer prefill after rewinding. */
  prompt: string;
  /** First line of the prompt, truncated — for the picker menu row. */
  label: string;
}

interface SnapshotRecord {
  turn?: number;
  ts?: string;
  data: ContextSnapshotData;
  offset: number;
}

function loadSnapshots(sessionPath: string): SnapshotRecord[] {
  // P2-13: deltas reconstructed to full form in one forward pass (see loadSnapshotRecords).
  const out: SnapshotRecord[] = [];
  for (const { record: e, offset } of SessionLog.loadSnapshotRecords(sessionPath)) {
    out.push({
      turn: typeof e.turn === 'number' ? e.turn : out.length,
      ts: typeof e.ts === 'string' ? e.ts : undefined,
      data: e.data as ContextSnapshotData,
      offset,
    });
  }
  return out;
}

export interface RewindPreview {
  turn: number;
  scope: 'code' | 'chat' | 'code+chat';
  paths: Array<{ path: string; action: 'restore' | 'delete' | 'unavailable' }>;
  /** Same-process, single-use evidence token. Pass as rewindToTurn's previewGuardId after approval. */
  guardId?: string;
}

interface GuardFile { hash: string; mode: number; bytes: Buffer | null; }
interface RewindGuard { sessionPath: string; root: string; turn: number; scope?: 'code' | 'chat'; sessionVersion: string; manifest: string; paths: Map<string, string>; }
const rewindGuards = new Map<string, RewindGuard>();
function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function guardedDestination(root: string, path: string): string {
  if (!path || isAbsolute(path) || path.split(/[\\/]/).some((part) => part === '..')) throw new Error('Unsafe rewind destination; refresh the checkpoint inventory.');
  const abs = resolveWithin(root, path);
  let current = resolve(root);
  for (const part of relative(current, resolve(root, path)).split(/[\\/]/)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) throw new Error('Guarded rewind does not follow symlink destinations.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return abs;
}
function guardFile(path: string): GuardFile {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new Error('Guarded rewind supports regular files only.');
    if (stat.size > 8 * 1024 * 1024) throw new Error('A rewind target exceeds the 8 MiB safety-backup limit.');
    const bytes = readFileSync(path); const mode = stat.mode & 0o777;
    return { hash: digest(Buffer.concat([Buffer.from(`${mode}:`), bytes])), mode, bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hash: 'absent', mode: 0o600, bytes: null };
    throw error;
  }
}
function sessionVersion(path: string): string { const s = statSync(path); return `${s.size}:${s.mtimeMs}:${s.ino}`; }
function guardManifest(root: string, sessionId: string, turn: number, chatOnly: boolean): { hash: string; paths: string[]; sources: Map<string, Buffer> } {
  const sources = new Map<string, Buffer>();
  if (chatOnly) return { hash: '', paths: [], sources };
  const checkpointRoot = resolveWithin(root, join('.shadow', 'checkpoints', sessionId));
  const records = listCheckpointTurns(root, sessionId).filter((item) => item >= turn).map((index) => ({ index,
    entries: listCheckpointsForTurn(root, sessionId, index).map((entry) => {
      guardedDestination(root, entry.relPath);
      const source = entry.absent ? undefined : resolveWithin(checkpointRoot, entry.absPath);
      const file = source ? guardFile(source) : undefined;
      if (file?.bytes) sources.set(entry.absPath, file.bytes);
      return { ...entry, sourceHash: file?.hash ?? 'absent' };
    }),
  }));
  return { hash: digest(JSON.stringify(records)), paths: [...new Set(records.flatMap((record) => record.entries.map((entry) => entry.relPath)))], sources };
}
function captureRewindGuard(sessionPath: string, turn: number, root: string, scope?: 'code' | 'chat'): string {
  const manifest = guardManifest(root, SessionLog.sessionIdFromPath(sessionPath), turn, scope === 'chat');
  const id = randomUUID();
  if (rewindGuards.size >= 100) rewindGuards.delete(rewindGuards.keys().next().value!);
  rewindGuards.set(id, { sessionPath: resolve(sessionPath), root: resolve(root), turn, scope, sessionVersion: sessionVersion(sessionPath), manifest: manifest.hash,
    paths: new Map(manifest.paths.map((path) => [path, guardFile(guardedDestination(root, path)).hash])) });
  return id;
}

/** A read-only preview of the checkpoint targets. Shell/external edits have no checkpoint guarantee. */
export function previewRewind(sessionPath: string, turn: number, workspaceRoot: string, scope?: 'code' | 'chat'): RewindPreview {
  const paths = new Map<string, RewindPreview['paths'][number]>();
  const root = resolve(workspaceRoot);
  const sessionId = SessionLog.sessionIdFromPath(sessionPath);
  const checkpointRoot = join(root, '.shadow', 'checkpoints', sessionId);
  const inside = (base: string, path: string): boolean => {
    const rel = relative(base, resolve(path));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  if (scope !== 'chat') for (const index of listCheckpointTurns(root, sessionId).filter((item) => item >= turn)) {
    for (const entry of listCheckpointsForTurn(root, sessionId, index)) {
      if (paths.has(entry.relPath) || !inside(root, resolve(root, entry.relPath))) continue;
      const action = entry.absent ? 'delete'
        : inside(checkpointRoot, entry.absPath) && existsSync(entry.absPath) ? 'restore' : 'unavailable';
      paths.set(entry.relPath, { path: entry.relPath, action });
    }
  }
  return { turn, scope: scope ?? 'code+chat', paths: [...paths.values()], guardId: captureRewindGuard(sessionPath, turn, root, scope) };
}

/**
 * Rewind conversation and/or workspace files to the snapshot at `turnIndex`.
 * Turn 0 is the first completed assistant turn; higher indices are later turns.
 *
 * F08-07 scope flags (default: both):
 *  - `scope: 'chat'` — rewind ONLY the conversation; workspace files stay as they are
 *    (use when the files are fine and only the discussion went sideways).
 *  - `scope: 'code'` — rewind ONLY the workspace files; the conversation stays intact
 *    (result.context is then absent).
 */
export function rewindToTurn(
  sessionPath: string,
  turnIndex: number,
  workspaceRoot: string,
  opts: HydrateOptions & { scope?: 'code' | 'chat'; previewGuardId?: string },
): RewindResult {
  if (turnIndex < 0) throw new Error('turnIndex must be >= 0');
  if (!Number.isInteger(turnIndex)) throw new Error('turnIndex must be an integer');
  const snaps = loadSnapshots(sessionPath);
  if (!snaps.length) throw new Error(`No snapshots in session: ${sessionPath}`);

  // EXACT turn match, latest append wins. After an interactive /resume the log can hold a second
  // turn-0 snapshot (the resumed lineage); after a rewind-durability snapshot it can hold a second
  // copy of a rewound turn — the newest append is the state the user sees, so it must win. Falling
  // back to "nearest turn at or below" keeps legacy between-turns arguments working. (The old
  // first-larger-`break` scan resolved the ORIGINAL lineage on a non-monotonic log — wrong turn.)
  let pick: SnapshotRecord | undefined;
  for (const s of snaps) {
    if ((s.turn ?? 0) === turnIndex) pick = s; // keep scanning → the last appended match wins
  }
  if (!pick) {
    let best: number | undefined;
    for (const s of snaps) {
      const t = s.turn ?? 0;
      if (t <= turnIndex && (best === undefined || t >= best)) {
        best = t;
        pick = s;
      }
    }
  }
  if (!pick) pick = snaps[0]!; // target before the first snapshot → the oldest recorded state

  // HYDRATE FIRST: it is the only step that validates the snapshot payload, and it is pure. A torn
  // or hand-edited log line used to roll workspace files back and THEN throw here, leaving the
  // conversation and the working tree silently disagreeing (rewind.ts's own definition of the
  // worst failure mode). Everything below can now assume the rewind will complete.
  const context = opts.scope === 'code' ? undefined : hydrateContext(pick.data, opts);

  const sessionId = SessionLog.sessionIdFromPath(sessionPath);
  const turn = pick.turn ?? 0;
  const restoredFiles: string[] = [];
  const deletedFiles: string[] = [];
  const partialFiles: string[] = [];
  let safetyBackupPath: string | undefined;
  let activeGuard: RewindGuard | undefined;
  let guardedSources: Map<string, Buffer> | undefined;
  if (opts.previewGuardId) {
    activeGuard = rewindGuards.get(opts.previewGuardId);
    rewindGuards.delete(opts.previewGuardId);
    if (!activeGuard || activeGuard.sessionPath !== resolve(sessionPath) || activeGuard.root !== resolve(workspaceRoot) || activeGuard.turn !== turn || activeGuard.scope !== opts.scope) throw new Error('Rewind preview expired or does not match this action. Preview again.');
    const manifest = guardManifest(workspaceRoot, sessionId, turn, opts.scope === 'chat');
    if (sessionVersion(sessionPath) !== activeGuard.sessionVersion || manifest.hash !== activeGuard.manifest) throw new Error('Session or checkpoint evidence changed since preview. Preview the rewind again; nothing was restored.');
    guardedSources = manifest.sources;
    const captured = [...activeGuard.paths].map(([path, expected]) => {
      const file = guardFile(guardedDestination(workspaceRoot, path));
      if (file.hash !== expected) throw new Error(`File changed since preview: ${path}. Nothing was restored; preview again.`);
      return { path, mode: file.mode, absent: file.bytes === null, contentBase64: file.bytes?.toString('base64') ?? null, size: file.bytes?.length ?? 0 };
    });
    if (captured.reduce((total, file) => total + file.size, 0) > 32 * 1024 * 1024) throw new Error('Rewind safety backup exceeds 32 MiB; choose a smaller scope. Nothing was restored.');
    if (captured.length) {
      const backupDir = resolveWithin(workspaceRoot, '.shadow/rewind-safety'); mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      safetyBackupPath = resolveWithin(workspaceRoot, join(backupDir, `${opts.previewGuardId}.json`));
      writeFileSync(safetyBackupPath, JSON.stringify({ version: 1, sessionId, turn, recordedAt: new Date().toISOString(), files: captured }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
  }
  const checkCurrent = (path: string): void => {
    if (!activeGuard) return;
    const expected = activeGuard.paths.get(path);
    if (expected === undefined || guardFile(guardedDestination(workspaceRoot, path)).hash !== expected) throw new Error(`Rewind stopped because ${path} changed after preview. Retained pre-rewind contents: ${safetyBackupPath ?? 'no files changed'}.`);
  };
  const trackRestored = (path: string): void => { if (activeGuard) activeGuard.paths.set(path, guardFile(guardedDestination(workspaceRoot, path)).hash); };

  if (opts.scope !== 'chat') {
    // Restore EVERY turn from the target onward, newest first so the OLDEST backup lands last and
    // wins. Restoring only the picked turn left every later turn's edits on disk while reporting
    // "Restored N file(s)" — the conversation went back but the working tree did not, which is a
    // worse state than not rewinding at all because the two now disagree silently.
    const turns = listCheckpointTurns(workspaceRoot, sessionId).filter((t) => t >= turn);
    // The checkpoint index.json is DATA ON DISK (a clone or a sync tool can plant one), not a
    // trusted config: validate every path before it touches the filesystem. dest must stay inside
    // the workspace (a `..` relPath used to escape it — arbitrary write/delete); a backup must
    // actually live in this session's checkpoint tree (an absPath used to be an arbitrary read).
    const wsRoot = resolve(workspaceRoot);
    const cpRoot = join(wsRoot, '.shadow', 'checkpoints', sessionId);
    const inside = (root: string, p: string): string | null => {
      const rel = relative(root, resolve(p));
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : null;
    };
    // The OLDEST checkpoint turn per file — if THAT turn's backup is missing, a newer state wins
    // silently; we report the file as partially restored instead (F08-07 review F6).
    const minTurnByPath = new Map<string, number>();
    const entriesByTurn = turns.map((t) => listCheckpointsForTurn(workspaceRoot, sessionId, t));
    turns.forEach((t, i) => {
      for (const e of entriesByTurn[i]!) {
        const m = minTurnByPath.get(e.relPath);
        if (m === undefined || t < m) minTurnByPath.set(e.relPath, t);
      }
    });
    const seen = new Set<string>();
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i]!;
      for (const entry of entriesByTurn[i]!) {
        const destRel = inside(wsRoot, resolve(wsRoot, entry.relPath));
        if (destRel === null) continue; // relPath escapes the workspace — ignore the entry
        const dest = resolve(wsRoot, entry.relPath);
        checkCurrent(entry.relPath);
        if (entry.absent) {
          // The file did not exist before that turn — rewinding past it means removing it again.
          if (existsSync(dest)) {
            try {
              rmSync(dest, { force: true });
              trackRestored(entry.relPath);
              if (!seen.has(entry.relPath)) deletedFiles.push(entry.relPath);
            } catch {
              partialFiles.push(entry.relPath); // e.g. a directory now sits at the path
            }
          }
          seen.add(entry.relPath);
          continue;
        }
        if (guardedSources ? !guardedSources.has(entry.absPath) : !existsSync(entry.absPath)) {
          // Missing at the file's OLDEST turn → whatever newer backup already landed (or the
          // file's current on-disk state, if none did) stays: the chain cannot reach the target.
          if (minTurnByPath.get(entry.relPath) === t) partialFiles.push(entry.relPath);
          continue;
        }
        if (inside(cpRoot, entry.absPath) === null) continue; // absPath outside the checkpoint tree
        atomicWrite(dest, guardedSources ? guardedSources.get(entry.absPath)!.toString('utf8') : restoreCheckpoint(entry.absPath));
        trackRestored(entry.relPath);
        if (!seen.has(entry.relPath)) restoredFiles.push(entry.relPath);
        seen.add(entry.relPath);
      }
    }
  }

  return { context, sessionState: coerceSessionState(pick.data.sessionState), restoredFiles, deletedFiles, partialFiles, turn, snapshotOffset: pick.offset, safetyBackupPath };
}

/**
 * The user prompt that produced a snapshot turn: the NEWEST user message in the snapshot with
 * real text (tool_result-only user turns carry none). Injected suffixes — @-file inlining
 * (`\n\nReferenced files:`) and user_prompt_submit hook context (`\n\nAdditional context (`) —
 * are stripped so a prefill reproduces what the user TYPED, not the enriched request.
 */
function promptOfSnapshot(data: ContextSnapshotData): string {
  // Snapshot payloads come off disk (parsed JSONL) — a torn or hand-edited log can carry
  // non-object rows or non-array content. The /rewind menu must never throw on garbage: skip
  // malformed rows instead.
  const msgs: unknown[] = data && Array.isArray(data.messages) ? data.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || typeof m !== 'object' || (m as Message).role !== 'user') continue;
    if (!Array.isArray((m as Message).content)) continue;
    const text = ((m as Message).content as unknown[])
      .map((b) => {
        if (!b || typeof b !== 'object') return '';
        const tb = b as { type?: unknown; text?: unknown };
        return tb.type === 'text' && typeof tb.text === 'string' ? tb.text : '';
      })
      .join(' ')
      .trim();
    if (!text) continue;
    let cut = text.indexOf('\n\nReferenced files:');
    const hookCut = text.indexOf('\n\nAdditional context (');
    if (hookCut >= 0 && (cut < 0 || hookCut < cut)) cut = hookCut;
    return (cut >= 0 ? text.slice(0, cut) : text).trim();
  }
  return '';
}

interface TurnListCache {
  offset: number;
  /** First bytes of the file when the cache was filled — a same-path REPLACEMENT with an
   * equal-or-larger size is invisible to the offset check alone; a differing head forces a full
   * reparse instead of serving stale turns (or merging a foreign tail onto an old prefix). */
  head: string;
  turns: RewindableTurn[];
  /** P2-13: the LAST snapshot line resolved by the pass (full-form messages + the line's byte
   *  offset). The writer always chains a delta onto the snapshot line immediately before it, so
   *  this one entry is normally all the incremental pass needs to reconstruct newly appended
   *  deltas without re-reading the file. Lost when the entry is evicted — a base miss then
   *  triggers a one-shot full reparse. */
  lastSnap?: { offset: number; messages: Message[] };
  /** A delta base went missing even during a full reparse (corrupt mid-chain line) — further
   *  mismatches skip instead of re-parsing, until the next full re-bases the chain. */
  broken?: boolean;
}
/**
 * Incremental per-path cache: the session log is append-only, so each refresh parses ONLY the
 * bytes appended since the last one. Keeps the turn-end menu refresh O(new snapshots) instead of
 * re-parsing every snapshot payload the session has ever written.
 */
const turnListCache = new Map<string, TurnListCache>();
/** Bounded: each entry retains every turn's full prompt; a long TUI cycles through many logs. */
const TURN_CACHE_MAX = 32;

/** One snapshot-bearing JSONL line, parsed — the subset of the record shape the turn list needs. */
type SnapshotLine = {
  kind?: string;
  turn?: number;
  format?: string;
  baseOffset?: number;
  data?: ContextSnapshotData & { appended?: Message[]; patched?: Array<{ index: number; message: Message }> };
};

/**
 * F08-07: the rewindable turns of a session, NEWEST FIRST, each carrying the prompt that
 * produced it. Feeds the /rewind picker menu (labels) and the post-rewind composer prefill
 * (full prompts). A missing/empty log yields [] — the menu then says "nothing to rewind to".
 *
 * Uses incremental fd reads from `cached.offset` so calling `/rewind` on a multi-megabyte log
 * reads only the newly appended bytes instead of `readFileSync`ing the entire file every time.
 */
export function listRewindableTurns(sessionPath: string): RewindableTurn[] {
  let fd: number;
  try {
    fd = openSync(sessionPath, 'r');
  } catch {
    return [];
  }
  let head = '';
  let fileSize = 0;
  const readSlice = (offset: number, length: number): Buffer => {
    if (length <= 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const n = readSync(fd, out, done, length - done, offset + done);
      if (n <= 0) break;
      done += n;
    }
    return done === length ? out : out.subarray(0, done);
  };
  try {
    fileSize = fstatSync(fd).size;
    head = readSlice(0, Math.min(fileSize, 128)).toString('utf8');
    const cached = turnListCache.get(sessionPath);
    const warm = cached !== undefined && cached.head === head && cached.offset <= fileSize;

    const parseSlice = (
      slice: Buffer,
      baseFileOffset: number,
      state: { turns: RewindableTurn[]; bases: Map<number, Message[]>; broken: boolean },
      reparse: boolean,
    ): { missedBase: boolean; consumedLen: number } => {
      const safeLocal = slice.length > 0 && slice[slice.length - 1] === 0x0a
        ? slice.length
        : slice.lastIndexOf(0x0a) + 1;
      let missedBase = false;
      let start = 0;
      for (let i = 0; i <= safeLocal; i++) {
        if (i < safeLocal && slice[i] !== 0x0a) continue;
        const lineOffset = baseFileOffset + start;
        const seg = slice.subarray(start, i);
        start = i + 1;
        if (!seg.length) continue;
        let e: SnapshotLine;
        try {
          e = JSON.parse(seg.toString('utf8')) as SnapshotLine;
        } catch {
          continue; // a corrupt/partial line is skipped, never fatal to the menu
        }
        if (e.kind !== 'context_snapshot' || !e.data) continue;
        let messages: Message[] | undefined;
        if (e.format === 'delta') {
          const appended = Array.isArray(e.data.appended) ? e.data.appended : undefined;
          const baseMsgs = typeof e.baseOffset === 'number' ? state.bases.get(e.baseOffset) : undefined;
          if (appended && baseMsgs) {
            const nextMsgs = [...baseMsgs];
            let patchOk = true;
            if (Array.isArray(e.data.patched)) {
              for (const p of e.data.patched) {
                if (typeof p?.index !== 'number' || p.index < 0 || p.index >= nextMsgs.length) {
                  patchOk = false;
                  break;
                }
                nextMsgs[p.index] = p.message;
              }
            }
            if (patchOk) messages = [...nextMsgs, ...appended];
          } else if (appended) {
            if (!reparse && !state.broken) missedBase = true; // one-shot reparse from 0
            else state.broken = true; // truly unresolvable — skipped until the next full re-bases
          }
        } else if (Array.isArray(e.data.messages)) {
          messages = e.data.messages; // full-form (or legacy — no `format` field — which is full)
        }
        if (!messages) continue;
        state.bases.set(lineOffset, messages);
        state.broken = false; // a resolved snapshot heals whatever came before it
        const prompt = promptOfSnapshot({ ...e.data, messages });
        const firstLine = (prompt.split(/\r?\n/, 1)[0] ?? '').trim();
        state.turns.push({
          turn: typeof e.turn === 'number' ? e.turn : state.turns.length,
          prompt,
          label: firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine,
        });
      }
      return { missedBase, consumedLen: safeLocal };
    };

    const warmBases = new Map<number, Message[]>();
    if (warm && cached.lastSnap) warmBases.set(cached.lastSnap.offset, cached.lastSnap.messages);
    const state = {
      turns: warm ? cached.turns : [],
      bases: warmBases,
      broken: warm ? (cached.broken ?? false) : false,
    };
    const startOffset = warm ? cached.offset : 0;
    let nextOffset = startOffset;
    if (fileSize > startOffset) {
      const slice = readSlice(startOffset, fileSize - startOffset);
      const { missedBase, consumedLen } = parseSlice(slice, startOffset, state, !warm);
      if (missedBase) {
        state.turns = [];
        state.bases = new Map();
        state.broken = false;
        const fullBuf = readSlice(0, fileSize);
        const fullRes = parseSlice(fullBuf, 0, state, true);
        nextOffset = fullRes.consumedLen;
      } else {
        nextOffset = startOffset + consumedLen;
      }
    }
    let lastSnap: { offset: number; messages: Message[] } | undefined;
    for (const [offset, messages] of state.bases) lastSnap = { offset, messages };
    if (!turnListCache.has(sessionPath) && turnListCache.size >= TURN_CACHE_MAX) {
      const oldest = turnListCache.keys().next().value;
      if (oldest !== undefined) turnListCache.delete(oldest);
    }
    turnListCache.set(sessionPath, {
      offset: nextOffset,
      head,
      turns: state.turns,
      lastSnap,
      broken: state.broken,
    });
    return [...state.turns].reverse();
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* best effort */
    }
  }
}

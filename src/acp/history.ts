import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SessionLog } from '../state/session.js';
import { deriveSessionTitle } from '../state/sessionTitle.js';
import { sessionHarnessBindingPath } from '../state/sessionHarnessBinding.js';
import type { TurnRunner } from '../web/registry.js';
import { safeModelText } from './modelCatalog.js';

// Shadow deliberately writes a new journal on every resume. Keep the ACP identity
// stable without ever appending to the source log (which a TUI may still own).
// Only local IDs, preset names and short-lived writer leases go in this index.
interface Link { session: string; journal: string; preset: string }
const validId = (id: string) => /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && id !== '.' && id !== '..';
const historyPath = () => join(homedir(), '.shadow', 'acp-history.sqlite');

// Desktop wraps the first ACP user turn (and turns after mode changes). Strip
// only complete envelopes when presenting history. The journal, restored model
// context and messages sent to the model must keep the original prompt.
const envelopeStart = '<t3_code_instructions>\n';
const requestStart = '\n</t3_code_instructions>\n\n<user_request>\n';
const requestEnd = '\n</user_request>';
export function displayedUserRequest(text: string): string {
  if (!text.startsWith(envelopeStart)) return text;
  const start = text.indexOf(requestStart);
  const end = text.lastIndexOf(requestEnd);
  if (start < 0 || end <= start + requestStart.length) return text;
  let tail = text.slice(end + requestEnd.length).trim();
  for (const section of ['runtime_info', 'pull_request_linking', 'workspace_folders']) {
    if (!tail.startsWith('<' + section + '>')) continue;
    const close = '</' + section + '>';
    const at = tail.indexOf(close);
    if (at < 0) return text;
    tail = tail.slice(at + close.length).trim();
  }
  return tail ? text : text.slice(start + requestStart.length, end);
}

/** Older Desktop journals derived their title from the envelope's first line.
 * Read the opening user event only, with a fixed upper bound and no hydration. */
function displayedTitle(path: string, title: string): string {
  if (title !== '<t3codeinstructions>' && title !== '<t3_code_instructions>') return title;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(32 * 1024);
    const size = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString('utf8', 0, size).split('\n')) {
      if (!line.includes('<t3_code_instructions>')) continue;
      const record = JSON.parse(line);
      if (record.kind !== 'user' && !(record.kind === 'event' && record.type === 'user')) continue;
      const raw = record.task ?? record.text;
      if (typeof raw !== 'string') continue;
      const visible = displayedUserRequest(raw);
      if (visible !== raw) return deriveSessionTitle(visible) || 'Desktop session';
    }
  } catch { /* A large or incomplete first event keeps a neutral label. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return 'Desktop session';
}

function openIndex(): DatabaseSync {
  const home = join(homedir(), '.shadow');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  const uid = process.getuid?.();
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o022) !== 0))) {
    throw new Error('Cannot open ACP history in an untrusted Shadow state directory');
  }
  const path = historyPath();
  if (existsSync(path)) {
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || (uid !== undefined && file.uid !== uid)) {
      throw new Error('Invalid ACP history index');
    }
  }
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS runs (
        root TEXT NOT NULL, session TEXT NOT NULL, journal TEXT NOT NULL, preset TEXT NOT NULL,
        PRIMARY KEY (root, journal)
      );
      CREATE INDEX IF NOT EXISTS runs_by_session ON runs(root, session);
      CREATE TABLE IF NOT EXISTS writers (
        root TEXT NOT NULL, session TEXT NOT NULL, pid INTEGER NOT NULL, ticket TEXT NOT NULL,
        PRIMARY KEY (root, session)
      );`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function linksFor(root: string): Link[] {
  if (!existsSync(historyPath())) return [];
  const db = openIndex();
  try {
    return db.prepare('SELECT session, journal, preset FROM runs WHERE root=? ORDER BY rowid DESC').all(root) as unknown as Link[];
  } finally { db.close(); }
}

function validateStore(root: string): void {
  // SHADOW_SESSION_DIR is a single shared evaluation store. It has no workspace
  // identity, so it must never be used to enumerate another allowlisted folder.
  if (process.env.SHADOW_SESSION_DIR?.trim() && realpathSync(process.cwd()) !== realpathSync(root)) {
    throw new Error('The session directory override only applies to the current workspace');
  }
  const dir = SessionLog.sessionsDir(root);
  if (!existsSync(dir)) return;
  const expected = process.env.SHADOW_SESSION_DIR?.trim()
    ? resolve(dir)
    : join(realpathSync(root), '.shadow', 'sessions');
  if (realpathSync(dir) !== expected) throw new Error('Refusing a redirected session directory');
}

function knownFile(path: string) {
  try {
    const stat = lstatSync(path);
    const uid = process.getuid?.();
    if (stat.isFile() && stat.nlink === 1 && stat.size > 0 && (uid === undefined || stat.uid === uid)) return stat;
  } catch { /* A removed journal is no longer resumable. */ }
  return undefined;
}

/** Accept only the exact ID returned by list/new. Never accept paths or suffixes. */
export function findAcpSession(root: string, sessionId: string) {
  if (!validId(sessionId)) return;
  validateStore(root);
  const links = linksFor(root);
  const link = links.find((entry) => entry.session === sessionId);
  if (!link && links.some((entry) => entry.journal === sessionId)) return;
  const journal = link?.journal ?? sessionId;
  if (!validId(journal)) return;
  const path = join(SessionLog.sessionsDir(root), journal + '.jsonl');
  if (!knownFile(path) || !SessionLog.snapshotInfo(path).hasSnapshot) return;
  return { path, preset: link?.preset, fromAcp: !!link };
}

export function listAcpSessions(root: string, cursor?: string) {
  validateStore(root);
  const links = linksFor(root);
  const current = new Map<string, Link>();
  const firstJournal = new Map<string, string>();
  const superseded = new Set<string>();
  for (const link of links) {
    const { session, journal } = link;
    firstJournal.set(session, journal);
    if (!superseded.has(session)) current.set(journal, link);
    else superseded.add(journal);
    superseded.add(session);
  }
  // Sort and paginate before looking at journal contents. Thousands of old
  // sessions can coexist in one project, and snapshots can be several MiB each.
  const candidates = SessionLog.list(root).flatMap((path) => {
    const id = SessionLog.sessionIdFromPath(path);
    if (!validId(id) || superseded.has(id)) return [];
    const stat = knownFile(path);
    if (!stat) return [];
    const unbound = !existsSync(sessionHarnessBindingPath(path));
    const link = current.get(id);
    return [{ path, sessionId: link?.session ?? id, preset: link?.preset, unbound, mtime: stat.mtimeMs }];
  }).sort((a, b) => Number(a.unbound) - Number(b.unbound) || b.mtime - a.mtime || b.sessionId.localeCompare(a.sessionId));
  const start = cursor === undefined ? 0 : candidates.findIndex((row) => row.sessionId === cursor) + 1;
  if (cursor !== undefined && start === 0) throw new Error('Unknown session cursor');
  const sessions = [];
  for (let i = start; i < candidates.length; i++) {
    const item = candidates[i]!;
    if (!SessionLog.snapshotInfo(item.path).hasSnapshot) continue;
    const title = SessionLog.titleFor(item.path) || 'Untitled session';
    const first = firstJournal.get(item.sessionId);
    const original = first && validId(first) ? join(SessionLog.sessionsDir(root), first + '.jsonl') : undefined;
    const name = original && knownFile(original) ? displayedTitle(original, title) : title;
    const meta = {
      ...(item.unbound ? { shadowTrustRequired: true } : {}),
      ...(safeModelText(item.preset) ? { modelId: item.preset } : {}),
    };
    sessions.push({
      sessionId: item.sessionId, cwd: root, updatedAt: new Date(item.mtime).toISOString(),
      title: item.unbound ? '[Trust required] ' + name : name,
      ...(item.unbound || item.preset ? { _meta: meta } : {}),
    });
    if (sessions.length === 50 && i + 1 < candidates.length) return { sessions, nextCursor: item.sessionId };
  }
  return { sessions };
}

/** Hold a single writer across processes. A crashed ACP process cannot strand a lease. */
function claim(db: DatabaseSync, root: string, id: string, expected: string, own: string): string {
  const ticket = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    const owner = db.prepare('SELECT pid FROM writers WHERE root=? AND session=?').get(root, id);
    if (owner) {
      let live = true;
      try { process.kill(Number(owner.pid), 0); }
      catch (error) { live = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
      if (live) throw new Error('This session already has a running turn in another editor.');
    }
    const latest = db.prepare('SELECT journal FROM runs WHERE root=? AND session=? ORDER BY rowid DESC LIMIT 1').get(root, id);
    if (latest && latest.journal !== expected && latest.journal !== own) {
      throw new Error('This session was continued elsewhere. Reopen it before sending a prompt.');
    }
    db.prepare('INSERT OR REPLACE INTO writers(root, session, pid, ticket) VALUES(?,?,?,?)').run(root, id, process.pid, ticket);
    db.exec('COMMIT');
    return ticket;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** Update only the current run's own head. A stale editor cannot change the newer journal. */
export function rememberAcpModel(root: string, session: string, path: string, preset: string) {
  if (!existsSync(historyPath())) return;
  const db = openIndex();
  try {
    db.prepare('UPDATE runs SET preset=? WHERE root=? AND session=? AND journal=? AND rowid = ' +
      '(SELECT max(rowid) FROM runs WHERE root=? AND session=?)')
      .run(preset, root, session, SessionLog.sessionIdFromPath(path), root, session);
  } finally { db.close(); }
}

export function runWithAcpHistory(run: TurnRunner): TurnRunner {
  return async (session, prompt) => {
    const agent = session.agent;
    if (!agent || !agent.sessionLog.persistent) return run(session, prompt);
    const root = session.displayPath;
    validateStore(root);
    const journal = SessionLog.sessionIdFromPath(agent.sessionLog.path);
    const source = session.resumeSessionPath ? SessionLog.sessionIdFromPath(session.resumeSessionPath) : session.id;
    const db = openIndex();
    let ticket: string | undefined, detach: (() => void) | undefined;
    try {
      ticket = claim(db, root, session.id, source, journal);
      let recorded = false;
      const commit = () => {
        if (recorded) return;
        db.prepare('INSERT INTO runs(root, session, journal, preset) VALUES(?,?,?,?) ' +
          'ON CONFLICT(root,journal) DO UPDATE SET preset=excluded.preset WHERE runs.session=excluded.session')
          .run(root, session.id, journal, session.model());
        recorded = true;
      };
      // Only switch the durable head once the new run has a real main snapshot.
      // A build failure or an interrupted empty run leaves the previous head intact.
      detach = agent.sessionLog.onContextSnapshot(agent.context, commit);
      await run(session, prompt);
      if (!recorded && SessionLog.snapshotInfo(agent.sessionLog.path).hasSnapshot) commit();
    } finally {
      detach?.();
      try {
        if (ticket) db.prepare('DELETE FROM writers WHERE ticket=? AND root=? AND session=?').run(ticket, root, session.id);
      } finally { db.close(); }
    }
  };
}

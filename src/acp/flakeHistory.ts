import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RpcFailure } from './jsonrpc.js';
import { E_INTERNAL, E_INVALID_PARAMS } from './protocol.js';

// Deliberately separate from SessionLog, ACP journal aliases, project storage and
// SHADOW_SESSION_DIR. A draft consists exclusively of completed text exchanges.
export type DraftTurn = [string, string];
export const MAX_DRAFT_CHARS = 512 * 1024;
const transcript = z.array(z.tuple([z.string(), z.string()])).min(1).max(100);
const unavailable = () => new RpcFailure(E_INTERNAL, 'Flake history is unavailable.');

export class FlakeHistory {
  constructor(private readonly directory: string) {}

  private use<T>(fn: (db: DatabaseSync) => T): T {
    try {
      const path = join(this.directory, 'flake-history.sqlite');
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const uid = process.getuid?.();
      const dir = lstatSync(this.directory);
      if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o022)))) throw unavailable();
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file) {
        if (!file.isFile() || file.nlink !== 1 || (uid !== undefined && file.uid !== uid)) throw unavailable();
      }
      const db = new DatabaseSync(path);
      try {
        chmodSync(path, 0o600);
        db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS drafts (' +
          'id TEXT PRIMARY KEY, root TEXT NOT NULL, model TEXT NOT NULL, route TEXT NOT NULL,' +
          'revision INTEGER NOT NULL, transcript TEXT NOT NULL)');
        return fn(db);
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof RpcFailure) throw error;
      throw unavailable();
    }
  }

  load(id: string, root: string) {
    return this.use(db => {
      const row = db.prepare('SELECT model,route,revision,transcript FROM drafts WHERE id=? AND root=?').get(id, root);
      if (!row) throw new RpcFailure(E_INVALID_PARAMS, 'Unknown Flake in this project.');
      if (typeof row.transcript !== 'string' || row.transcript.length > MAX_DRAFT_CHARS) throw unavailable();
      const turns = transcript.parse(JSON.parse(row.transcript));
      if (turns.length !== row.revision) throw unavailable();
      return { model: row.model, route: row.route, turns };
    });
  }

  /** Optimistic revision check prevents a second editor overwriting a newer draft. */
  save(id: string, root: string, model: string, route: string, turns: DraftTurn[]) {
    const text = JSON.stringify(turns);
    if (turns.length > 100 || text.length > MAX_DRAFT_CHARS) {
      throw new RpcFailure(E_INVALID_PARAMS, 'Draft history is full. Start a new Flake.');
    }
    this.use(db => {
      const result = turns.length === 1
        ? db.prepare('INSERT OR IGNORE INTO drafts(id,root,model,route,revision,transcript) VALUES(?,?,?,?,1,?)')
          .run(id, root, model, route, text)
        : db.prepare('UPDATE drafts SET revision=revision+1,transcript=? WHERE id=? AND root=? AND model=? AND route=? AND revision=?')
          .run(text, id, root, model, route, turns.length - 1);
      if (result.changes !== 1) throw new RpcFailure(E_INTERNAL, 'Draft has changed. Reload the Flake.');
    });
  }
}

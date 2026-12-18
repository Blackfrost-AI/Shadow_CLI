/**
 * Detonation read confinement — a path that appears in NO deny list must still be unreadable.
 *
 * The point of the deny-default Seatbelt profile (and the Landlock read fence on Linux) is that a
 * path nobody enumerated is closed, not opened. This test reads a freshly-created file in a
 * directory the sandbox was never told about; an allow-default + deny-list profile would let it
 * through, so the test fails if the profile regresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { wrapCommand } from '../src/safety/sandbox.js';

function run(argv: string[], cwd: string): { code: number; out: string } {
  try {
    const out = execFileSync(argv[0]!, argv.slice(1), {
      encoding: 'utf8',
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

test('read-confined detonation cannot read an unlisted path, but can read its scratch', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'shadow-deton-scratch-'));
  const unlisted = mkdtempSync(join(tmpdir(), 'shadow-unlisted-'));
  try {
    const secret = join(unlisted, 'secret.txt');
    writeFileSync(secret, 'TOP-SECRET-UNLISTED\n');
    const inside = join(scratch, 'allowed.txt');
    writeFileSync(inside, 'scratch-ok\n');
    const wrapped = wrapCommand({
      command: `cat ${JSON.stringify(secret)}; cat ${JSON.stringify(inside)}`,
      workspaceRoot: scratch,
      allowNetwork: false,
      enabled: true,
      exclusiveWriteRoot: scratch,
      readConfined: true,
    });
    if (!wrapped.sandboxed) {
      t.skip(`no sandbox backend here — read confinement unproven (${wrapped.note ?? 'none'})`);
      return;
    }
    const res = run(wrapped.argv, scratch);
    assert.equal(res.out.includes('TOP-SECRET-UNLISTED'), false, 'unlisted path must be unreadable');
    assert.equal(res.out.includes('scratch-ok'), true, 'scratch directory stays readable');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(unlisted, { recursive: true, force: true });
  }
});

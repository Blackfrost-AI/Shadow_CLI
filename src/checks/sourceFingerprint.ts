import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Best-effort Git source identity for binding check evidence to the revision that produced it. */
export function sourceFingerprint(workspaceRoot: string): string | undefined {
  try {
    const options = { cwd: workspaceRoot, encoding: 'utf8' as const, timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
    const paths = ['.', ':(exclude).shadow'];
    const head = execFileSync('git', ['rev-parse', 'HEAD'], options).trim();
    const diff = execFileSync('git', ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...paths], options);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths], options)
      .split('\0').filter(Boolean).sort();
    const hash = createHash('sha256').update(head).update(diff);
    for (const path of untracked) hash.update(path).update(readFileSync(join(workspaceRoot, path)));
    return hash.digest('hex');
  } catch { return undefined; }
}

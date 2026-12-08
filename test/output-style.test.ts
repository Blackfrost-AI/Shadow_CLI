import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildStyledSystem } from '../src/agent/system.js';
import { outputStyles, type OutputStyle } from '../src/agent/styles.js';

function makeTempDir(prefix: string): string {
  const root = join(process.cwd(), '.tmp');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, prefix));
}

test('each output style produces a distinct system prompt block', () => {
  const rendered = new Map<OutputStyle, string>();
  for (const style of outputStyles) {
    rendered.set(style, buildStyledSystem('BASE', style, 'repo uses pnpm'));
  }

  assert.equal(new Set(rendered.values()).size, outputStyles.length);
  assert.match(rendered.get('proactive') ?? '', /## Output style . Proactive/);
  assert.match(rendered.get('explanatory') ?? '', /## Output style . Explanatory/);
  assert.match(rendered.get('learning') ?? '', /## Output style . Learning/);
  assert.match(rendered.get('procedural') ?? '', /## Output style . Procedural/);
  assert.match(rendered.get('procedural') ?? '', /## Known workspace facts/);
  assert.match(rendered.get('procedural') ?? '', /repo uses pnpm/);
});

test('--style persists the selected lastStyle in the global config', () => {
  const home = makeTempDir('style-home-');
  const workspace = makeTempDir('style-ws-');
  try {
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', entry, '--provider', 'mock', '--model', 'mock', '--style', 'procedural', '--task', 'hi', '--workspace', workspace, '--log-level', 'silent'],
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: 'utf8',
      },
    );

    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(readFileSync(join(home, '.shadow', 'config.json'), 'utf8')) as { lastStyle?: string };
    assert.equal(config.lastStyle, 'procedural');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

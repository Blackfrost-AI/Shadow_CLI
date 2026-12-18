import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStatusLine } from '../src/tui/statusLine.js';

function once(cmd: string): Promise<string> {
  return new Promise((resolve) => {
    runStatusLine(cmd, { model: 'm', provider: 'p', cwd: '/tmp', autonomy: 'auto-edit' }, (line) => resolve(line));
  });
}

test('runStatusLine returns the first stdout line of the command', async () => {
  const line = await once('printf "first line\\nsecond line\\n"');
  assert.equal(line, 'first line');
});

test('runStatusLine passes the session JSON on stdin', async () => {
  const line = await once('cat');
  const parsed = JSON.parse(line) as Record<string, string>;
  assert.equal(parsed.model, 'm');
  assert.equal(parsed.provider, 'p');
  assert.equal(parsed.cwd, '/tmp');
  assert.equal(parsed.autonomy, 'auto-edit');
});

test('runStatusLine strips control characters and returns empty on failure', async () => {
  const noisy = await once('printf "\\033[31mred\\033[0m\\n"');
  assert.ok(!noisy.includes('\x1b'), 'no raw escape bytes');
  const failing = await once('false');
  assert.equal(failing, '');
});

test('runStatusLine kills a hung command and returns empty', async () => {
  const line = await once('sleep 5');
  assert.equal(line, '');
});

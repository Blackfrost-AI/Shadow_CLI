import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SANDBOX_MODE,
  SANDBOX_MODES,
  UNTRUSTED_SANDBOX_MODE,
  describeSandboxPolicy,
  isSandboxMode,
  nextSandboxMode,
  resolveSandboxPolicy,
  sandboxLevel,
  untrustedSandboxPolicy,
  writableRoots,
} from '../src/safety/sandboxPolicy.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretDenyBwrapFlags } from '../src/safety/sandbox.js';

test('the ladder is strictly widening and complete', () => {
  assert.deepEqual([...SANDBOX_MODES], ['read-only', 'workspace-write', 'danger-full-access']);
  for (let i = 0; i < SANDBOX_MODES.length; i++) {
    assert.equal(sandboxLevel(SANDBOX_MODES[i]), i, `${SANDBOX_MODES[i]} must rank at ${i}`);
  }
});

test('nextSandboxMode walks one rung and stops at the top', () => {
  assert.equal(nextSandboxMode('read-only'), 'workspace-write');
  assert.equal(nextSandboxMode('workspace-write'), 'danger-full-access');
  assert.equal(nextSandboxMode('danger-full-access'), null);
});

test('an unknown mode never ranks as most privileged', () => {
  // A typo in config must not grant full access. Level 0 = read-only.
  assert.equal(sandboxLevel('typo' as never), 0);
  assert.equal(sandboxLevel(undefined as never), 0);
  assert.equal(isSandboxMode('typo'), false);
  assert.equal(isSandboxMode('read-only'), true);
});

test('resolveSandboxPolicy falls back to the safe default on garbage input', () => {
  const p = resolveSandboxPolicy({ mode: 'not-a-mode', workspaceRoot: '/tmp/ws' });
  assert.equal(p.mode, DEFAULT_SANDBOX_MODE);
  assert.equal(p.workspaceRoot, '/tmp/ws');
});

test('read-only grants no real write capability, but keeps /dev/null working', () => {
  const roots = writableRoots(resolveSandboxPolicy({ mode: 'read-only', workspaceRoot: '/tmp/ws' }));
  assert.ok(roots.includes('/dev/null'), 'ordinary 2>/dev/null redirection must not break');
  assert.ok(!roots.includes('/tmp/ws'), 'read-only must NOT make the workspace writable');
  assert.ok(!roots.includes('/'), 'read-only must not grant the whole filesystem');
});

test('workspace-write makes exactly the workspace writable', () => {
  const roots = writableRoots(resolveSandboxPolicy({ mode: 'workspace-write', workspaceRoot: '/tmp/ws' }));
  assert.ok(roots.includes('/tmp/ws'));
  assert.ok(!roots.includes('/'), 'workspace-write is not full access');
});

test('untrustedSandboxPolicy is read-only and fences reads', () => {
  const p = untrustedSandboxPolicy({ workspaceRoot: '/tmp/ws' });
  assert.equal(p.mode, UNTRUSTED_SANDBOX_MODE);
  assert.equal(p.readConfined, true, 'untrusted detonation must fence the read side too');
});

test('read confinement is refused under danger-full-access (it would contradict the mode)', () => {
  const p = resolveSandboxPolicy({ mode: 'danger-full-access', readConfined: true, workspaceRoot: '/tmp/ws' });
  assert.equal(p.readConfined, false);
});

test('describeSandboxPolicy never claims confinement that is not there', () => {
  assert.match(describeSandboxPolicy(resolveSandboxPolicy({ mode: 'danger-full-access' })), /NO filesystem confinement/);
  assert.match(describeSandboxPolicy(resolveSandboxPolicy({ mode: 'read-only', workspaceRoot: '/tmp/ws' })), /NOT writable/);
});

test('secretDenyBwrapFlags masks directories with --tmpfs and regular files with --ro-bind /dev/null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-mask-'));
  try {
    const credDir = join(dir, '.ssh');
    const credFile = join(dir, '.netrc');
    const missing = join(dir, '.missing');
    mkdirSync(credDir);
    writeFileSync(credFile, 'machine example.com password secret\n');
    const flags = secretDenyBwrapFlags([credDir, credFile, missing]);
    assert.deepEqual(flags, ['--tmpfs', credDir, '--ro-bind', '/dev/null', credFile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
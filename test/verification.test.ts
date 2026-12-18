import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isolateHome } from './helpers/isolateHome.js';
import { VERIFICATION_FAILED, verificationFailure } from '../src/tools/verification.js';

const { home } = isolateHome('verification');
after(() => rmSync(home, { recursive: true, force: true }));
const { makeRunShell } = await import('../src/tools/runShell.js');
const shell = makeRunShell({ sandbox: 'off' });
const run = (command: string) =>
  shell.run(
    { command },
    { workspaceRoot: home, signal: new AbortController().signal, dryRun: false, log: () => {} },
  );

const pytest = '1 failed, 3 passed in 0.09s';
const tap = '# tests 3\n# pass 2\n# fail 1\n# cancelled 0\n# skipped 0\n# duration_ms 10.2';

test('pytest footers give a stable failure independent of ANSI, warnings and elapsed time', () => {
  for (const command of [
    'pytest tests/ -q',
    'cd "with spaces" && PYTHONPATH=. .venv/bin/python3.12 -m pytest -q 2>&1 | tail -20',
    'env FOO=bar uv run pytest -q | tee report.txt | tail -n 10',
    'poetry run pytest -q | tail --lines=4',
    'pipenv run python -m pytest || true',
  ]) {
    assert.equal(verificationFailure(command, pytest, ''), 'pytest reported 1 failed', command);
    assert.equal(
      verificationFailure(
        command,
        '',
        '=== \x1b[31m1 failed\x1b[0m, 2 warnings in 60.11s (0:01:00) ===\r\n',
      ),
      'pytest reported 1 failed',
      command,
    );
  }
  assert.equal(verificationFailure('pytest', '1 error in 0.5s', ''), 'pytest reported 1 error');
});

test('Node counters require corroboration and respect later passing results', () => {
  const command = 'node --import tsx/esm --test tests/*.test.ts 2>&1 | tail -n 25';
  assert.equal(verificationFailure(command, tap, ''), 'Node reported 1 failed');
  assert.equal(
    verificationFailure('npm test', '', 'ℹ pass 2\nℹ fail 3\nℹ cancelled 0'),
    'Node reported 3 failed',
  );
  assert.equal(verificationFailure(command, '# fail 1', ''), undefined);
  assert.equal(verificationFailure(command, tap + '\n# pass 3\n# fail 0', ''), undefined);
  assert.equal(verificationFailure(command, pytest, ''), undefined);
});

test('JS test scripts require a complete Jest or Vitest summary', () => {
  for (const [command, summary] of [
    ['npx jest', 'Tests: 2 failed, 3 passed, 5 total'],
    ['pnpm run test:unit | tail', 'Tests  2 failed | 3 passed (5)'],
  ] as const) {
    assert.equal(verificationFailure(command, '', summary), 'Test runner reported 2 failed');
    assert.equal(
      verificationFailure(command, 'Tests: 2 failed, testing passes when rerun', ''),
      undefined,
    );
    assert.equal(
      verificationFailure(command, summary + '\nTests: 5 passed, 5 total', ''),
      undefined,
    );
  }
});

test('passing, expected-failure, incomplete and unrelated output leave the shell status alone', () => {
  for (const output of [
    '== 1 xfailed, 2 passed in 0.04s ==',
    '0 failed, 2 passed in 0.03s',
    'FAILED tests/test_demo.py::test_demo',
    'FAILED to parse',
    '1 failed',
    'Example: 1 failed in 0.10s',
    pytest + '\n4 passed in 0.12s',
    tap,
  ]) {
    assert.equal(verificationFailure('pytest -q', output, ''), undefined, output);
  }
});

test('reading or printing an old test report is not a verification run', () => {
  for (const command of [
    'cat pytest-output.txt',
    'tail -n 5 report.txt',
    'echo "pytest | tail"',
    'printf "node --test"',
    'node example.js --test',
    'python -c "print(\'pytest\')"',
    'npm run build',
    'pytest -q ; cat old-results.txt',
    'pytest -q | tail -n 10 report.txt',
    'pytest -q && echo "1 failed in 0.09s"',
    'cat <<EOF\npytest\nEOF',
    'pytest &',
  ]) {
    assert.equal(verificationFailure(command, pytest, tap), undefined, command);
  }
});

test(
  'run_shell reports a failed Node TAP pipeline and accepts a passing rerun',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const file = join(home, 'demo.test.mjs');
    const command = 'node --test --test-reporter=tap demo.test.mjs 2>&1 | tail -n 10';
    writeFileSync(
      file,
      "import { test } from 'node:test'; test('demo', () => { throw Error('demo'); });",
    );
    const failed = await run(command);
    assert.equal(failed.data?.exitCode, 0);
    assert.equal(failed.error?.code, VERIFICATION_FAILED);
    assert.match(failed.summary, /Node reported 1 failed/);

    writeFileSync(file, "import { test } from 'node:test'; test('demo', () => {});");
    const passed = await run(command);
    assert.equal(passed.ok, true);
    assert.match(passed.data?.stdout ?? '', /# fail 0/);
  },
);

test(
  'run_shell distinguishes masked test failures from process exit and ordinary output',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    writeFileSync(
      join(home, 'pytest'),
      "#!/bin/sh\necho details\necho '" + pytest + "' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    const masked = await run('./pytest -q 2>&1 | tail -n 1');
    assert.equal(masked.ok, false);
    assert.equal(masked.error?.code, VERIFICATION_FAILED);
    assert.equal(masked.error?.message, masked.summary);
    assert.match(masked.summary, /pytest reported 1 failed.*shell exited 0/);
    assert.equal(masked.data?.stdout, pytest + '\n');
    assert.equal(masked.data?.stderr, '');
    assert.equal(masked.data?.exitCode, 0);

    const direct = await run('./pytest -q');
    assert.equal(direct.error?.code, 'nonzero_exit');
    assert.equal(direct.data?.exitCode, 1);
    assert.equal(direct.data?.stderr, pytest + '\n');

    const printed = await run("echo '" + pytest + "'");
    assert.equal(printed.ok, true);
    assert.equal(printed.data?.stdout, masked.data?.stdout);
  },
);

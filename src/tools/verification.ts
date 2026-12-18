import { sanitizeTerminalEscapes } from '../util/scrub.js';
import { scanShell } from './shellScan.js';

export const VERIFICATION_FAILED = 'verification_failed';

type Runner = 'pytest' | 'node' | 'js';

function basename(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1).replace(/\.(?:exe|cmd)$/i, '');
}

/** Recognize command positions, never a string argument containing a test invocation. */
function testRunner(words: string[]): Runner | undefined {
  let i = 0;
  while (/^[a-zA-Z_]\w*=/.test(words[i] ?? '') || ['env', 'command', 'time'].includes(words[i]))
    i++;
  if (['uv', 'poetry', 'pipenv'].includes(basename(words[i] ?? '')) && words[i + 1] === 'run')
    i += 2;
  const exe = basename(words[i++] ?? '');
  if (exe === 'pytest' || exe === 'py.test') return 'pytest';
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(exe) && words[i] === '-m' && words[i + 1] === 'pytest')
    return 'pytest';
  if (exe === 'node' || exe === 'nodejs') {
    // Stop at a script or eval flag. Arguments following it are data for the program.
    for (; i < words.length; i++) {
      const arg = words[i]!;
      if (arg === '--test') return 'node';
      if (!arg.startsWith('-') || /^(?:--|-[ep].*|--(?:eval|print)(?:=.*)?)$/.test(arg)) break;
      if (
        ['--import', '--require', '-r', '--loader', '--experimental-loader', '--env-file'].includes(
          arg,
        )
      )
        i++;
    }
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(exe)) {
    if (words[i] === 'run') i++;
    if (/^test(?::[\w.-]+)?$/.test(words[i] ?? '')) return 'js';
  }
  if (
    exe === 'jest' ||
    exe === 'vitest' ||
    (exe === 'npx' && ['jest', 'vitest'].includes(words[i]))
  )
    return 'js';
  return undefined;
}

/** Only allow one runner and surrounding commands that cannot print an unrelated test report. */
function verificationRunner(command: string): Runner | undefined {
  const { commands, trailingAmp } = scanShell(command);
  if (trailingAmp) return undefined;
  let runner: Runner | undefined;
  for (const words of commands) {
    const head = basename(words[0]!);
    if (!runner && head === 'cd') continue;
    if (runner) {
      if (head === 'true' || head === ':') continue;
      if (head === 'tee' && !words.some((word) => word.includes('<'))) continue;
      if (head === 'tail' && /^(?:-\d+|-n ?\d+|--lines=\d+)?$/.test(words.slice(1).join(' ')))
        continue;
      return undefined;
    }
    runner = testRunner(words);
    if (!runner) return undefined;
  }
  return runner;
}

function pytestFailure(lines: string[]): string | undefined {
  // Pytest's final result line, including its -q and collection-error variations.
  const last = (lines.at(-1) ?? '').replace(/^=+|=+$/g, '').trim();
  const summary = /^(.+) in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?$/.exec(last);
  if (!summary) return undefined;
  const counts = summary[1]!.split(/,\s*/);
  if (
    !counts.every((part) =>
      /^\d+ (?:failed|passed|skipped|deselected|xfailed|xpassed|rerun|warnings?|errors?)$/.test(
        part,
      ),
    )
  )
    return undefined;
  const failures = counts.filter((part) => /^[1-9]\d* (?:failed|errors?)$/.test(part));
  return failures.length ? 'pytest reported ' + failures.join(', ') : undefined;
}

function nodeFailure(lines: string[]): string | undefined {
  // The built-in TAP and spec reporters use the same counters with different markers.
  // Require a neighbouring counter and use only the newest summary.
  for (let i = lines.length - 1; i >= 0; i--) {
    const fail = /^(?:#|ℹ)\s+fail\s+(\d+)$/.exec(lines[i]!);
    if (!fail) continue;
    if (
      !/^(?:#|ℹ)\s+pass\s+\d+$/.test(lines[i - 1] ?? '') &&
      !/^(?:#|ℹ)\s+(?:cancelled|skipped)\s+\d+$/.test(lines[i + 1] ?? '')
    )
      continue;
    return Number(fail[1]) > 0 ? `Node reported ${fail[1]} failed` : undefined;
  }
  return undefined;
}

function jsFailure(lines: string[]): string | undefined {
  // Jest and Vitest report totals separately from individual test names and messages.
  for (let i = lines.length - 1; i >= 0; i--) {
    const summary =
      /^(?:Test Suites:|Tests:)\s+(.+), \d+ total$/.exec(lines[i]!) ??
      /^(?:Test Files|Tests)\s+(.+) \(\d+\)$/.exec(lines[i]!);
    if (!summary) continue;
    const counts = summary[1]!.split(/, | \| /);
    if (!counts.every((part) => /^\d+ (?:failed|passed|skipped|todo|pending)$/.test(part)))
      continue;
    const failed = counts.find((part) => /^[1-9]\d* failed$/.test(part));
    return failed ? 'Test runner reported ' + failed : undefined;
  }
  return nodeFailure(lines);
}

/** Return a stable failure summary without paths, ANSI codes or durations. No inference on unknown commands. */
export function verificationFailure(
  command: string,
  stdout: string,
  stderr: string,
): string | undefined {
  if (!/fail|error/i.test(stdout) && !/fail|error/i.test(stderr)) return undefined;
  const runner = verificationRunner(command);
  if (!runner) return undefined;
  const detect = runner === 'pytest' ? pytestFailure : runner === 'node' ? nodeFailure : jsFailure;
  for (const output of [stdout, stderr]) {
    const lines = sanitizeTerminalEscapes(output.slice(-16_000), false)
      .trim()
      .split(/\r?\n/)
      // Keep very long data lines out of the summary matchers without joining
      // the unrelated lines either side into a pair of adjacent counters.
      .map((line) => (line.length <= 512 ? line.trim() : ''));
    const failure = detect(lines);
    if (failure) return failure;
  }
  return undefined;
}

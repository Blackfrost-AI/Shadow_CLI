/**
 * User `/statusline` footer command runner.
 *
 * Runs a user-configured shell command and returns its first stdout line. Session context is
 * passed as SHADOW_* env vars and as a JSON document on stdin (the Claude Code statusLine
 * contract). Bounded: 2 s kill timeout and a 4 KB output cap. Never throws; failures yield ''.
 */
import { spawn } from 'node:child_process';

export interface StatusLineCtx {
  model: string;
  provider: string;
  cwd: string;
  autonomy: string;
}

export const STATUSLINE_TIMEOUT_MS = 2_000;
export const STATUSLINE_MAX_BYTES = 4_096;

export function runStatusLine(cmd: string, ctx: StatusLineCtx, cb: (line: string) => void): void {
  let done = false;
  const finish = (line: string): void => {
    if (done) return;
    done = true;
    // Sanitize control characters so a command's output cannot forge terminal escapes.
    cb(line.replace(/[\x00-\x1f\x7f]/g, ' ').trim());
  };
  try {
    const child = spawn('sh', ['-c', cmd], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        SHADOW_MODEL: ctx.model,
        SHADOW_PROVIDER: ctx.provider,
        SHADOW_CWD: ctx.cwd,
        SHADOW_AUTONOMY: ctx.autonomy,
      },
    });
    let out = '';
    const killer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish('');
    }, STATUSLINE_TIMEOUT_MS);
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < STATUSLINE_MAX_BYTES) out += d.toString();
    });
    child.on('error', () => {
      clearTimeout(killer);
      finish('');
    });
    child.on('close', () => {
      clearTimeout(killer);
      finish((out.split('\n')[0] ?? '').trim());
    });
    // A command that exits before reading stdin closes the pipe; the resulting EPIPE
    // arrives as an async 'error' event (not a throw), so swallow it here.
    child.stdin?.on('error', () => {
      /* broken pipe — command didn't read stdin; ignore */
    });
    try {
      child.stdin?.end(
        JSON.stringify({ model: ctx.model, provider: ctx.provider, cwd: ctx.cwd, autonomy: ctx.autonomy }) + '\n',
      );
    } catch {
      /* stdin may already be closed on a fast-failing command */
    }
  } catch {
    finish('');
  }
}

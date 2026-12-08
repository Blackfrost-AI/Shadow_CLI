/**
 * Clipboard copy — best-effort, platform-native, never throws.
 *
 * Picks the first available copy helper for the platform (macOS pbcopy, Linux
 * wl-copy/xclip/xsel, Windows clip.exe) and pipes `text` to its stdin. Resolves
 * to true on success, false if no helper exists or the copy failed — callers show
 * a toast either way and NEVER crash the TUI on a clipboard miss.
 *
 * SECURITY: `text` is passed only via stdin (never as a argv) so a value
 * containing shell metacharacters or a literal command cannot be injected. The
 * helper binary is invoked by name from PATH with a fixed argv; the user's text
 * never touches a shell.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type CopySpec = { bin: string; args: string[] };

function pickCopySpec(platform: NodeJS.Platform): CopySpec | null {
  switch (platform) {
    case 'darwin':
      return { bin: 'pbcopy', args: [] };
    case 'win32':
      return { bin: 'clip', args: [] };
    case 'linux':
    default:
      // Wayland first (modern), then X11 xclip, then xsel. Caller resolves the
      // first one that actually exists on PATH.
      return { bin: 'wl-copy', args: [] };
  }
}

const LINUX_FALLBACKS: CopySpec[] = [
  { bin: 'xclip', args: ['-selection', 'clipboard'] },
  { bin: 'xsel', args: ['--clipboard', '--input'] },
];

function pathSeparator(): ':' | ';' {
  // Windows PATH is ';'-delimited; splitting on ':' there corrupts drive letters
  // (C:\foo → 'C' + '\foo').
  return process.platform === 'win32' ? ';' : ':';
}

function onPath(bin: string): boolean {
  // Avoid shelling out to `which`/`command -v` (extra process + PATH quirks). A
  // direct PATH scan is deterministic and dependency-free. On Windows we honor
  // PATHEXT (clip.exe, not clip); on POSIX we require a regular file with the
  // executable bit set, so a planted non-executable file is never selected.
  const PATH = (process.env.PATH ?? '').split(pathSeparator()).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of PATH) {
    for (const ext of exts) {
      const candidate = `${dir}/${bin}${ext}`;
      try {
        if (!existsSync(candidate)) continue;
        if (!statSync(candidate).isFile()) continue; // skip directories named like the bin
        if (process.platform !== 'win32') {
          accessSync(candidate, constants.X_OK); // throws if not executable
        }
        return true;
      } catch {
        /* ignore stat/access errors on unreadable or non-exec entries */
      }
    }
  }
  return false;
}

/** Resolve the first actually-installed copy helper for this platform. */
export function resolveClipboardBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): CopySpec | null {
  if (platform === 'linux' || platform === 'freebsd') {
    const wayland: CopySpec = { bin: 'wl-copy', args: [] };
    // Only prefer wl-copy when a Wayland compositor is actually active; on X11 sessions where
    // wl-clipboard happens to be installed, wl-copy fails immediately with "Failed to connect".
    const candidates = env.WAYLAND_DISPLAY ? [wayland, ...LINUX_FALLBACKS] : [...LINUX_FALLBACKS];
    return candidates.find((c) => onPath(c.bin)) ?? null;
  }
  const primary = pickCopySpec(platform);
  return primary && onPath(primary.bin) ? primary : null;
}

/** True if any platform clipboard helper is available. */
export function hasClipboard(): boolean {
  return resolveClipboardBin() !== null;
}

// ── read (paste) ──────────────────────────────────────────────────────────────

type PasteSpec = { bin: string; args: string[] };

/** Read-side helpers, mirroring the copy set: macOS pbpaste, Wayland wl-paste,
 *  X11 xclip/xsel, Windows PowerShell Get-Clipboard (clip.exe is write-only). */
function pastePrimary(platform: NodeJS.Platform): PasteSpec | null {
  switch (platform) {
    case 'darwin':
      return { bin: 'pbpaste', args: [] };
    case 'win32':
      // -Raw preserves newlines as-is instead of returning a line array.
      return { bin: 'powershell', args: ['-NoProfile', '-Command', 'Get-Clipboard', '-Raw'] };
    case 'linux':
    default:
      return { bin: 'wl-paste', args: ['--no-newline'] };
  }
}

const LINUX_PASTE_FALLBACKS: PasteSpec[] = [
  { bin: 'xclip', args: ['-selection', 'clipboard', '-o'] },
  { bin: 'xsel', args: ['--clipboard', '--output'] },
];

/** Resolve the first actually-installed paste helper for this platform. */
export function resolvePasteBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): PasteSpec | null {
  if (platform === 'linux' || platform === 'freebsd') {
    const wayland: PasteSpec = { bin: 'wl-paste', args: ['--no-newline'] };
    const candidates = env.WAYLAND_DISPLAY ? [wayland, ...LINUX_PASTE_FALLBACKS] : [...LINUX_PASTE_FALLBACKS];
    return candidates.find((c) => onPath(c.bin)) ?? null;
  }
  const primary = pastePrimary(platform);
  return primary && onPath(primary.bin) ? primary : null;
}

/** Cap on clipboard reads — a runaway clipboard (screen recording buffer, huge log copy)
 *  must not balloon the composer or the session. 2 MB of text is far beyond any real prompt. */
const READ_CAP_BYTES = 2 * 1024 * 1024;

/**
 * Read the system clipboard as text. Resolves the text ('' for an empty clipboard),
 * or null when no helper exists / the read failed / it exceeded the size cap.
 * Never rejects, and a hung helper is killed after 2s — a paste miss must never
 * wedge the composer.
 */
export function readClipboard(): Promise<string | null> {
  const spec = resolvePasteBin();
  if (!spec) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.bin, spec.args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (val: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish(null);
    }, 2000);
    child.on('error', () => finish(null));
    child.stdout?.on('data', (b: Buffer) => {
      size += b.length;
      if (size > READ_CAP_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish(null);
        return;
      }
      chunks.push(b);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

const READ_IMAGE_CAP_BYTES = 10 * 1024 * 1024;

function runBinaryRead(bin: string, args: string[], capBytes: number, timeoutMs = 2500): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (val: Buffer | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.on('error', () => finish(null));
    child.stdout?.on('data', (b: Buffer) => {
      size += b.length;
      if (size > capBytes) {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        finish(null);
        return;
      }
      chunks.push(b);
    });
    child.on('close', (code) => {
      if (code !== 0 || size === 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks));
    });
  });
}

function sniffImageMediaType(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Read an image (screenshot / copied picture) from the system clipboard, returning base64 + mediaType,
 * or null if the clipboard holds no image (or no helper is available). Never throws.
 */
export async function readClipboardImage(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ mediaType: string; data: string } | null> {
  if (platform === 'darwin') {
    if (onPath('pngpaste')) {
      const buf = await runBinaryRead('pngpaste', ['-'], READ_IMAGE_CAP_BYTES);
      const mt = buf ? sniffImageMediaType(buf) : null;
      if (buf && mt) return { mediaType: mt, data: buf.toString('base64') };
    }
    if (!onPath('osascript')) return null;
    const outPath = join(tmpdir(), `shadow-clip-${randomUUID()}.png`);
    const script = [
      `set outFile to POSIX file ${JSON.stringify(outPath)}`,
      'try',
      '  set imgData to the clipboard as «class PNGf»',
      'on error',
      '  return "no-image"',
      'end try',
      'set fp to open for access outFile with write permission',
      'set eof fp to 0',
      'write imgData to fp',
      'close access fp',
      'return "ok"',
    ].join('\n');
    try {
      const res = await runBinaryRead('osascript', ['-e', script], 1024, 3000);
      if (res && res.toString('utf8').trim() === 'ok' && existsSync(outPath)) {
        const st = statSync(outPath);
        if (st.size > 0 && st.size <= READ_IMAGE_CAP_BYTES) {
          const buf = readFileSync(outPath);
          const mt = sniffImageMediaType(buf);
          if (mt) return { mediaType: mt, data: buf.toString('base64') };
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      try { rmSync(outPath, { force: true }); } catch { /* ignore */ }
    }
  }
  if (platform === 'linux' || platform === 'freebsd') {
    const candidates: Array<{ bin: string; args: string[] }> = env.WAYLAND_DISPLAY
      ? [
          { bin: 'wl-paste', args: ['--type', 'image/png'] },
          { bin: 'xclip', args: ['-selection', 'clipboard', '-t', 'image/png', '-o'] },
        ]
      : [{ bin: 'xclip', args: ['-selection', 'clipboard', '-t', 'image/png', '-o'] }];
    for (const c of candidates) {
      if (!onPath(c.bin)) continue;
      const buf = await runBinaryRead(c.bin, c.args, READ_IMAGE_CAP_BYTES);
      const mt = buf ? sniffImageMediaType(buf) : null;
      if (buf && mt) return { mediaType: mt, data: buf.toString('base64') };
    }
  }
  return null;
}

/**
 * Copy `text` to the system clipboard. Resolves true on success, false otherwise.
 * Never rejects — a clipboard miss is a soft failure, surfaced as a toast.
 */
export function copyToClipboard(text: string): Promise<boolean> {
  const spec = resolveClipboardBin();
  if (!spec) return Promise.resolve(false);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.bin, spec.args, { stdio: ['pipe', 'ignore', 'ignore'] });
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish(false);
    }, 2000);
    timer.unref?.();
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    // Broken-pipe / closed-stdin on a fast helper is an async 'error', not a throw.
    child.stdin?.on('error', () => finish(false));
    try {
      child.stdin?.end(text);
    } catch {
      finish(false);
    }
  });
}

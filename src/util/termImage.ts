/**
 * Inline terminal images — detection + protocol emission + save/open fallback. Hand-rolled to
 * stay dep-light (Shadow runs on ink/react/undici/zod only); the two protocols cover every common
 * macOS terminal:
 *   - iTerm2 OSC 1337 (`ESC ]1337;File=inline=1;...:<base64> BEL`) — iTerm2, Ghostty, WezTerm.
 *   - Kitty graphics APC (`ESC _ G ... ESC \`, chunked base64) — Kitty (and Ghostty/WezTerm).
 *
 * IMPORTANT scrollback caveat: inline images are out-of-band pixel writes — on most terminals they
 * do NOT survive scroll-up (scrollback stores characters, not pixels). Callers MUST also render a
 * durable text placeholder + offer save/open, so an image is never truly lost when it scrolls away.
 * See the `image` TranscriptItem render in flatten.ts.
 */
import { spawn, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, basename } from 'node:path';

/** Cap inline emission: a base64 string this large gets slow/memory-heavy, and huge in-place
 *  images are a poor UX. Beyond this, fall back to save+open only. */
const INLINE_MAX_BYTES = 1_000_000;
/** Base64 ceiling shared by FlatCell and tryViewerFallback so inline-vs-viewer never silently drops. */
export const FULLSCREEN_IMAGE_MAX_B64 = 1_400_000;

const INLINE_IMAGE_TERMINALS = new Set(['ghostty', 'iterm.app', 'iterm2', 'kitty', 'wezterm']);
const TRANSCODABLE_TYPES = new Set(['image/jpeg', 'image/gif', 'image/webp']);

let cachedTranscoder: 'sips' | 'magick' | 'convert' | 'ffmpeg' | null | undefined;
const pngTranscodeCache = new Map<string, string | null>();

function detectPngTranscoder(): 'sips' | 'magick' | 'convert' | 'ffmpeg' | null {
  if (cachedTranscoder !== undefined) return cachedTranscoder;
  const candidates: Array<['sips' | 'magick' | 'convert' | 'ffmpeg', string[]]> =
    process.platform === 'darwin'
      ? [
          ['sips', ['--version']],
          ['magick', ['-version']],
          ['ffmpeg', ['-version']],
        ]
      : [
          ['magick', ['-version']],
          ['convert', ['-version']],
          ['ffmpeg', ['-version']],
        ];
  for (const [bin, args] of candidates) {
    try {
      const r = spawnSync(bin, args, { stdio: 'ignore', timeout: 1500 });
      if (!r.error && r.status === 0) {
        cachedTranscoder = bin;
        return bin;
      }
    } catch {
      /* not installed */
    }
  }
  cachedTranscoder = null;
  return null;
}

/** True when a local CLI transcoder (macOS sips, ImageMagick, or ffmpeg) can convert JPEG/GIF/WebP to PNG. */
export function hasPngTranscoder(): boolean {
  return detectPngTranscoder() !== null;
}

/**
 * Synchronous base64 image → base64 PNG converter for pi-tui's `setImageTranscoder()`.
 * Lets Kitty-protocol terminals (Ghostty, Kitty, WezTerm) render JPEG/GIF/WebP inline.
 */
export function transcodeImageToPng(base64Data: string, mimeType: string): string | null {
  if (mimeType === 'image/png') return base64Data;
  if (!TRANSCODABLE_TYPES.has(mimeType)) return null;
  const bin = detectPngTranscoder();
  if (!bin) return null;
  const cacheKey = `${mimeType}:${base64Data.length}:${base64Data.slice(0, 48)}:${base64Data.slice(-24)}`;
  if (pngTranscodeCache.has(cacheKey)) return pngTranscodeCache.get(cacheKey)!;
  const id = randomUUID();
  const inPath = join(tmpdir(), `shadow-img-in-${id}${extFor(mimeType)}`);
  const outPath = join(tmpdir(), `shadow-img-out-${id}.png`);
  let out: string | null = null;
  try {
    writeFileSync(inPath, Buffer.from(base64Data, 'base64'), { mode: 0o600 });
    const args =
      bin === 'sips'
        ? ['-s', 'format', 'png', inPath, '--out', outPath]
        : bin === 'ffmpeg'
          ? ['-y', '-loglevel', 'error', '-i', inPath, '-frames:v', '1', outPath]
          : [inPath, outPath];
    const r = spawnSync(bin, args, { stdio: 'ignore', timeout: 5000 });
    if (!r.error && r.status === 0) {
      const pngBytes = readFileSync(outPath);
      if (pngBytes.length > 0 && pngBytes.length <= INLINE_MAX_BYTES * 2) {
        out = pngBytes.toString('base64');
      }
    }
  } catch {
    out = null;
  } finally {
    try { rmSync(inPath, { force: true }); } catch { /* ignore */ }
    try { rmSync(outPath, { force: true }); } catch { /* ignore */ }
  }
  if (pngTranscodeCache.size > 32) pngTranscodeCache.clear();
  pngTranscodeCache.set(cacheKey, out);
  return out;
}

export interface ImageTermOpts {
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
}

/** Fullscreen uses pi's managed Kitty placements (crop/delete on scroll). iTerm2's protocol
 *  cannot reliably erase a partially scrolled image; keep a durable file + OS viewer fallback there.
 *  PNG renders natively; JPEG/GIF/WebP render via `transcodeImageToPng` when a transcoder exists. */
export function fullscreenImageProtocol(mediaType: string, opts: ImageTermOpts = {}): 'kitty' | null {
  const canEncode = mediaType === 'image/png' || (TRANSCODABLE_TYPES.has(mediaType) && hasPngTranscoder());
  if (!canEncode || !supportsInlineImages(opts)) return null;
  const env = opts.env ?? process.env;
  const terminal = `${env.TERM_PROGRAM ?? ''} ${env.TERM ?? ''}`.toLowerCase();
  return /kitty|ghostty|wezterm/.test(terminal) || env.KITTY_WINDOW_ID || env.WEZTERM_PANE || env.GHOSTTY_RESOURCES_DIR ? 'kitty' : null;
}

/** Single source of truth shared by FlatCell and tryViewerFallback: true ONLY when fullscreen pi-tui
 *  will actually paint inline pixels for this payload. Prevents silent drops for iTerm2, non-PNGs
 *  without a transcoder, or oversized payloads. */
export function canRenderFullscreenInline(mediaType: string, base64Length: number, opts: ImageTermOpts = {}): boolean {
  return fullscreenImageProtocol(mediaType, opts) !== null && base64Length <= FULLSCREEN_IMAGE_MAX_B64;
}

/** True if stdout is a TTY on a terminal known to render inline images. Conservative — unknown
 *  terminals get the save+open fallback, never raw escape codes (mirrors supportsHyperlinks). */
export function supportsInlineImages(opts: ImageTermOpts = {}): boolean {
  const isTTY = opts.isTTY ?? !!process.stdout.isTTY;
  if (!isTTY) return false;
  const env = opts.env ?? process.env;
  if (env.TMUX || (env.TERM_PROGRAM ?? '').toLowerCase() === 'tmux') return false;
  const tp = (env.TERM_PROGRAM ?? '').toLowerCase();
  if (tp && INLINE_IMAGE_TERMINALS.has(tp)) return true;
  const lc = (env.LC_TERMINAL ?? '').toLowerCase();
  if (lc && INLINE_IMAGE_TERMINALS.has(lc)) return true;
  const term = (env.TERM ?? '').toLowerCase();
  if (term.includes('kitty') || term.includes('wezterm') || term.includes('ghostty')) return true;
  if (env.GHOSTTY_RESOURCES_DIR || env.KITTY_WINDOW_ID || env.WEZTERM_PANE) return true;
  return false;
}

/** Which inline protocol to emit. Kitty ONLY speaks its own graphics protocol; every other capable
 *  terminal also speaks iTerm2's OSC 1337, so prefer the simpler 1337 for them. */
function inlineProtocol(env: NodeJS.ProcessEnv = process.env): 'iterm' | 'kitty' | null {
  const term = env.TERM ?? '';
  const tp = env.TERM_PROGRAM ?? '';
  const lc = env.LC_TERMINAL ?? '';
  if (tp === 'kitty' || term.includes('kitty')) return 'kitty';
  if (
    tp === 'iTerm.app' ||
    tp === 'iTerm2' ||
    lc.startsWith('iTerm') ||
    tp === 'ghostty' ||
    term.includes('ghostty') ||
    tp === 'WezTerm' ||
    term.includes('wezterm')
  ) {
    return 'iterm';
  }
  return null;
}

const BEL = '\x07';
const ST = '\x1b\\'; // String Terminator (ends an APC/DCS sequence).

/** iTerm2 OSC 1337 inline image: `ESC ]1337;File=inline=1;width=W;name=<b64>;size=B:<base64> BEL`. */
function itermImage(bytes: Buffer, cols: number, name: string): string {
  const b64 = bytes.toString('base64');
  const width = cols > 0 ? `width=${cols};` : ''; // cell-width: fits the terminal, scales height
  const safeName = name.replace(/[\x00-\x1f\x7f;]/g, '').slice(0, 80);
  const namePart = safeName ? `name=${Buffer.from(safeName, 'utf8').toString('base64')};` : '';
  return `\x1b]1337;File=inline=1;${width}${namePart}size=${bytes.length}:${b64}${BEL}`;
}

/**
 * Kitty graphics APC, chunked (Kitty caps a single transmission's base64 at ~4096 chars). Raw PNG
 * bytes are sent directly (`f=100,t=d` — NOT `t=f`, which expects a base64-encoded filesystem path);
 * display width set in cells.
 */
function kittyImage(bytes: Buffer, cols: number): string {
  const b64 = bytes.toString('base64');
  const CHUNK = 4096;
  const parts: string[] = [];
  const colOpt = cols > 0 ? `c=${cols},` : '';
  for (let i = 0; i < b64.length; i += CHUNK) {
    const slice = b64.slice(i, i + CHUNK);
    const more = i + CHUNK < b64.length;
    // First chunk carries the action/format; m=1 on every chunk that has another following it.
    const opts = i === 0 ? `${colOpt}a=T,f=100,t=d${more ? ',m=1' : ''}` : more ? 'm=1' : '';
    // APC introducer is ESC _ (0x1b 0x5f), then 'G'. This emitted a bare `ESC G` (0x1b 0x47) —
    // not a recognised escape at all, so Kitty rendered no image AND slice-ansi counted the base64
    // as visible text, letting the row's wrap="truncate" shred it into ~100 chars of garbage in
    // the transcript. The save+open fallback was suppressed too, because supportsInlineImages()
    // had already claimed success.
    parts.push(`\x1b_G${opts};${slice}${ST}`);
  }
  return parts.join('');
}

export interface InlineImageOpts {
  /** Display width in terminal columns (height scales to preserve aspect). 0 = natural size. */
  cols?: number;
  /** Filename (shown in iTerm2's hover/caption; sanitized). */
  name?: string;
}

/**
 * Build the inline-image escape for `bytes`, or return null if the terminal can't render inline
 * (caller falls back to the text placeholder + save/open). Also null if the image exceeds
 * {@link INLINE_MAX_BYTES} (too large to inline cleanly).
 */
export function inlineImageEsc(bytes: Buffer, opts: InlineImageOpts = {}): string | null {
  const proto = inlineProtocol();
  if (!proto) return null;
  if (bytes.length > INLINE_MAX_BYTES) return null;
  const cols = opts.cols ?? 0;
  const name = opts.name ?? '';
  return proto === 'kitty' ? kittyImage(bytes, cols) : itermImage(bytes, cols, name);
}

const MEDIA_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/** File extension for a media type. Always a KNOWN image extension — never derived from the
 *  (tool-influenced) name: a `.command`/`.sh` suffix would make macOS `open` EXECUTE the saved
 *  file instead of handing it to Preview. Unknown media types fall back to .png so the bytes
 *  still reach an image viewer rather than a shell. */
function extFor(mediaType: string): string {
  return MEDIA_EXT[mediaType] || '.png';
}

/**
 * Write image bytes to `~/.shadow/img-cache/` and return the path. Never opens anything.
 *
 * `name` is only a readability hint for the filename. It is frequently a full PATH, and the
 * sanitizer turns every separator into `_`, which is why these files look like
 * `_var_folders_cz_…-<uuid>.png` — the leading segment is a flattened directory, not a title.
 */
export function saveImage(bytes: Buffer, mediaType: string, name?: string): string {
  const dir = join(homedir(), '.shadow', 'img-cache');
  mkdirSync(dir, { recursive: true });
  // basename first: a full path contributed nothing but noise to the filename.
  const hint = name ? basename(name) : '';
  const safeName = hint.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
  const fname = `${safeName ? safeName + '-' : ''}${randomUUID()}${extFor(mediaType)}`;
  const path = join(dir, fname);
  writeFileSync(path, bytes);
  return path;
}

/**
 * True when launching a GUI viewer is appropriate: a real interactive terminal, not opted out.
 *
 * The distinction this draws was previously missing, and it mattered: `supportsInlineImages()`
 * returning false means EITHER "a TTY that can't draw inline graphics" (open the viewer — correct)
 * OR "stdout isn't a terminal at all" (piped, headless, CI, a test) — where launching Preview is
 * exactly wrong. The test suite mounts the TUI and exercises `/image`, so every `npm test` run
 * popped a Preview window over the user's screen showing a 7-byte fixture, and left the file
 * behind in the REAL ~/.shadow/img-cache. 99 of them accumulated before anyone traced it.
 */
export function canOpenViewer(env: NodeJS.ProcessEnv = process.env, isTTY = !!process.stdout.isTTY): boolean {
  if (!isTTY) return false;
  if (env.SHADOW_NO_IMAGE_OPEN === '1') return false;
  if (env.NODE_ENV === 'test' || env.VITEST || env.JEST_WORKER_ID) return false;
  return true;
}

/**
 * Durable fallback for terminals that can't draw inline: save the bytes and open them in the OS
 * viewer (Preview.app on macOS, xdg-open elsewhere). Returns the saved path — which is returned
 * whether or not the viewer was launched, so a non-interactive caller can still surface it.
 */
export function saveAndOpen(bytes: Buffer, mediaType: string, name?: string): string {
  const path = saveImage(bytes, mediaType, name);
  if (!canOpenViewer()) return path; // nobody is watching — never launch a GUI
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(opener, [path], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // No viewer available — the file is still on disk; the returned path lets the user open it.
    });
    child.unref();
  } catch {
    // No viewer available — the file is still on disk; the returned path lets the user open it.
  }
  return path;
}

/** One-call viewer fallback for transcript image cells: if the terminal can't paint inline
 *  pixels for this exact payload (format, size, or protocol) and a viewer can be opened, save the
 *  bytes and open them. Returns the saved path, or null when inline renders or no viewer applies. */
export function tryViewerFallback(
  bytes: string,
  mediaType: string,
  name?: string,
  opts: { fullscreen?: boolean } = {},
): string | null {
  const willRenderInline = opts.fullscreen
    ? canRenderFullscreenInline(mediaType, bytes.length)
    : supportsInlineImages() && Buffer.byteLength(bytes, 'base64') <= INLINE_MAX_BYTES;
  if (willRenderInline || !canOpenViewer()) return null;
  try {
    return saveAndOpen(Buffer.from(bytes, 'base64'), mediaType, name);
  } catch {
    return null;
  }
}

/** Human-readable byte size, e.g. "234 KB", "1.5 MB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

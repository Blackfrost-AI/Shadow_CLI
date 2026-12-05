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
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, basename } from 'node:path';

/** Cap inline emission: a base64 string this large in a single Ink <Text> node gets slow/memory-
 *  heavy, and huge in-place images are a poor UX. Beyond this, fall back to save+open only. */
const INLINE_MAX_BYTES = 1_000_000;

const INLINE_IMAGE_TERMINALS = new Set(['ghostty', 'iTerm.app', 'iTerm2', 'kitty', 'WezTerm']);

export interface ImageTermOpts {
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
}

/** Fullscreen uses pi's managed Kitty placements (crop/delete on scroll). iTerm2's protocol
 * cannot reliably erase a partially scrolled image; keep a durable file/description there.
 * PNG is the wire format supported by Kitty's direct encoded-image transmission. */
export function fullscreenImageProtocol(mediaType: string, opts: ImageTermOpts = {}): 'kitty' | null {
  if (mediaType !== 'image/png' || !supportsInlineImages(opts)) return null;
  const env = opts.env ?? process.env;
  const terminal = `${env.TERM_PROGRAM ?? ''} ${env.TERM ?? ''}`.toLowerCase();
  return /kitty|ghostty|wezterm/.test(terminal) || env.KITTY_WINDOW_ID || env.WEZTERM_PANE || env.GHOSTTY_RESOURCES_DIR ? 'kitty' : null;
}

/** True if stdout is a TTY on a terminal known to render inline images. Conservative — unknown
 *  terminals get the save+open fallback, never raw escape codes (mirrors supportsHyperlinks). */
export function supportsInlineImages(opts: ImageTermOpts = {}): boolean {
  const isTTY = opts.isTTY ?? !!process.stdout.isTTY;
  if (!isTTY) return false;
  const env = opts.env ?? process.env;
  // F02-03: INSIDE tmux the OSC 1337 / Kitty payloads only reach the outer terminal when the user
  // has explicitly configured allow-passthrough — otherwise tmux swallows them, so nothing renders
  // AND (because this function had claimed success) the save+open fallback was suppressed too:
  // silent failure. There is no reliable runtime signal for passthrough being on, so under tmux
  // we claim nothing — the durable placeholder + save/open fallback always runs instead.
  if (env.TMUX || env.TERM_PROGRAM === 'tmux') return false;
  const tp = env.TERM_PROGRAM;
  if (tp && INLINE_IMAGE_TERMINALS.has(tp)) return true;
  const lc = env.LC_TERMINAL;
  if (lc && INLINE_IMAGE_TERMINALS.has(lc)) return true;
  const term = env.TERM ?? '';
  if (term.includes('kitty') || term.includes('wezterm') || term.includes('ghostty')) return true;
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

/** iTerm2 OSC 1337 inline image: `ESC ]1337;File=inline=1;width=W;name=N:size=B:<base64> BEL`. */
function itermImage(bytes: Buffer, cols: number, name: string): string {
  const b64 = bytes.toString('base64');
  const width = cols > 0 ? `width=${cols};` : ''; // cell-width: fits the terminal, scales height
  const safeName = name.replace(/[\x00-\x1f\x7f;]/g, '').slice(0, 80);
  const namePart = safeName ? `name=${safeName};` : '';
  return `\x1b]1337;File=inline=1;${width}${namePart}size=${bytes.length};:${b64}${BEL}`;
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
 *  pixels but a viewer can be opened, save the bytes and open them. Returns the saved path (so
 *  the caller can surface it), or null when no fallback applies / the save failed. Best-effort —
 *  never throws, so a failed save/open cannot break the transcript. */
export function tryViewerFallback(bytes: string, mediaType: string, name?: string): string | null {
  if (supportsInlineImages() || !canOpenViewer()) return null;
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

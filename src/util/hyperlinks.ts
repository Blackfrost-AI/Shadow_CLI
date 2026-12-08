/**
 * OSC 8 terminal hyperlinks — detection + escape wrapper.
 *
 * Many modern terminals (iTerm2, Ghostty, Kitty, WezTerm, GNOME Terminal, …)
 * render `ESC ]8;;<url> BEL <text> ESC ]8;; BEL` as a clickable hyperlink. This is
 * a ZERO-telemetry nicety: the URL is rendered client-side by the user's own
 * terminal; Shadow makes no network call to "shorten" or "track" anything.
 *
 * Detection is conservative: unless the terminal is known to support OSC 8 we
 * render plain text, so a link never shows raw escape codes. Ported (and slimmed)
 * from the reverse-engineered the reference client `supports-hyperlinks` helper.
 */

const HYPERLINK_TERMINALS = new Set([
  'ghostty',
  'hyper',
  'kitty',
  'alacritty',
  'iterm.app',
  'iterm2',
  'wezterm',
  'vscode',
  'warpterminal',
  'zed',
  'rio',
  'foot',
  'contour',
]);

export interface HyperlinkOpts {
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
}

/** True if stdout is a TTY on a terminal known to render OSC 8 hyperlinks. */
export function supportsHyperlinks(opts: HyperlinkOpts = {}): boolean {
  const isTTY = opts.isTTY ?? !!process.stdout.isTTY;
  if (!isTTY) return false;
  const env = opts.env ?? process.env;

  const tp = (env.TERM_PROGRAM ?? '').toLowerCase();
  const lc = (env.LC_TERMINAL ?? '').toLowerCase();
  const term = (env.TERM ?? '').toLowerCase();

  if (tp && HYPERLINK_TERMINALS.has(tp)) return true;
  if (lc && HYPERLINK_TERMINALS.has(lc)) return true;
  if (term.includes('kitty') || term.includes('wezterm') || term.includes('ghostty') || term.includes('foot') || term.includes('rio')) {
    return true;
  }
  if (env.GHOSTTY_RESOURCES_DIR || env.KITTY_WINDOW_ID || env.WEZTERM_PANE || env.ALACRITTY_WINDOW_ID || env.WT_SESSION) {
    return true;
  }
  // tmux passthrough can forward OSC 8 to a capable outer terminal; be optimistic
  // only when the outer terminal is identifiable via LC_TERMINAL.
  if (tp === 'tmux' && lc && HYPERLINK_TERMINALS.has(lc)) return true;
  return false;
}

/**
 * Wrap `text` as an OSC 8 hyperlink to `url`. Callers MUST gate on
 * {@link supportsHyperlinks} first; this emits raw escapes unconditionally.
 * `url` is sanitized (control chars stripped) so a malicious value can't inject
 * a second OSC sequence.
 */
export function hyperlink(text: string, url: string): string {
  const safeUrl = url.replace(/[\x00-\x1f\x7f]/g, '');
  return `\x1b]8;;${safeUrl}\x07${text}\x1b]8;;\x07`;
}

const SINGLE_OSC8_RE = /^\x1b\]8;;([^\x07]*)\x07([\s\S]*)\x1b\]8;;\x07$/;

/** If `s` is a single complete OSC 8 hyperlink token, return its URL and visible label. */
export function splitOsc8Link(s: string): { url: string; label: string } | null {
  const m = SINGLE_OSC8_RE.exec(s);
  if (!m) return null;
  const label = m[2]!;
  // Ensure there isn't a second OSC sequence nested inside label.
  if (label.includes('\x1b]8;;')) return null;
  return { url: m[1]!, label };
}

/**
 * Kitty CSI-u & legacy keyboard + mouse helpers shared across Shadow overlays.
 *
 * ProcessTerminal negotiates Kitty keyboard protocol flags 7 (disambiguate + event types +
 * alternate keys). Overlays that check raw `data === '\x1b'`, `data === 'G'`, or
 * `!/[\x00-\x1f\x7f]/.test(data)` break whenever the terminal sends CSI-u sequences like
 * `\x1b[27u`, `\x1b[71;2u`, or `\x1b[47u`. Every overlay routes printable text and hotkeys
 * through these helpers so legacy terminals and Kitty/Ghostty/WezTerm behave identically.
 */
import { decodePrintableKey, matchesKey } from '@earendil-works/pi-tui';

/**
 * Decode a single printable character or pasted plain text chunk from raw terminal input.
 * Returns null for non-printable control/navigation keys (Escape, arrows, Ctrl+*, Alt+*, etc.).
 */
export function printableText(data: string): string | null {
  if (!data) return null;
  // Kitty CSI-u printable key (plain or Shift-modified; rejects Ctrl/Alt/Super).
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined) return decoded;
  // Reject any ANSI escape sequence or C0/DEL control character.
  if (/[\x00-\x1f\x7f]/.test(data)) return null;
  return data;
}

/** True when `data` represents the exact printable character `ch` (case-sensitive), under legacy or Kitty CSI-u. */
export function isKeyChar(data: string, ch: string): boolean {
  if (data === ch) return true;
  const p = printableText(data);
  return p === ch;
}

/** Match a single ASCII letter case-insensitively under both legacy and Kitty CSI-u. */
export function keyLowerChar(data: string): string | null {
  const p = printableText(data);
  if (!p || p.length !== 1) return null;
  return p.toLowerCase();
}

/** Return the digit string ('0'-'9', or multi-digit paste) if `data` is purely digits. */
export function digitInput(data: string): string | null {
  const p = printableText(data);
  if (!p || !/^\d+$/.test(p)) return null;
  return p;
}

/** True for Space under both legacy (' ') and Kitty CSI-u (`\x1b[32u`). */
export function isSpaceKey(data: string): boolean {
  return data === ' ' || matchesKey(data, 'space');
}

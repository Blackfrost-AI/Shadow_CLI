// src/tui/wordmark.ts — compact SHADOW banner for narrow terminals (<53 cols).
//
// Drawn in crisp double-line box-drawing glyphs (╔ ═ ╗ ╦ ╠ ╣ ╩ ╚ ╝ ║): single-width
// everywhere (zero emoji or variation selectors), matching the retro block-shadow aesthetic
// of SHADOW_LOGOTYPE while fitting terminals down to 25 columns.
//
// Single source of truth: both the pi shell and Ink shell pull from src/tui/brand.ts.
//
// MUST stay a PLAIN template literal, NOT String.raw: Bun's --compile bundler ASCII-escapes
// box glyphs to \uXXXX, and String.raw would keep that escape LITERAL.
export const SHADOW_ART = `╔═╗ ╦ ╦ ╔═╗ ╦═╗ ╔═╗ ╦ ╦
╚═╗ ╠═╣ ╠═╣ ║ ║ ║ ║ ║║║
╚═╝ ╩ ╩ ╩ ╩ ╩═╝ ╚═╝ ╚╩╝`.split('\n');

/** Rendered width of the compact banner — used to decide layout before rendering. */
export const SHADOW_ART_WIDTH = Math.max(...SHADOW_ART.map((l) => [...l].length));

import type { TerminalRenderer } from './commandCatalog.js';

/** Shadow uses the fullscreen pi-tui terminal renderer exclusively. */
export function terminalRenderer(_env: NodeJS.ProcessEnv = process.env): TerminalRenderer {
  return 'pi';
}

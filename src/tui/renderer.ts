import type { TerminalRenderer } from './commandCatalog.js';

/** The fullscreen Shadow terminal is the interactive default. Ink remains an explicit compatibility fallback. */
export function terminalRenderer(env: NodeJS.ProcessEnv = process.env): TerminalRenderer {
  return env.SHADOW_TUI === 'ink' ? 'ink' : 'pi';
}

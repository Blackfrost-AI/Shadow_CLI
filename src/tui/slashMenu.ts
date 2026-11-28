// src/tui/slashMenu.ts — the `/` dropdown + argument pickers (extracted from tui.tsx, plan 2.4).
// This is the session picker (`/resume`), the turn picker (`/rewind`), and the model/local
// provider pickers (`/model`, `/local`) — the enumerable FIRST-argument menus each command opens.
import type { ShadowConfig } from '../config.js';
import { type RewindableTurn } from '../state/rewind.js';
import { fuzzyRank } from '../util/fuzzy.js';
import { isPathLikeSlashToken } from './composer.js';
import { SLASH_COMMANDS, findSlashCommand, slashDispatchName, type SlashCommand } from './slash.js';
import { classifySlashCommand, resolveArgCompletions, type ArgCompletion } from './slashCatalog.js';

export type { ArgCompletion };

// ── Slash commands (the `/` dropdown) ────────────────────────────────────────
/** A dropdown row: a command, or (when `base` is set) a completed first ARGUMENT of one —
 *  `name` then holds the full submission text ("/theme colorblind") and `base` the command. */
export interface SlashMenuItem extends SlashCommand {
  base?: string;
  /** Display name can differ from the stable id submitted by a session picker. */
  label?: string;
  /** An informational row ("no prior sessions yet") — shown, but never completed or run. */
  hint?: boolean;
}

/**
 * What a DYNAMIC completion may look at. The commands that most need a picker are exactly the
 * ones whose vocabulary only exists at runtime — which session to resume, which turn to rewind
 * to, which rule to remove — so a completion may be a function of the live session instead of a
 * constant. Keep this surface small and cheap: it is called on every keystroke while the menu
 * is open.
 */
export interface ArgContext {
  cfg: ShadowConfig;
  workspaceRoot: string;
  /** Prior sessions, newest first (for /resume). */
  sessions: { id: string; label: string; title?: string }[];
  /**
   * The rewindable SNAPSHOT turns this session has (for /rewind), newest first, each carrying
   * the prompt that produced its turn (F08-07 — the picker names turns by what the user asked,
   * not just an index, and a rewind prefills that prompt back into the composer).
   */
  turns: RewindableTurn[];
  /** Extra directories granted this session (for /add-dir remove). */
  extraRoots: string[];
}

/**
 * Build the dropdown for the current composer text.
 *  - `/wor` → commands, FUZZY-ranked (`/thm` finds /theme)
 *  - bare `/` → the curated browse list, with pure-alias rows folded out (they still match typed)
 *  - `/cmd part` → the command's known arguments, fuzzy-filtered (including multi-word args);
 *    `current` (dispatch → active value) marks the live setting so pickers double as status readouts
 */
export function slashMatches(
  input: string,
  current?: Record<string, string | undefined>,
  ctx?: ArgContext,
  extra: SlashCommand[] = [],
): SlashMenuItem[] {
  if (!input.startsWith('/')) return [];
  if (isPathLikeSlashToken(input.split(/\s/, 1)[0]!)) return []; // classify the command, not a name being searched
  const all = extra.length ? [...SLASH_COMMANDS, ...extra] : SLASH_COMMANDS;
  const sp = input.indexOf(' ');
  if (sp < 0) {
    const q = input.slice(1);
    if (!q) return all.filter((c) => !/\balias\b/i.test(c.desc));
    // NAME-only fuzzy — deliberately no description search: Enter runs the selected row, and
    // a desc match on a mistyped name ("/modle") would execute an unrelated command instead
    // of falling through to the did-you-mean suggestion.
    return fuzzyRank(all, q, (c) => c.name.slice(1)).map((r) => r.item);
  }
  const cmd = findSlashCommand(input.slice(0, sp), extra);
  if (!cmd) return [];
  const dispatch = slashDispatchName(cmd);
  const partial = input.slice(sp + 1);
  const completions = resolveArgCompletions(dispatch, partial, ctx, {
    allowHints: true,
    current: current?.[dispatch],
  });
  if (!completions.length) return [];
  return completions.map((a) => ({
    name: a.value ? `${cmd.name} ${a.value}` : cmd.name,
    desc: a.desc,
    dispatch: cmd.dispatch,
    base: cmd.name,
    ...(a.label ? { label: a.label } : {}),
    ...(a.value ? {} : { hint: true }),
  }));
}

/** Classify a `/`-leading submission for Ink: known command, renderer-unavailable command,
 *  likely typo (with did-you-mean), or a filesystem path / message passed to the agent. */
export function classifySlash(
  task: string,
  extra: SlashCommand[] = [],
): {
  cmd?: SlashCommand;
  kind: 'command' | 'unavailable' | 'typo' | 'message';
  suggestion?: string;
  unavailableReason?: string;
} {
  const result = classifySlashCommand(task, 'ink', extra);
  if (result.kind === 'command') {
    const cmd = findSlashCommand(result.command.name, extra) ?? {
      name: result.command.name,
      desc: result.command.desc,
      ...(result.command.dispatch ? { dispatch: result.command.dispatch } : {}),
    };
    return { cmd, kind: 'command' };
  }
  if (result.kind === 'custom') {
    return { cmd: result.custom, kind: 'command' };
  }
  if (result.kind === 'unavailable') {
    return {
      cmd: { name: result.command.name, desc: result.command.desc },
      kind: 'unavailable',
      unavailableReason: result.reason,
    };
  }
  if (result.kind === 'message') return { kind: 'message' };
  return { kind: 'typo', suggestion: result.suggestion };
}

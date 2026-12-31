/**
 * Shared slash-command classification, argument vocabularies, and progressive help builder.
 *
 * Used by BOTH the default Shadow fullscreen shell (`src/app/app.ts`) and the Ink fallback
 * (`src/tui/slashMenu.ts`, `src/tui/slash.ts`), plus the plain REPL (`src/cli/replSlash.ts`).
 * Keeping classification and argument completions in one module prevents the renderers from
 * drifting on path passthrough, case-insensitivity, unavailable-command errors, typo hints,
 * and subcommand autocomplete.
 */
import type { ShadowConfig } from '../config.js';
import { effortDescription } from '../agent/effort.js';
import { listLocalModels } from '../local/garage.js';
import type { RewindableTurn } from '../state/rewind.js';
import { customStyleNames } from '../agent/styles.js';
import { fuzzyRank } from '../util/fuzzy.js';
import {
  TERMINAL_COMMANDS,
  commandHandler,
  findTerminalCommand,
  terminalCommandsFor,
  type TerminalCommand,
  type TerminalRenderer,
} from './commandCatalog.js';
import { isPathLikeSlashToken, pathExistsSafe } from './composer.js';
import { C, THEME_DESCRIPTIONS, THEME_NAMES } from './theme.js';

export interface ArgCompletion {
  value: string;
  desc: string;
  label?: string;
}

export interface SharedArgContext {
  cfg: ShadowConfig;
  workspaceRoot: string;
  sessions?: { id: string; label: string; title?: string }[];
  turns?: RewindableTurn[];
  extraRoots?: string[];
  consultProfiles?: { profile: string; provider: string; model: string }[];
}

export type ArgProvider = ArgCompletion[] | ((ctx: SharedArgContext) => ArgCompletion[]);

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * Canonical argument completions keyed by `/<handler>` so aliases (e.g. `/color` → `/theme`,
 * `/output-style` → `/style`) automatically inherit the exact same completions.
 */
export const SHARED_ARG_COMPLETIONS: Record<string, ArgProvider> = {
  '/accessibility': [
    { value: 'motion off', desc: 'Disable spinner animation; keep status updates' },
    { value: 'motion on', desc: 'Enable spinner animation' },
  ],
  '/logo': [
    { value: 'off', desc: 'Use the compact welcome header' },
    { value: 'on', desc: 'Show the large welcome wordmark' },
  ],
  '/help': [
    { value: 'overview', desc: 'Quick start, everyday commands, and essential keys' },
    { value: 'keys', desc: 'Keyboard shortcuts and approval controls' },
    { value: 'all', desc: 'Complete slash-command catalog' },
  ],
  '/theme': [
    ...THEME_NAMES.map((n) => ({ value: n, desc: THEME_DESCRIPTIONS[n] })),
    { value: 'preview', desc: 'Try a theme without saving it (/theme preview <name>)' },
    { value: 'list', desc: 'List every theme with its description' },
  ],
  '/effort': EFFORT_LEVELS.map((l) => ({ value: l, desc: effortDescription(l) })),
  '/autonomy': [
    { value: 'manual', desc: 'Approve every tool call' },
    { value: 'auto-read', desc: 'Reads are automatic; writes and commands ask' },
    { value: 'auto-edit', desc: 'Reads and edits are automatic; commands ask' },
    { value: 'full', desc: 'Routine tools run without asking; this session keeps its current filesystem boundary' },
  ],
  '/style': () => [
    { value: 'proactive', desc: 'Lead with the result; act, then report' },
    { value: 'explanatory', desc: 'Explain the reasoning alongside the work' },
    { value: 'learning', desc: 'Teach while working — more context, more why' },
    { value: 'procedural', desc: 'Terse step-by-step execution' },
    ...customStyleNames().map((name) => ({ value: name, desc: 'Custom output style' })),
  ],
  '/plan': [
    { value: 'on', desc: 'Enter plan mode (reads free, writes held)' },
    { value: 'off', desc: 'Exit plan mode (writes allowed, autonomy → manual)' },
    { value: 'status', desc: 'Show current plan mode status' },
  ],
  '/copy': [{ value: 'code', desc: 'Copy only the last fenced code block' }],
  '/export': [{ value: 'html', desc: 'Export a standalone HTML transcript (/export html [path])' }],
  '/plugins': [
    { value: 'list', desc: 'List installed plugins' },
    { value: 'enable', desc: 'Enable an installed plugin: /plugins enable <name>' },
    { value: 'disable', desc: 'Disable a plugin: /plugins disable <name>' },
  ],
  '/harness': [
    { value: 'list', desc: 'Show the Security foundation and installed add-ons' },
    { value: 'show', desc: 'Inspect an add-on: /harness show <id>' },
    { value: 'enable', desc: 'Add an add-on to future new sessions' },
    { value: 'disable', desc: 'Remove an add-on from future new sessions' },
    { value: 'use', desc: 'Use one add-on: /harness use <id>' },
    { value: 'use security', desc: 'Use the Security foundation by itself' },
  ],
  '/skills': [
    { value: 'list', desc: 'List installed repository & global skills' },
    { value: 'run', desc: 'Invoke a user-invocable skill: /skills run <name>' },
    { value: 'enable', desc: 'Re-enable an operator-disabled skill' },
    { value: 'disable', desc: 'Disable a skill for future sessions' },
    { value: 'pending', desc: 'List learned-skill candidates awaiting review' },
    { value: 'show', desc: 'Inspect a candidate: /skills show <name>' },
    { value: 'validate', desc: 'Check a candidate and its evidence receipts' },
    { value: 'activate', desc: 'Explicitly activate a validated candidate' },
    { value: 'reject', desc: 'Reject a candidate with a reason' },
    { value: 'rollback', desc: 'Restore an archived active generation' },
  ],
  '/memory': [
    { value: 'list', desc: 'List all project memory facts' },
    { value: 'show', desc: 'Inspect one fact: /memory show <key>' },
    { value: 'set', desc: 'Store a fact: /memory set <key> <value>' },
    { value: 'delete', desc: 'Delete a fact: /memory delete <key>' },
  ],
  '/config': [
    { value: 'show', desc: 'Show safe runtime settings (secrets hidden)' },
    { value: 'list', desc: 'Show safe runtime settings (alias for show)' },
    { value: 'get temperature', desc: 'Show self-hosted sampling temperature' },
    { value: 'set temperature', desc: 'Append a value from 0..2 (default 1.0)' },
    { value: 'get fastMode', desc: 'Show Anthropic fast mode' },
    { value: 'set fastMode', desc: 'Append on/off' },
    { value: 'get effort', desc: 'Show reasoning effort' },
    { value: 'set effort', desc: 'Append low | medium | high | xhigh | max' },
    { value: 'get cacheTtl', desc: 'Show prompt-cache TTL' },
    { value: 'set cacheTtl', desc: 'Append 5m or 1h' },
    { value: 'get maxIterations', desc: 'Show the agent loop cap' },
    { value: 'set maxIterations', desc: 'Append a non-negative integer' },
    { value: 'get maxOutputTokens', desc: 'Show the per-call output cap' },
    { value: 'set maxOutputTokens', desc: 'Append an integer ≥ 256' },
    { value: 'get autoClassifier', desc: 'Show automatic safety classification' },
    { value: 'set autoClassifier', desc: 'Append on/off' },
    { value: 'get parallelTools', desc: 'Show parallel tool execution' },
    { value: 'set parallelTools', desc: 'Append on/off' },
    { value: 'get costWarnUSD', desc: 'Show the session cost warning threshold' },
    { value: 'set costWarnUSD', desc: 'Append a positive USD amount' },
  ],
  '/mcp': [
    { value: 'list', desc: 'List configured MCP servers' },
    { value: 'get', desc: 'Inspect one server: /mcp get <name>' },
    { value: 'add', desc: 'Add an HTTP or --command MCP server' },
    { value: 'test', desc: 'Test a configured connector: /mcp test <name>' },
    { value: 'reconnect', desc: 'Reconnect a connector: /mcp reconnect <name>' },
    { value: 'timeout', desc: 'Set call deadline: /mcp timeout <name> <seconds>' },
    { value: 'tools', desc: 'Set tool allowlist: /mcp tools <name> <all|names>' },
    { value: 'enable browser', desc: 'Add isolated Chrome tools (requires Node/npm+npx)' },
    { value: 'enable context-cooler', desc: 'Add token-efficient ctx_* retrieval tools' },
    { value: 'disable', desc: 'Disable a server: /mcp disable <name>' },
  ],
  '/ops': [
    { value: 'scope', desc: 'Configure operator engagement scope: /ops scope [preset|add|exclude|network|local|clear]' },
    { value: 'auth', desc: 'Manage masked target auth headers: /ops auth [list|set <Header> <val>|clear]' },
    { value: 'status', desc: 'Show current security ops run status and goals' },
    { value: 'graph', desc: 'Show security ops graph overview' },
    { value: 'pause', desc: 'Pause dispatch of new ops workers' },
    { value: 'resume', desc: 'Resume a paused security ops run' },
    { value: 'stop', desc: 'Stop an active intent: /ops stop <intentId>' },
    { value: 'recover', desc: 'Recover orphaned claims from interrupted workers' },
    { value: 'prove', desc: 'Attest a goal: /ops prove <goalId> --reason <text>' },
    { value: 'complete', desc: 'Mark the active ops run completed' },
    { value: 'abort', desc: 'Abort the active ops run' },
    { value: 'help', desc: 'Show /ops usage' },
  ],
  '/work': [
    { value: 'list', desc: 'List live agents, shells, and plan items' },
    { value: 'artifacts', desc: 'Inspect retained worktree artifacts' },
    { value: 'show', desc: 'Inspect a work item: /work show <id>' },
    { value: 'cancel', desc: 'Cancel a background subagent: /work cancel <id>' },
    { value: 'kill', desc: 'Kill a background shell or watcher: /work kill <id>' },
    { value: 'pause', desc: 'Pause a background subagent: /work pause <id>' },
    { value: 'resume', desc: 'Resume a paused subagent: /work resume <id>' },
    { value: 'priority', desc: 'Set queued priority: /work priority <id> <low|normal|high>' },
    { value: 'retry', desc: 'Retry a finished subagent: /work retry <id> --confirm' },
    { value: '--all-sessions', desc: 'Show historical work across sessions' },
  ],
  '/jobs': [
    { value: 'list', desc: 'Browse persistent project jobs' },
    { value: 'show', desc: 'Inspect a job: /jobs show <id>' },
    { value: 'start', desc: 'Start a prepared attempt: /jobs start <id>' },
    { value: 'retry', desc: 'Prepare a retry: /jobs retry <id> [follow-up]' },
    { value: 'cancel', desc: 'Cancel a job and descendants: /jobs cancel <id>' },
    { value: 'recover', desc: 'Mark abandoned attempts interrupted' },
  ],
  '/room': [
    { value: 'list', desc: 'Open project room messages' },
    { value: 'send', desc: 'Post a project room message: /room send <room> <text>' },
  ],
  '/consult': (ctx) => [
    { value: 'list', desc: 'List prior read-only consultations' },
    { value: 'follow', desc: 'Continue a consultation: /consult follow <id> <question>' },
    { value: 'cancel', desc: 'Cancel a running consultation: /consult cancel <id>' },
    { value: 'current', desc: 'Consult the current model: /consult current <question>' },
    ...(ctx.consultProfiles ?? []).map((p) => ({
      value: /\s/.test(p.profile) ? JSON.stringify(p.profile) : p.profile,
      label: p.profile,
      desc: `Consult ${p.provider}/${p.model}`,
    })),
  ],
  '/team': [
    { value: 'second-opinion', desc: 'One read-only reviewer: /team second-opinion <task>' },
    { value: 'implement-review', desc: 'Retained worktree + independent reviewer' },
    { value: 'parallel-team', desc: 'Two independent perspectives and synthesis' },
    { value: 'pipeline', desc: 'Explicit ordered steps (see --json)' },
    { value: 'debate', desc: 'Evidence, challenge, and structured verdict' },
    { value: 'solve', desc: 'Bounded research and synthesis' },
    { value: '--json', desc: 'Advanced JSON spec: /team --json {...}' },
  ],
  '/conductor': [
    { value: '--json', desc: 'Legacy spec or explicit versioned envelope; blackbox-v1 requires a host handler' },
  ],
  '/review': [
    { value: 'working', desc: 'Review uncommitted working-tree changes' },
    { value: 'base', desc: 'Compare against a branch: /review base [branch]' },
    { value: 'commit', desc: 'Review a specific commit: /review commit [sha]' },
    { value: 'findings', desc: 'Open findings from the last model review' },
  ],
  '/context': [
    { value: 'pin', desc: 'Pin a file into context: /context pin <path>' },
    { value: 'exclude', desc: 'Exclude a file from context: /context exclude <path>' },
    { value: 'remove', desc: 'Remove a managed context source: /context remove <path>' },
  ],
  '/checks': [
    { value: 'list', desc: 'Open the project check picker' },
    { value: 'run', desc: 'Run a configured check: /checks run <id>' },
    { value: 'select', desc: 'Require checks for this task: /checks select <ids...>' },
    { value: 'history', desc: 'View recorded check evidence' },
  ],
  '/findings': [
    { value: 'import', desc: 'Import JSON/SARIF findings: /findings import <path>' },
    { value: 'scope', desc: 'Record assessment scope: /findings scope <text>' },
    { value: 'export', desc: 'Export local security findings report' },
  ],
  '/sessions': [
    { value: 'search', desc: 'Search selected project transcripts: /sessions search <query>' },
    { value: 'pinned', desc: 'Show only pinned sessions' },
    { value: 'projects', desc: 'Manage selected session-library projects' },
    { value: 'add', desc: 'Add a project directory: /sessions add <path>' },
    { value: 'remove', desc: 'Remove a project directory: /sessions remove <path>' },
  ],
  '/agents': [
    { value: 'kill', desc: 'Cancel a running background agent: /agents kill <id|all>' },
    { value: 'kill all', desc: 'Cancel every running background agent' },
  ],
  '/tasks': [{ value: 'clear', desc: 'Clear the live task list' }],
  '/image': [{ value: 'clear', desc: 'Drop queued image attachments' }],
  '/goal': [{ value: 'clear', desc: 'End the active mission' }],
  '/keybindings': [
    { value: 'show', desc: 'Show active keybindings' },
    { value: 'init', desc: 'Write a starter ~/.shadow/keybindings.json (Ink)' },
  ],
  '/table': [{ value: 'done', desc: 'End the round-table and return to single-model chat' }],
  '/statusline': [{ value: 'none', desc: 'Clear the custom footer line' }],
  '/vim': [
    { value: 'on', desc: 'Modal editing — Esc for NORMAL, i/a to insert' },
    { value: 'off', desc: 'Standard composer editing' },
  ],
  '/fast': [
    { value: 'on', desc: 'Lower latency, no extended thinking (Anthropic)' },
    { value: 'off', desc: 'Normal latency with extended thinking' },
  ],
  '/permissions': [
    { value: 'list', desc: 'Show every rule in match order' },
    { value: 'add', desc: 'Add a rule: /permissions add <allow|ask|deny> <tool> [pattern]' },
    { value: 'remove', desc: 'Remove a rule by index: /permissions remove <n>' },
    { value: 'set', desc: 'Replace a rule: /permissions set <n> <allow|ask|deny>' },
    { value: 'clear', desc: 'Remove every rule (back to the autonomy defaults)' },
  ],
  '/doctor': [{ value: 'model', desc: 'Probe the active model: tools, vision, context window' }],
  '/login': [
    { value: 'status', desc: 'Show subscription credential and sign-in status' },
    { value: 'codex', desc: 'Show ChatGPT/Codex sign-in guidance' },
    { value: 'import', desc: 'Import official CLI credentials (Ink / CLI)' },
  ],
  '/logout': [
    { value: 'codex', desc: 'Clear stored Codex subscription credentials' },
    { value: 'grok', desc: 'Clear stored Grok subscription credentials' },
    { value: 'all', desc: 'Clear all stored legacy subscription credentials' },
  ],
  '/role': (ctx) => {
    const roles = ctx.cfg.roles ?? {};
    const names = (['smol', 'slow', 'plan'] as const).filter((r) => roles[r]);
    return names.map((r) => ({ value: r, desc: `Switch to ${roles[r]}` }));
  },
  '/resume': (ctx) =>
    ctx.sessions?.length
      ? ctx.sessions.map((s) => ({ value: s.id, label: s.title, desc: s.title ? s.id : s.label }))
      : [{ value: '', desc: 'No prior sessions in this workspace yet' }],
  '/rewind': (ctx) =>
    ctx.turns?.length
      ? [
          ...ctx.turns.map((t, i) => ({
            value: String(t.turn),
            desc: t.label
              ? `Turn ${t.turn} — ${t.label}`
              : i === 0
                ? `Turn ${t.turn} — the most recent`
                : t.turn === 0
                  ? 'Turn 0 — the first turn'
                  : `Turn ${t.turn}`,
          })),
          { value: '--code-only', desc: 'Restore workspace files only; keep conversation' },
          { value: '--chat-only', desc: 'Rewind conversation only; keep workspace files' },
        ]
      : [{ value: '', desc: 'Nothing to rewind to yet — no turns this session' }],
  '/add-dir': (ctx) =>
    ctx.extraRoots?.length
      ? ctx.extraRoots.map((d) => ({ value: d, desc: 'Already granted this session' }))
      : [{ value: '', desc: 'Type a path to grant it to the file tools' }],
  '/model': (ctx) => [
    { value: 'list', desc: 'Show configured model presets' },
    ...(ctx.cfg.models ?? [])
      .filter((m) => !m.disabled)
      .map((m) => ({ value: m.label, desc: `Switch to ${m.provider}/${m.model}` })),
    { value: 'use', desc: 'Switch to a preset: /model use <label>' },
    { value: 'default', desc: 'Save next-launch default: /model default <label>' },
    { value: 'add', desc: 'Add a preset: /model add <name> <provider> <model> …' },
    { value: 'remove', desc: 'Remove a preset by name' },
    { value: 'enable', desc: 'Enable a disabled preset' },
    { value: 'disable', desc: 'Disable a preset (kept in config)' },
    { value: 'sync', desc: 'Refresh onboarded API presets from live /models endpoints' },
    { value: 'test', desc: 'Capability-check a preset (tools, vision, context)' },
    { value: 'history', desc: 'Show dated capability history for the active model' },
  ],
  '/local': (ctx) => [
    { value: 'list', desc: 'Show local model presets (.gguf / MLX / vLLM)' },
    { value: 'add', desc: 'Register one: /local add <path.gguf | mlx-folder | org/repo>' },
    { value: 'use', desc: 'Switch to a registered local model' },
    { value: 'test', desc: 'Launch it and check it answers' },
    { value: 'remove', desc: 'Unregister a local model' },
    ...listLocalModels(ctx.cfg.models ?? []).map((m) => ({
      value: `use ${m.label}`,
      desc: `Switch to ${m.label} (${m.gguf ? 'gguf' : m.mlx ? 'MLX' : 'vLLM'})`,
    })),
  ],
};

/** Resolve argument completions for a canonical `/<handler>`, supporting multi-word prefixes. */
export function resolveArgCompletions(
  handlerName: string,
  partial: string,
  ctx?: SharedArgContext,
  options?: { allowHints?: boolean; current?: string },
): ArgCompletion[] {
  const provider = SHARED_ARG_COMPLETIONS[handlerName];
  if (!provider) return [];
  const raw = typeof provider === 'function' ? (ctx ? provider(ctx) : []) : provider;
  const completions = options?.allowHints ? raw : raw.filter((c) => Boolean(c.value));
  if (!completions.length) return [];
  // Allow spaces in `partial` whenever the command has multi-word completions or is `/resume`
  // (where session titles contain spaces). Only dismiss when no candidate can match multi-word text.
  const hasMultiWord = completions.some((c) => c.value.includes(' ') || (c.label?.includes(' ') ?? false));
  if (/\s/.test(partial) && !hasMultiWord && handlerName !== '/resume') return [];
  const annotated = completions.map((a) => ({
    ...a,
    desc: options?.current && a.value === options.current ? `✓ current · ${a.desc}` : a.desc,
  }));
  if (!partial) return annotated;
  return fuzzyRank(annotated, partial, (a) => `${a.label ?? ''} ${a.value}`.trim()).map((r) => r.item);
}

/** Levenshtein distance, early-exiting when it must exceed `max` — catches transpositions (/modle). */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i, ...new Array<number>(b.length).fill(0)];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]!);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

export interface CustomCommandLike {
  name: string;
  description?: string;
  desc?: string;
  body?: string;
}

export type SlashClassification<TCustom extends CustomCommandLike = CustomCommandLike> =
  | { kind: 'command'; command: TerminalCommand; handler: string; typed: string; arg: string }
  | { kind: 'unavailable'; command: TerminalCommand; reason: string; typed: string }
  | { kind: 'custom'; custom: TCustom; typed: string; arg: string }
  | { kind: 'message' }
  | { kind: 'typo'; typed: string; suggestion?: string };

/** Best "did you mean" candidate across active renderer commands and custom commands. */
export function suggestSlashCommand(
  first: string,
  renderer: TerminalRenderer,
  extraNames: readonly string[] = [],
): string | undefined {
  const q = first.startsWith('/') ? first.slice(1) : first;
  if (!q) return undefined;
  const candidates = [
    ...terminalCommandsFor(renderer).map((c) => c.name),
    ...extraNames.map((n) => (n.startsWith('/') ? n : `/${n}`)),
  ];
  const fuzzy = fuzzyRank(candidates, q, (name) => name.slice(1))[0];
  if (fuzzy) return fuzzy.item;
  const lower = q.toLowerCase();
  let best: { name: string; d: number } | undefined;
  for (const name of candidates) {
    const d = editDistance(lower, name.slice(1).toLowerCase(), 2);
    if (d <= 2 && (!best || d < best.d)) best = { name, d };
  }
  return best?.name;
}

/**
 * Classify a `/`-leading submission uniformly across Shadow (pi), Ink, and REPL:
 *  - Known builtin for this renderer → `command` (case-insensitive)
 *  - Known builtin for the OTHER renderer → `unavailable` with the catalog's explicit reason
 *  - Custom command → `custom` (case-insensitive)
 *  - Filesystem path (`/Users/...`, `/tmp`, `/etc/hosts`) → `message` (pass to model)
 *  - Everything else → `typo` with a fuzzy/edit-distance suggestion
 */
export function classifySlashCommand<TCustom extends CustomCommandLike>(
  raw: string,
  renderer: TerminalRenderer,
  customCommands: readonly TCustom[] = [],
): SlashClassification<TCustom> {
  const trimmed = raw.trim();
  const sp = trimmed.search(/\s/);
  const typed = sp >= 0 ? trimmed.slice(0, sp) : trimmed;
  const arg = sp >= 0 ? trimmed.slice(sp + 1).trim() : '';
  const builtin = findTerminalCommand(typed);
  if (builtin) {
    const handler = commandHandler(builtin, renderer);
    if (handler) return { kind: 'command', command: builtin, handler, typed, arg };
    const reason =
      builtin.renderers[renderer].unavailable ?? 'This command is unavailable in this renderer.';
    return { kind: 'unavailable', command: builtin, reason, typed };
  }
  const lowerTyped = typed.toLowerCase();
  const custom = customCommands.find((c) => {
    const cname = c.name.startsWith('/') ? c.name.toLowerCase() : `/${c.name.toLowerCase()}`;
    return cname === lowerTyped;
  });
  if (custom) return { kind: 'custom', custom, typed, arg };
  if (isPathLikeSlashToken(typed) || pathExistsSafe(typed)) return { kind: 'message' };
  return {
    kind: 'typo',
    typed,
    suggestion: suggestSlashCommand(
      typed,
      renderer,
      customCommands.map((c) => c.name),
    ),
  };
}

export interface HelpLine {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

export type HelpTopic = 'overview' | 'keys' | 'all';

/**
 * Progressive help builder shared by the default Shadow shell (pi).
 * Mirrors Ink's `/help [overview|keys|all]` contract with dynamic column padding so long
 * command names like `/terminal-setup` and `/accessibility` never collide with descriptions.
 */
export function buildShadowHelpLines(
  topic: HelpTopic,
  commands: readonly { name: string; desc: string }[],
  keys: readonly { key: string; action: string }[],
): HelpLine[] {
  const nameWidth = Math.max(16, ...commands.map((c) => c.name.length)) + 2;
  const keyWidth = Math.max(20, ...keys.map((k) => k.key.length)) + 2;

  if (topic === 'all') {
    return [
      { text: 'All commands', color: C.cyan, bold: true },
      { text: 'Type / and a few letters to search, or /menu to browse by category.', dimColor: true },
      ...commands.map((c) => ({
        text: `  ${c.name.padEnd(nameWidth)}${c.desc}`,
        dimColor: true,
      })),
      { text: 'Shortcuts: /help keys  ·  quick start: /help overview', dimColor: true },
    ];
  }

  if (topic === 'keys') {
    return [
      { text: 'Keyboard shortcuts', color: C.cyan, bold: true },
      ...keys.map(({ key, action }) => ({
        text: `  ${key.padEnd(keyWidth)}${action}`,
        dimColor: true,
      })),
      { text: 'Approvals: y once · n deny · s session · f shell prefix · a raise autonomy', dimColor: true },
      { text: 'More: /help overview · /help all · /keybindings', dimColor: true },
    ];
  }

  return [
    { text: 'Shadow help', color: C.cyan, bold: true },
    { text: 'Start here', color: C.purple, bold: true },
    { text: '  Type what you want done, then press Enter. Keep typing while Shadow works to steer or queue.', dimColor: true },
    { text: '  /menu opens the command browser  ·  /model switches models  ·  /status shows session info', dimColor: true },
    { text: 'Everyday commands', color: C.purple, bold: true },
    { text: '  Session     /clear  /resume  /sessions  /rename  /rewind  /fork  /export', dimColor: true },
    { text: '  Model       /model  /local  /role  /provider  /effort  /fast', dimColor: true },
    { text: '  Security    /ops  /findings  /checks  /connections  /doctor  /permissions', dimColor: true },
    { text: '  Work        /goal  /plan  /work  /jobs  /tasks  /team  /conductor  /consult  /tmux', dimColor: true },
    { text: '  Workspace   /repo  /diff  /files  /branch  /review  /context  /memory', dimColor: true },
    { text: '  Display     /activity  /expand  /theme  /style  /accessibility  /logo', dimColor: true },
    { text: 'Keys: Enter send · Shift+Enter newline · Shift+Tab plan · Ctrl+P model · Alt+M menu · Ctrl+R history · Esc interrupt · Ctrl+C ×2 quit', dimColor: true },
    { text: 'Approvals: y once · n deny · s session · f shell prefix · a raise autonomy', dimColor: true },
    { text: 'More: /help keys for all shortcuts · /help all for every command · type / to search', dimColor: true },
  ];
}

/** Commands known across all renderers (for external tooling / introspection). */
export { TERMINAL_COMMANDS };

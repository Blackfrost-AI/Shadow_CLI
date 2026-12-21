/**
 * Shadow terminal command inventory.
 *
 * Single source of truth for slash autocomplete, /help, /menu, and the terminal contract doc.
 */
export type TerminalRenderer = 'pi';
export type CommandHandler = string;

export type CommandCapability =
  | { handler: CommandHandler; unavailable?: never }
  | { handler?: never; unavailable: string };

export interface TerminalCommand {
  name: string;
  desc: string;
  /** Canonical command name for aliases. */
  dispatch?: string;
  /** True when read-only / safe to execute immediately while a turn is running. */
  liveSafe?: boolean;
  renderers: Record<TerminalRenderer, CommandCapability>;
}

const pi = (handler: string): TerminalCommand['renderers'] => ({
  pi: { handler },
});

export const TERMINAL_COMMANDS: readonly TerminalCommand[] = [
  { name: '/help', desc: 'Show keybindings and commands', liveSafe: true, renderers: pi('help') },
  { name: '/keybindings', desc: 'Show terminal keybindings', liveSafe: true, renderers: pi('keybindings') },
  { name: '/clear', desc: 'Clear the screen and reset the conversation', renderers: pi('clear') },
  { name: '/new', desc: 'Start a fresh conversation (alias for /clear)', dispatch: '/clear', renderers: pi('clear') },
  { name: '/goal', desc: 'Start a mission: plan, tasks, then verify', liveSafe: true, renderers: pi('goal') },
  { name: '/ops', desc: 'Security ops run: status, graph, pause/resume, stop, recover, prove, complete', renderers: pi('ops') },
  { name: '/model', desc: 'Manage or test models and dated capability history', renderers: pi('model') },
  { name: '/role', desc: 'Switch to a named model role: /role smol|slow|plan (config.roles)', renderers: pi('role') },
  { name: '/table', desc: 'Open Shadow collaboration presets', renderers: pi('table') },
  { name: '/provider', desc: 'Show active provider, endpoint, auth status, and model presets', liveSafe: true, renderers: pi('provider') },
  { name: '/local', desc: 'Add, test, switch, list, or remove a local model', renderers: pi('local') },
  { name: '/onboard', desc: 'Show provider setup guidance', liveSafe: true, renderers: pi('onboard') },
  { name: '/style', desc: 'Cycle output style', renderers: pi('style') },
  { name: '/output-style', desc: 'Cycle output style (alias for /style)', dispatch: '/style', renderers: pi('style') },
  { name: '/autonomy', desc: 'Cycle autonomy: manual, auto-read, auto-edit, full', renderers: pi('autonomy') },
  { name: '/plan', desc: 'Toggle plan mode: /plan [on|off|status]', liveSafe: true, renderers: pi('plan') },
  { name: '/compact', desc: 'Summarize earlier turns to free context', renderers: pi('compact') },
  { name: '/summary', desc: 'Summarize earlier turns (alias for /compact)', dispatch: '/compact', renderers: pi('compact') },
  { name: '/fast', desc: 'Toggle Anthropic fast mode', renderers: pi('fast') },
  { name: '/effort', desc: 'Choose reasoning effort: low, medium, high, xhigh, max', renderers: pi('effort') },
  { name: '/cost', desc: 'Show session token usage and cost', liveSafe: true, renderers: pi('cost') },
  { name: '/efficiency', desc: 'Show local session efficiency evidence (/efficiency [json])', liveSafe: true, renderers: pi('efficiency') },
  { name: '/usage', desc: 'Show session usage (alias for /cost)', dispatch: '/cost', liveSafe: true, renderers: pi('cost') },
  { name: '/stats', desc: 'Show session usage (alias for /cost)', dispatch: '/cost', liveSafe: true, renderers: pi('cost') },
  { name: '/context', desc: 'Inspect context and managed file pins/exclusions', liveSafe: true, renderers: pi('context') },
  { name: '/checks', desc: 'Select, inspect, and run reusable local project checks', renderers: pi('checks') },
  { name: '/findings', desc: 'Import, track, retest, and export local security findings', renderers: pi('findings') },
  { name: '/connections', desc: 'Show the session egress receipt', liveSafe: true, renderers: pi('connections') },
  { name: '/export', desc: 'Export the session to markdown or HTML', renderers: pi('export') },
  { name: '/copy', desc: 'Copy the last answer or code block', liveSafe: true, renderers: pi('copy') },
  { name: '/session', desc: 'Show the current session name, id, log path, and message count', liveSafe: true, renderers: pi('session') },
  { name: '/sessions', desc: 'Search and organize project sessions', liveSafe: true, renderers: pi('sessions') },
  { name: '/tmux', desc: 'Discover live tmux sessions and connect to their terminal', renderers: pi('tmux') },
  { name: '/resume', desc: 'Find and resume a named session', renderers: pi('resume') },
  { name: '/rename', desc: 'Set a name for the current session', renderers: pi('rename') },
  { name: '/rewind', desc: 'Rewind to a turn and optionally restore files or chat', renderers: pi('rewind') },
  { name: '/fork', desc: 'Fork this transcript to a new session and switch to it', renderers: pi('fork') },
  { name: '/init', desc: 'Scaffold SHADOW.md in the workspace', renderers: pi('init') },
  { name: '/agents', desc: 'List or stop running background agents', liveSafe: true, renderers: pi('agents') },
  { name: '/work', desc: 'List, inspect, and control agents, shells, and plan items', liveSafe: true, renderers: pi('work') },
  { name: '/jobs', desc: 'Inspect persistent jobs, blockers, evidence, and explicit retries', renderers: pi('jobs') },
  { name: '/room', desc: 'Read and write local project messages, replies, and unread history', renderers: pi('room') },
  { name: '/consult', desc: 'Consult a model profile and continue a read-only review', renderers: pi('consult') },
  { name: '/team', desc: 'Run a bounded collaboration preset with persistent jobs and evidence', renderers: pi('team') },
  { name: '/conductor', desc: 'Versioned conductor: legacy model-pool rounds or explicit host-handled blackbox-v1', renderers: pi('conductor') },
  { name: '/skills', desc: 'List discovered repository skills', renderers: pi('skills') },
  { name: '/learn', desc: 'Draft an evidence-backed reusable skill from this session', renderers: pi('learn') },
  { name: '/workflows', desc: 'Preview and run local workflows', renderers: pi('workflows') },
  { name: '/plugins', desc: 'List, enable, or disable installed plugins', renderers: pi('plugins') },
  { name: '/extensions', desc: 'Inspect harnesses, skills, plugins, MCP, hooks, and network receipts', liveSafe: true, renderers: pi('extensions') },
  { name: '/harness', desc: 'List or select trusted local harness add-ons for new sessions', renderers: pi('harness') },
  { name: '/mcp', desc: 'List, inspect, enable, or disable MCP servers', renderers: pi('mcp') },
  { name: '/memory', desc: 'Inspect or edit project memory facts', renderers: pi('memory') },
  { name: '/tasks', desc: 'Show or clear the planning checklist (execution is under /work)', liveSafe: true, renderers: pi('tasks') },
  { name: '/permissions', desc: 'List or edit permission rules', renderers: pi('permissions') },
  { name: '/doctor', desc: 'Diagnose environment, credentials, and guardrails', renderers: pi('doctor') },
  { name: '/status', desc: 'Show session status', liveSafe: true, renderers: pi('status') },
  { name: '/diff', desc: 'Show the working-tree git diff summary', liveSafe: true, renderers: pi('diff') },
  { name: '/files', desc: 'Show changed files from git status', liveSafe: true, renderers: pi('files') },
  { name: '/branch', desc: 'Show current git branch and status', liveSafe: true, renderers: pi('branch') },
  { name: '/config', desc: 'Show or set safe config values; secrets stay hidden', renderers: pi('config') },
  { name: '/hooks', desc: 'Show configured lifecycle hooks', liveSafe: true, renderers: pi('hooks') },
  { name: '/login', desc: 'Show subscription credential status and setup guidance', liveSafe: true, renderers: pi('login') },
  { name: '/logout', desc: 'Clear supported subscription credentials', renderers: pi('logout') },
  { name: '/version', desc: 'Show Shadow version', liveSafe: true, renderers: pi('version') },
  { name: '/color', desc: 'Switch color theme (alias for /theme)', dispatch: '/theme', renderers: pi('theme') },
  { name: '/theme', desc: 'Switch color theme', renderers: pi('theme') },
  { name: '/activity', desc: 'Inspect activity and complete tool output', liveSafe: true, renderers: pi('activity') },
  { name: '/act', desc: 'Inspect activity (alias for /activity)', dispatch: '/activity', liveSafe: true, renderers: pi('activity') },
  { name: '/expand', desc: 'Expand or fold output', liveSafe: true, renderers: pi('expand') },
  { name: '/accessibility', desc: 'Set accessibility options', renderers: pi('accessibility') },
  { name: '/logo', desc: 'Show or hide the welcome wordmark', renderers: pi('logo') },
  { name: '/statusline', desc: 'Set a shell command for a custom footer line (/statusline none clears)', renderers: pi('statusline') },
  { name: '/vim', desc: 'Toggle modal (NORMAL/INSERT) composer editing', renderers: pi('vim') },
  { name: '/terminal-setup', desc: 'Configure Shift+Enter newline behavior', liveSafe: true, renderers: pi('terminal-setup') },
  { name: '/editor', desc: 'Open the current draft in $EDITOR', renderers: pi('editor') },
  { name: '/add-dir', desc: 'Grant an extra directory to file tools for this session', renderers: pi('add-dir') },
  { name: '/image', desc: 'Attach, paste, or open an image (/image <path|paste|open|clear>)', renderers: pi('image') },
  { name: '/review', desc: 'Review the current uncommitted changes', renderers: pi('review') },
  { name: '/menu', desc: 'Browse the grouped command menu with drill-in submenus', liveSafe: true, renderers: pi('menu') },
  { name: '/repo', desc: 'Browse repository files and open one in $EDITOR', renderers: pi('repo') },
  { name: '/quit', desc: 'Exit Shadow', renderers: pi('quit') },
  { name: '/exit', desc: 'Exit Shadow (alias for /quit)', dispatch: '/quit', renderers: pi('quit') },
] as const;

export function terminalCommandsFor(renderer: TerminalRenderer): TerminalCommand[] {
  return TERMINAL_COMMANDS.filter((command) => command.renderers[renderer].handler !== undefined);
}

/** Case-insensitive lookup across the entire command catalog (including aliases). */
export function findTerminalCommand(name: string): TerminalCommand | undefined {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return undefined;
  return TERMINAL_COMMANDS.find((command) => command.name === normalized);
}

export function commandHandler(command: TerminalCommand, renderer: TerminalRenderer): CommandHandler | undefined {
  return command.renderers[renderer].handler;
}

/** True when a slash line is safe to run immediately while a turn is active in `renderer`. */
export function isLiveSafeSlash(raw: string, renderer: TerminalRenderer): boolean {
  const first = raw.trim().split(/\s+/)[0] ?? '';
  const cmd = findTerminalCommand(first);
  if (!cmd || !cmd.renderers[renderer].handler) return false;
  return Boolean(cmd.liveSafe);
}

export function liveSafeCommandNames(renderer: TerminalRenderer): string[] {
  const out = new Set<string>();
  for (const cmd of TERMINAL_COMMANDS) {
    if (cmd.liveSafe && cmd.renderers[renderer].handler) {
      out.add(`/${cmd.renderers[renderer].handler}`);
    }
  }
  return [...out];
}

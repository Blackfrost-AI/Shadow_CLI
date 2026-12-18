/**
 * Shared slash-command dispatcher for plain `--repl` and `--screen-reader` loops.
 *
 * Uses the same `classifySlashCommand` engine as the interactive TUIs so filesystem paths
 * (`/Users/...`, `/tmp/...`) pass through to the model while known slash commands execute
 * locally and typos report a suggestion instead of spending model tokens.
 */
import { execFileSync } from 'node:child_process';
import type { Context } from '../agent/context.js';
import { effortDescription, effortSymbol, normalizeEffort } from '../agent/effort.js';
import type { PlanModeState } from '../agent/planMode.js';
import type { TodoList } from '../agent/todo.js';
import type { ShadowConfig } from '../config.js';
import type { Effort, Provider } from '../provider/provider.js';
import { egressSummary } from '../safety/egress.js';
import { cycleAutonomy, type AutonomyLevel } from '../safety/permissions.js';
import { sandboxConfinement } from '../safety/sandbox.js';
import { ProjectMemory } from '../state/memory.js';
import { SessionLog } from '../state/session.js';
import { readSessionEfficiencyReport } from '../state/efficiencyReport.js';
import { formatEfficiencyReport } from '../agent/efficiency.js';
import { saveGlobalConfig } from '../state/globalStore.js';
import { classifySlashCommand } from '../tui/slashCatalog.js';

export interface ReplSlashHost {
  workspaceRoot: string;
  version: string;
  cfg: ShadowConfig;
  provider: Provider;
  context: Context;
  sessionLog: SessionLog;
  planMode?: PlanModeState;
  todoList?: TodoList;
  getAutonomy: () => AutonomyLevel;
  setAutonomy: (level: AutonomyLevel) => void;
  getEffort: () => Effort;
  setEffort: (effort: Effort) => void;
  opsCommand?: (arg: string, push: (text: string, opts?: { error?: boolean }) => void) => void;
  write: (text: string) => void;
  clearSession?: () => void;
}

export type ReplSlashOutcome = 'handled' | 'exit' | 'passthrough';

const AUTONOMY_LEVELS: readonly AutonomyLevel[] = ['manual', 'auto-read', 'auto-edit', 'full'];

const REPL_HELP = [
  'REPL commands:',
  '  /help                   Show this command list',
  '  /status                 Show model, autonomy, context, and sandbox status',
  '  /cost | /usage | /stats Show conversation token estimate',
  '  /efficiency [json]     Show local session efficiency evidence',
  '  /clear | /new           Reset the conversation context',
  '  /autonomy [level]       Show, cycle, or set autonomy (manual|auto-read|auto-edit|full)',
  '  /plan [on|off|status]   Toggle or inspect plan mode',
  '  /effort [level]         Show or set reasoning effort (low|medium|high|xhigh|max)',
  '  /session                Show current session id and log path',
  '  /tasks [clear]          Show or clear the task checklist',
  '  /diff | /files | /branch  Inspect workspace git status',
  '  /memory [list|show|set|delete]  Inspect or edit project memory facts',
  '  /connections            Show outbound network receipts this session',
  '  /ops [subcommand]       Inspect or control the active security ops run',
  '  /version                Show Shadow version',
  '  /quit | /exit           Exit Shadow (or type exit / quit)',
].join('\n');

export function runReplSlash(raw: string, host: ReplSlashHost): ReplSlashOutcome {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return 'passthrough';
  const cls = classifySlashCommand(trimmed, 'pi', []);
  if (cls.kind === 'message') return 'passthrough';
  if (cls.kind === 'typo') {
    const hint = cls.suggestion ? ` Did you mean ${cls.suggestion}?` : '';
    host.write(`Unknown command: ${cls.typed}.${hint} Use /help for available REPL commands.\n`);
    return 'handled';
  }
  if (cls.kind === 'unavailable') {
    host.write(`${cls.command.name} is not available in plain REPL mode. Start interactive \`shadow\` to use it.\n`);
    return 'handled';
  }
  if (cls.kind === 'custom') return 'passthrough';

  const handler = `/${cls.handler}`;
  const arg = cls.arg;

  switch (handler) {
    case '/quit':
      return 'exit';
    case '/help':
      host.write(`${REPL_HELP}\n`);
      return 'handled';
    case '/version':
      host.write(`shadow ${host.version}\n`);
      return 'handled';
    case '/clear':
      host.context.reset();
      host.todoList?.write([]);
      if (host.planMode?.active || host.cfg.planMode) {
        host.planMode?.exit();
        void saveGlobalConfig({ planMode: false });
      }
      host.clearSession?.();
      host.write('Conversation reset.\n');
      return 'handled';
    case '/status': {
      const tokens = host.context.estimateTokens(host.provider);
      const pct = Math.round((tokens / Math.max(1, host.cfg.contextBudget)) * 100);
      host.write(
        [
          `model      ${host.cfg.provider}/${host.cfg.model}`,
          `autonomy   ${host.getAutonomy()}`,
          `effort     ${host.getEffort()}${host.cfg.fastMode ? ' · fast mode on' : ''}`,
          `plan mode  ${host.planMode?.active ? 'on' : 'off'}`,
          `context    ${pct}% (~${tokens.toLocaleString()} / ${host.cfg.contextBudget.toLocaleString()} tokens, ${host.context.messages().length} messages)`,
          `workspace  ${host.workspaceRoot}`,
          `sandbox    ${sandboxConfinement(host.cfg.sandbox)}`,
        ].join('\n') + '\n',
      );
      return 'handled';
    }
    case '/cost': {
      const tokens = host.context.estimateTokens(host.provider);
      host.write(
        `Context estimate: ~${tokens.toLocaleString()} tokens across ${host.context.messages().length} message(s) (budget ${host.cfg.contextBudget.toLocaleString()}).\n`,
      );
      return 'handled';
    }
    case '/efficiency': {
      const report = readSessionEfficiencyReport(host.workspaceRoot, host.sessionLog.path);
      host.write(`${arg.toLowerCase() === 'json' ? JSON.stringify(report) : formatEfficiencyReport(report)}\n`);
      return 'handled';
    }
    case '/session': {
      const id = host.sessionLog.path ? SessionLog.sessionIdFromPath(host.sessionLog.path) : 'unknown';
      host.write(
        `session: ${host.sessionLog.title || 'New session'} (${id})\n` +
          `log: ${host.sessionLog.path ?? '(ephemeral)'}\n` +
          `messages: ${host.context.messages().length}\n`,
      );
      return 'handled';
    }
    case '/autonomy': {
      const req = arg.toLowerCase();
      if (req && !AUTONOMY_LEVELS.includes(req as AutonomyLevel)) {
        host.write(`Unknown autonomy "${arg}". Use: ${AUTONOMY_LEVELS.join(', ')}.\n`);
        return 'handled';
      }
      const next = req ? (req as AutonomyLevel) : cycleAutonomy(host.getAutonomy());
      host.setAutonomy(next);
      host.write(`Autonomy → ${next}\n`);
      return 'handled';
    }
    case '/plan': {
      const pm = host.planMode;
      if (!pm) {
        host.write('Plan mode is unavailable in this session.\n');
        return 'handled';
      }
      const req = arg.toLowerCase();
      if (req && req !== 'on' && req !== 'off' && req !== 'status') {
        host.write('Usage: /plan [on|off|status]\n');
        return 'handled';
      }
      if (req === 'status') {
        host.write(pm.active ? 'Plan mode ON (reads free, writes held).\n' : 'Plan mode off (writes allowed).\n');
        return 'handled';
      }
      const want = req === 'on' ? true : req === 'off' ? false : !pm.active;
      if (want && !pm.available) {
        host.write(`Plan mode unavailable: ${pm.unavailableReason}.\n`);
        return 'handled';
      }
      if (want) {
        pm.enter();
        host.write('Plan mode ON — reads free, writes held (/plan off to resume).\n');
      } else {
        pm.exit();
        void saveGlobalConfig({ planMode: false });
        host.setAutonomy('manual');
        host.write('Plan mode off — writes allowed, autonomy → manual.\n');
      }
      return 'handled';
    }
    case '/effort': {
      if (!arg) {
        const cur = host.getEffort();
        host.write(`Effort: ${cur} ${effortSymbol(cur)} — ${effortDescription(cur)}\n`);
        return 'handled';
      }
      const parsed = normalizeEffort(arg);
      if (!parsed) {
        host.write(`Unknown effort "${arg}". Use: low, medium, high, xhigh, max.\n`);
        return 'handled';
      }
      host.setEffort(parsed);
      host.cfg.effort = parsed;
      try {
        saveGlobalConfig({ effort: parsed });
      } catch {
        /* ignore save errors in read-only homes */
      }
      host.write(`Effort → ${parsed} ${effortSymbol(parsed)} — ${effortDescription(parsed)}\n`);
      return 'handled';
    }
    case '/tasks': {
      if (arg.toLowerCase() === 'clear') {
        host.todoList?.write([]);
        host.write('Task list cleared.\n');
        return 'handled';
      }
      const items = host.todoList?.snapshot() ?? [];
      if (!items.length) {
        host.write('No live tasks.\n');
        return 'handled';
      }
      host.write(
        items
          .map((t, i) => `${i + 1}. [${t.status}] ${t.subject}${t.description ? ` — ${t.description}` : ''}`)
          .join('\n') + '\n',
      );
      return 'handled';
    }
    case '/diff':
    case '/files':
    case '/branch': {
      try {
        const git = (...args: string[]) =>
          execFileSync('git', ['-C', host.workspaceRoot, '--no-pager', ...args], {
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trimEnd();
        if (handler === '/diff') host.write((git('diff', '--stat') || 'No uncommitted changes.') + '\n');
        else if (handler === '/files') host.write((git('status', '--short') || 'No changed files.') + '\n');
        else {
          const branch = git('branch', '--show-current') || 'detached HEAD';
          const status = git('status', '--short', '--branch');
          host.write(`branch: ${branch}\n${status ? status + '\n' : ''}`);
        }
      } catch (e) {
        host.write(`${handler} failed: ${(e as Error).message.split('\n')[0]}\n`);
      }
      return 'handled';
    }
    case '/memory': {
      const mem = ProjectMemory.load(host.workspaceRoot);
      const [action, key, ...value] = arg.trim().split(/\s+/);
      try {
        if (action === 'set' && key && value.length) {
          mem.set(key, value.join(' '), { author: 'user', source: 'repl /memory' });
        } else if (action === 'delete' && key) {
          mem.delete(key);
        } else if (action && action !== 'list' && action !== 'show') {
          host.write('Usage: /memory [list|show <key>|set <key> <value>|delete <key>]\n');
          return 'handled';
        }
      } catch (e) {
        host.write(`${(e as Error).message}\n`);
        return 'handled';
      }
      const entries = mem.entries().filter((e) => action !== 'show' || !key || e.key === key);
      host.write(
        entries.length
          ? entries.map((e) => `${e.key}: ${e.value}`).join('\n') + '\n'
          : 'No memory facts stored yet.\n',
      );
      return 'handled';
    }
    case '/connections': {
      const rows = egressSummary();
      if (!rows.length) {
        host.write('No egress recorded yet this session.\n');
        return 'handled';
      }
      host.write(
        rows
          .map((r) => `${r.host} — ${r.allowed} allowed · ${r.denied} denied · ${[...r.purposes].sort().join(', ')}`)
          .join('\n') + '\n',
      );
      return 'handled';
    }
    case '/ops': {
      if (!host.opsCommand) {
        host.write('Ops controls unavailable in this session.\n');
        return 'handled';
      }
      host.opsCommand(arg, (text) => host.write(`${text}\n`));
      return 'handled';
    }
    default:
      host.write(`${cls.command.name} requires the interactive TUI (run \`shadow\` without --repl). Use /help for REPL commands.\n`);
      return 'handled';
  }
}

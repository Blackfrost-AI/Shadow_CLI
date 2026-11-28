/**
 * Hierarchical command menu for the Shadow `/menu` overlay.
 *
 * `/` autocomplete stays the fast type-and-filter path; this module adds a browsable, grouped
 * menu with drill-in submenus and live search on top of the same command catalog. The tree is
 * pure data so it can be unit-tested without a terminal; `menuOverlay.ts` renders it.
 *
 * Leaf nodes carry a `command` dispatched through the existing `runSlash` path, so every menu
 * action reuses the exact handler the typed slash command uses — no parallel implementation
 * to drift. Leaves that require a free-form argument declare `prompt` so the overlay asks for
 * input cleanly instead of printing a usage error.
 */
import { findTerminalCommand } from '../tui/commandCatalog.js';

export interface MenuLeaf {
  kind: 'command';
  /** Slash command dispatched via runSlash, e.g. '/model'. */
  command: string;
  label: string;
  detail?: string;
  /** Optional input prompt when the command requires an argument from `/menu`. */
  prompt?: { title: string; description?: string };
}

export interface MenuBranch {
  kind: 'submenu';
  id: string;
  label: string;
  detail?: string;
  children: MenuNode[];
}

export type MenuNode = MenuLeaf | MenuBranch;

/** Build a command leaf, pulling the description from the catalog when present. */
function cmd(
  name: string,
  labelOverride?: string,
  prompt?: { title: string; description?: string },
): MenuLeaf {
  const s = findTerminalCommand(name);
  return {
    kind: 'command',
    command: name,
    label: labelOverride ?? name,
    detail: s?.desc,
    ...(prompt ? { prompt } : {}),
  };
}

function branch(id: string, label: string, detail: string, children: MenuNode[]): MenuBranch {
  return { kind: 'submenu', id, label, detail, children };
}

/**
 * The root menu. Categories mirror how operators think about Shadow: Repository, Security,
 * Session, Models, Work & agents, Planning & workflows, Config & safety, and Help & info.
 */
export function buildMenuTree(): MenuNode[] {
  return [
    branch('repository', 'Repository', 'Browse files, diff, branch, and review changes', [
      cmd('/repo', 'Browse files…'),
      cmd('/diff', 'Diff changes'),
      cmd('/review', 'Review changes'),
      cmd('/files', 'Changed files'),
      cmd('/branch', 'Branch & status'),
    ]),
    branch('security', 'Security ops', 'Ops graph, findings, project checks, and egress', [
      cmd('/ops', 'Ops status'),
      cmd('/findings', 'Security findings…'),
      cmd('/checks', 'Project checks…'),
      cmd('/connections', 'Network receipts'),
      cmd('/doctor', 'Diagnostics'),
    ]),
    branch('session', 'Session', 'Resume, rename, fork, export, rewind, and compact', [
      cmd('/resume'),
      cmd('/sessions'),
      cmd('/rename', 'Rename session…', { title: 'Session name', description: 'Short title shown in /resume and the terminal title' }),
      cmd('/fork'),
      cmd('/export'),
      cmd('/rewind'),
      cmd('/compact'),
      cmd('/session'),
      cmd('/clear'),
    ]),
    branch('models', 'Models & effort', 'Switch model, local models, role, and reasoning effort', [
      cmd('/model'),
      cmd('/local'),
      cmd('/role', 'Model role…'),
      cmd('/effort'),
      cmd('/fast'),
      cmd('/provider'),
    ]),
    branch('work', 'Work & agents', 'Background jobs, tasks, tmux, and collaboration', [
      cmd('/work'),
      cmd('/jobs'),
      cmd('/tasks'),
      cmd('/agents'),
      cmd('/team'),
      cmd('/consult'),
      cmd('/room'),
      cmd('/tmux'),
    ]),
    branch('planning', 'Planning & skills', 'Goal mode, plan mode, workflows, and skills', [
      cmd('/goal', 'Start mission…', { title: 'Mission goal', description: 'Starts plan mode and pins this goal until done or /goal clear' }),
      cmd('/plan'),
      cmd('/workflows'),
      cmd('/skills'),
      cmd('/learn'),
    ]),
    branch('config', 'Config & safety', 'Settings, memory, context, permissions, extensions, and display', [
      cmd('/config'),
      cmd('/memory'),
      cmd('/context'),
      cmd('/autonomy'),
      cmd('/permissions'),
      cmd('/theme'),
      cmd('/style'),
      cmd('/accessibility'),
      cmd('/extensions'),
      cmd('/harness'),
      cmd('/plugins'),
      cmd('/mcp'),
      cmd('/hooks'),
    ]),
    branch('help', 'Help & info', 'Status, cost, keybindings, diagnostics, and help', [
      cmd('/status'),
      cmd('/cost'),
      cmd('/doctor'),
      cmd('/keybindings'),
      cmd('/help'),
    ]),
  ];
}

/** Resolve a node by id path (e.g. ['repository']) from the root. Returns undefined if missing. */
export function resolveMenuPath(root: MenuNode[], path: string[]): MenuNode[] | undefined {
  let level = root;
  for (const id of path) {
    const next = level.find((n) => n.kind === 'submenu' && n.id === id);
    if (!next || next.kind !== 'submenu') return undefined;
    level = next.children;
  }
  return level;
}

/** Breadcrumb labels for a path (root → … → current), for the overlay header. */
export function menuBreadcrumb(root: MenuNode[], path: string[]): string[] {
  const crumbs = ['Menu'];
  let level = root;
  for (const id of path) {
    const next = level.find((n) => n.kind === 'submenu' && n.id === id);
    if (!next || next.kind !== 'submenu') break;
    crumbs.push(next.label);
    level = next.children;
  }
  return crumbs;
}

/** Flatten all unique command leaves under `nodes` (used by `/menu` search). */
export function flattenMenuLeaves(nodes: MenuNode[]): MenuLeaf[] {
  const out: MenuLeaf[] = [];
  const seen = new Set<string>();
  const walk = (list: MenuNode[]): void => {
    for (const node of list) {
      if (node.kind === 'submenu') walk(node.children);
      else if (!seen.has(node.command)) {
        seen.add(node.command);
        out.push(node);
      }
    }
  };
  walk(nodes);
  return out;
}

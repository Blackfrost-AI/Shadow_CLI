/**
 * `/statusline` and `/vim` command handling, extracted from app.ts to keep the shell under its
 * structural line budget (test/tui-line-budget.test.ts).
 */
import { saveGlobalConfig } from '../state/globalStore.js';
import { runStatusLine } from '../tui/statusLine.js';
import { C } from '../tui/theme.js';

export interface StatusVimHost {
  cfg: { statusLine?: string; vimMode?: boolean };
  workspaceRoot: string;
  model: string;
  provider: string;
  autonomy: string;
  setStatusLineText(text: string): void;
  bumpState(): void;
  requestRender(): void;
  pushLine(line: { text: string; color?: string; dimColor?: boolean }): void;
}

/** Re-run the configured `/statusline` shell command and stash its first line for the footer. */
export function refreshStatusLine(host: StatusVimHost): void {
  const cmd = (host.cfg.statusLine ?? '').trim();
  if (!cmd) {
    host.setStatusLineText('');
    return;
  }
  runStatusLine(
    cmd,
    { model: host.model, provider: host.provider, cwd: host.workspaceRoot, autonomy: host.autonomy },
    (line) => {
      host.setStatusLineText(line);
      host.bumpState();
      try {
        host.requestRender();
      } catch {
        /* not mounted */
      }
    },
  );
}

/** `/statusline [<shell command>|none]` — show, set, or clear the custom footer line. */
export function handleStatuslineCommand(host: StatusVimHost, arg: string): void {
  const cmd = arg.trim();
  if (!cmd) {
    host.pushLine({
      text: host.cfg.statusLine
        ? `  Status line: ${host.cfg.statusLine}`
        : '  No status line set. Use /statusline <shell command>, /statusline none to clear.',
      dimColor: true,
    });
    return;
  }
  if (/^(none|off|clear|remove)$/i.test(cmd)) {
    host.cfg.statusLine = '';
    host.setStatusLineText('');
    void saveGlobalConfig({ statusLine: '' });
    host.bumpState();
    host.requestRender();
    host.pushLine({ text: '  Status line cleared.', dimColor: true });
    return;
  }
  host.cfg.statusLine = cmd;
  void saveGlobalConfig({ statusLine: cmd });
  refreshStatusLine(host);
  host.pushLine({ text: `  Status line set: ${cmd}`, color: C.cyan });
}

/** `/vim [on|off]` — toggle modal (NORMAL/INSERT) composer editing. */
export function handleVimCommand(host: StatusVimHost, arg: string): void {
  const want = arg.trim().toLowerCase();
  const next = want === 'on' ? true : want === 'off' ? false : !host.cfg.vimMode;
  host.cfg.vimMode = next;
  void saveGlobalConfig({ vimMode: next });
  host.bumpState();
  host.requestRender();
  host.pushLine({
    text: next ? '  Vim modal editing on — Esc for NORMAL, i/a to insert.' : '  Vim modal editing off.',
    color: C.green,
  });
}

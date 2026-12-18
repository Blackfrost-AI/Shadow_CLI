/**
 * Extracted slash-command helpers for the default Shadow fullscreen shell (`src/app/app.ts`).
 *
 * Keeps `app.ts` well under its 5,010-line structural ratchet while delivering full parity
 * across `/help`, `/theme`, `/status`, unified argument autocomplete, and `Ctrl+R` history search.
 */
import type { AutocompleteItem, OverlayHandle, Terminal, TuiAltScreen } from '@earendil-works/pi-tui';
import { EFFORT_LEVELS, EFFORT_SUMMARIES } from '../agent/effort.js';
import type { MissionSnapshot } from '../agent/mission.js';
import type { TuiOpts } from '../tui/types.js';
import type { Effort, Provider } from '../provider/provider.js';
import { sandboxConfinement } from '../safety/sandbox.js';
import { resolveBaseUrl, resolveEntryCredential, type ModelEntry, type ShadowConfig } from '../config.js';
import { vaultExists } from '../auth/vault.js';
import { saveGlobalConfig, vaultUnlocked } from '../state/globalStore.js';
import { listResumableSessions } from '../state/resume.js';
import type { RewindableTurn } from '../state/rewind.js';
import type { OutputStyle } from '../agent/styles.js';
import { terminalCommandsFor } from '../tui/commandCatalog.js';
import type { CustomCommand } from '../tui/customCommands.js';
import type { FlattenItem } from '../tui/flatten.js';
import { buildShadowHelpLines, resolveArgCompletions, type HelpTopic, type SharedArgContext } from '../tui/slashCatalog.js';
import { updateReset } from '../tui/terminalState.js';
import {
  C,
  THEMES,
  THEME_DESCRIPTIONS,
  THEME_NAMES,
  applyTheme,
  backgroundSequence,
  normalizeThemeName,
  themeBackground,
  type CanonicalThemeName,
} from '../tui/theme.js';
import { SAFE_CONFIG_KEYS, formatTemperature, parseSafeConfig } from '../config/safeInteractiveConfig.js';
import { PLUGIN_CONTENT_DIRS, displaySafe, listPlugins, setPluginEnabled } from '../plugins/manager.js';
import { ProjectMemory } from '../state/memory.js';
import { isSecretKey, maskSecret, redactConfig } from '../util/redact.js';
import { approvalText } from '../util/approvalText.js';
import type { SlashCommandSpec } from './autocomplete.js';
import { PI_KEYS } from './keymap.js';
import { ChoicePicker } from './picker.js';
import type { ShadowEditor } from './layout.js';
import type { TmuxConnection } from '../tmux/client.js';

type PushLine = (partial: Partial<FlattenItem> & { text: string }) => void;

export function runShadowHelp(
  pushLine: PushLine,
  arg: string,
  commands: readonly { name: string; desc: string }[],
): void {
  const topic = (arg.trim() || 'overview').toLowerCase();
  if (topic !== 'overview' && topic !== 'keys' && topic !== 'all') {
    pushLine({
      kind: 'error',
      text: `  Unknown help topic "${approvalText(arg.trim())}". Use /help overview, /help keys, or /help all.`,
      color: C.red,
    });
    return;
  }
  pushLine({
    kind: 'system',
    text: 'help',
    lines: buildShadowHelpLines(topic as HelpTopic, commands, PI_KEYS),
  });
}

export interface ThemeHost {
  opts: TuiOpts;
  themeName: CanonicalThemeName;
  setThemeName: (name: CanonicalThemeName) => void;
  terminal: Terminal;
  tui: TuiAltScreen;
  invalidateAll: () => void;
  pushLine: PushLine;
}

export function runShadowTheme(host: ThemeHost, arg: string): void {
  const trimmed = arg.trim().toLowerCase();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts[0] === 'list' || parts[0] === 'show') {
    host.pushLine({
      kind: 'system',
      text: 'themes',
      lines: [
        { text: 'Themes:', bold: true },
        ...THEME_NAMES.map((name) => ({
          text: `  ${name.padEnd(14)}${THEME_DESCRIPTIONS[name]}${name === host.themeName ? ' (current)' : ''}`,
          color: name === host.themeName ? C.cyan : undefined,
          dimColor: name !== host.themeName,
        })),
        { text: 'Aliases: dark → og, black/oled/focus → shadow, pink → coder-chick. Use /theme preview <name> to sample.', dimColor: true },
      ],
    });
    return;
  }
  if (parts[0] === 'preview') {
    const preview = normalizeThemeName(parts[1]);
    if (!preview) {
      host.pushLine({ text: `  Usage: /theme preview <${THEME_NAMES.join('|')}>`, dimColor: true });
      return;
    }
    const palette = THEMES[preview];
    host.pushLine({
      kind: 'system',
      text: 'theme preview',
      lines: [
        { text: `Theme preview: ${preview}`, color: palette.cyan, bold: true },
        { text: 'Foreground text: readable transcript body', color: palette.fg },
        { text: 'Success/action: tool completed or model switched', color: palette.green },
        { text: 'Warning: approval, budget, or attention needed', color: palette.yellow },
        { text: 'Error: failed command or blocked operation', color: palette.red },
        { text: 'Accent: goals, modes, and selected controls', color: palette.purple },
        { text: `Use /theme ${preview} to apply.`, dimColor: true },
      ],
    });
    return;
  }
  const name = trimmed
    ? normalizeThemeName(parts[0])
    : THEME_NAMES[(THEME_NAMES.indexOf(host.themeName) + 1) % THEME_NAMES.length];
  if (!name) {
    host.pushLine({ kind: 'error', text: `  unknown theme: ${approvalText(arg)} — ${THEME_NAMES.join(', ')}`, color: C.red });
    return;
  }
  try {
    saveGlobalConfig({ lastTheme: name });
  } catch (error) {
    host.pushLine({ kind: 'error', text: `  Theme save failed: ${approvalText((error as Error).message)}`, color: C.red });
    return;
  }
  applyTheme(name);
  host.setThemeName(name);
  host.opts.cfg.lastTheme = name;
  const isTTY = !!process.stdout.isTTY;
  const bg = themeBackground(name);
  host.terminal.write(backgroundSequence(bg, isTTY));
  if (isTTY) updateReset('theme-bg', bg ? backgroundSequence(null, true) : null);
  host.invalidateAll();
  host.tui.flash(`Theme: ${name}`);
}

export interface StatusHost {
  provider: Provider;
  opts: TuiOpts;
  current: { provider: string; model: string };
  activeTarget: { baseUrl?: string; selfHosted: boolean };
  autonomy: string;
  style: OutputStyle;
  effort: Effort;
  contextPct: number;
  sessionInputTokens: number;
  sessionOutputTokens: number;
  costUSD: number;
  mission: MissionSnapshot | null;
  goal: string | null;
  planMode: boolean;
  pushLine: PushLine;
}

export function displayedPreset(
  cfg: ShadowConfig, provider: Provider, current: StatusHost['current'],
): ModelEntry | undefined {
  const selected = provider.selection;
  const matches = (entry: ModelEntry): boolean =>
    entry.provider === current.provider && entry.model === cfg.model;
  // A one-off endpoint override can explicitly detach a preset. Never mark
  // another row active just because it happens to have the same wire ID.
  if (selected) return cfg.models?.find((entry) => matches(entry) && entry.label === selected.label);
  return cfg.models?.find((entry) => matches(entry) && entry.label === cfg.lastModel)
    ?? cfg.models?.find((entry) => matches(entry) &&
      resolveBaseUrl(entry.provider, entry.baseUrl) === (provider.baseUrl ?? cfg.baseUrl));
}

export function runShadowProvider(
  cfg: ShadowConfig, provider: Provider, current: StatusHost['current'],
  activeTarget: StatusHost['activeTarget'], pushLine: PushLine,
): void {
  const baseUrl = activeTarget.baseUrl;
  const entry = displayedPreset(cfg, provider, current);
  const credential = resolveEntryCredential(entry ?? { provider: current.provider }, {
    vaultIsLocked: vaultExists() && !vaultUnlocked(),
  });
  const hasApiKey = credential.ok && Boolean(credential.apiKey);
  const hasAuthToken = credential.ok && Boolean(credential.authToken);
  const envName = current.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
  const source = !credential.ok
    ? `model credential ${credential.reason}`
    : credential.source === 'credRef'
      ? `model vault slot: ${entry?.credRef}`
      : credential.source === 'inline'
        ? 'model-specific key'
        : process.env[envName]
          ? envName
          : `shared provider slot: ${current.provider}`;
  const authLines = current.provider === 'mock'
    ? [
      { text: 'auth: not required (mock provider)', dimColor: true },
      { text: 'configured credential source: built-in mock provider', dimColor: true },
    ]
    : [
      { text: `auth: api key ${hasApiKey ? 'present' : 'missing'} · bearer ${hasAuthToken ? 'present' : 'missing'}`, dimColor: true },
      { text: approvalText(`configured credential source: ${source}`), dimColor: true },
    ];
  const total = cfg.models?.length ?? 0;
  const disabled = cfg.models?.filter((candidate) => candidate.disabled).length ?? 0;
  pushLine({
    kind: 'system',
    text: 'provider',
    lines: [
      { text: approvalText(`${current.provider}/${current.model}`), color: C.cyan },
      { text: approvalText(`endpoint: ${baseUrl || '(provider default)'}`), dimColor: true },
      ...(activeTarget.selfHosted
        ? [{ text: `temperature: ${formatTemperature(provider.selection?.temperature ?? entry?.temperature ?? cfg.temperature)} · self-hosted sampling`, dimColor: true }]
        : []),
      ...authLines,
      { text: `presets: ${total} configured${disabled ? ` · ${disabled} disabled` : ''}`, dimColor: true },
      { text: 'Commands: /model list · /model add · /model use <label> · /model default <label>', dimColor: true },
    ],
  });
}

export function runShadowStatus(host: StatusHost): void {
  const profileEntries = Object.entries(host.opts.cfg.profile ?? {});
  const confinement = sandboxConfinement(host.opts.cfg.sandbox);
  const sandboxLine =
    confinement === 'unconfined'
      ? {
          text: `sandbox    UNAVAILABLE on this host — run_shell ${
            host.opts.cfg.sandboxFailurePolicy === 'warn'
              ? 'runs UNCONFINED (policy: warn)'
              : `gates at approval (policy: ${host.opts.cfg.sandboxFailurePolicy})`
          }`,
          color: C.yellow,
        }
      : { text: `sandbox    ${confinement}`, dimColor: true };
  host.pushLine({
    kind: 'system',
    text: '',
    lines: [
      { text: approvalText(`model      ${host.current.provider}/${host.current.model}`) },
      ...(host.opts.cfg.model !== host.current.model
        ? [{ text: approvalText(`preset     ${host.opts.cfg.model} · endpoint serves ${host.current.model}`), dimColor: true }]
        : []),
      { text: approvalText(`endpoint   ${host.activeTarget.baseUrl ?? '(provider default)'}`), dimColor: true },
      ...(host.opts.cfg.activeProfile
        ? [{
            text: approvalText(
              `profile    ${host.opts.cfg.activeProfile}${
                profileEntries.length
                  ? ` (${profileEntries.map(([key, value]) => `${key}=${String(value)}`).join(', ')})`
                  : ''
              }`,
            ),
            color: C.cyan,
          }]
        : []),
      { text: `autonomy   ${host.autonomy}${host.opts.bypass ? ' (yolo)' : ''} · style ${host.style}` },
      { text: `effort     ${host.effort}${host.opts.cfg.fastMode ? ' · fast mode on' : ''}`, dimColor: true },
      ...(host.activeTarget.selfHosted
        ? [{ text: `temperature ${formatTemperature(host.provider.selection?.temperature ?? host.opts.cfg.temperature)} · self-hosted only`, dimColor: true }]
        : []),
      {
        text: `context    ${Math.round(host.contextPct * 100)}% of ${host.opts.cfg.contextBudget.toLocaleString()} · ${(host.sessionInputTokens + host.sessionOutputTokens).toLocaleString()} tokens`,
      },
      host.costUSD > 0
        ? { text: `cost       $${host.costUSD.toFixed(4)}`, color: C.cyan }
        : { text: 'cost       none — local/unpriced model', dimColor: true },
      ...(host.mission?.active
        ? [{ text: approvalText(`mission    ${host.mission.mission} (${host.mission.phase})`), color: C.purple }]
        : [{ text: approvalText(`goal       ${host.goal ?? '(none)'}`) }]),
      { text: `plan mode  ${host.planMode ? 'on' : 'off'}` },
      { text: 'renderer   Shadow (fullscreen)', color: C.cyan },
      { text: approvalText(`workspace  ${host.opts.workspaceRoot}`), dimColor: true },
      sandboxLine,
    ],
  });
}

export interface CommandSpecHost {
  opts: TuiOpts;
  tmuxClient: Pick<TmuxConnection, 'list'>;
  getEffort: () => Effort;
  getEffortLevels?: () => readonly Effort[];
  getRewindable: () => RewindableTurn[];
  getAdditionalRoots: () => string[];
  discoverCommands: () => CustomCommand[];
}

/**
 * Build the fullscreen shell's autocomplete specs using `SHARED_ARG_COMPLETIONS`.
 * Aliases (such as `/color` → `/theme`) automatically inherit their canonical handler's
 * argument completions.
 */
export function buildShadowCommandSpecs(host: CommandSpecHost): SlashCommandSpec[] {
  const builtins = terminalCommandsFor('pi').map((cmd) => {
    const canonical = `/${cmd.renderers.pi.handler!}`;
    const isAlias = Boolean(cmd.dispatch);
    const args = buildArgCompleter(canonical, host);
    return {
      name: cmd.name,
      desc: cmd.desc,
      isAlias,
      submitOnArgumentSelection: canonical === '/tmux',
      ...(args ? { args } : {}),
    };
  });
  const custom = host.discoverCommands().map((c) => ({
    name: `/${c.name}`,
    desc: approvalText(c.description),
  }));
  return [...builtins, ...custom];
}

function buildArgCompleter(
  canonical: string,
  host: CommandSpecHost,
): ((prefix: string) => AutocompleteItem[] | Promise<AutocompleteItem[]>) | undefined {
  if (canonical === '/tmux') {
    return async (prefix: string) => {
      const panes = await host.tmuxClient.list().catch(() => []);
      const sessions = [...new Set(panes.map((pane) => pane.session))];
      return sessions
        .filter((session) => session.toLowerCase().includes(prefix.toLowerCase()))
        .slice(0, 20)
        .map((session) => ({
          value: session,
          label: session,
          description: panes
            .filter((pane) => pane.session === session)
            .map((pane) => `${pane.command} ${pane.id}`)
            .join(' · '),
        }));
    };
  }
  if (canonical === '/effort') {
    return (prefix: string) =>
      (host.getEffortLevels?.() ?? EFFORT_LEVELS).filter((level) => level.startsWith(prefix.toLowerCase())).map((level) => ({
        value: level,
        label: `${level}${level === host.getEffort() ? ' · current' : ''}`,
        description: EFFORT_SUMMARIES[level],
      }));
  }
  if (canonical === '/resume') {
    return (prefix: string) =>
      listResumableSessions(host.opts.workspaceRoot)
        .filter((session) => `${session.title} ${session.id}`.toLowerCase().includes(prefix.toLowerCase()))
        .slice(0, 20)
        .map((session) => ({ value: session.id, label: session.title, description: session.id }));
  }
  const argContext = (): SharedArgContext => ({
    cfg: host.opts.cfg,
    workspaceRoot: host.opts.workspaceRoot,
    turns: host.getRewindable(),
    extraRoots: host.getAdditionalRoots(),
    consultProfiles: host.opts.consultations?.profiles() ?? [],
  });
  // Only wire commands that actually have an argument vocabulary.
  const probe = resolveArgCompletions(canonical, '', argContext(), { allowHints: true });
  if (!probe.length && !['/model', '/local', '/rewind', '/add-dir', '/consult', '/role'].includes(canonical)) {
    return undefined;
  }
  return (prefix: string) =>
    resolveArgCompletions(canonical, prefix, argContext(), { allowHints: false })
      .slice(0, 20)
      .map((item) => ({
        value: item.value,
        label: item.label ?? item.value,
        description: item.desc,
      }));
}

export interface HistorySearchHost {
  terminal: Terminal;
  tui: TuiAltScreen;
  editor: ShadowEditor;
  closePicker: () => void;
  setPickerHandle: (h: OverlayHandle | null) => void;
  pushLine: PushLine;
}

/** `Ctrl+R`: fuzzy/substring searchable picker over the session's submitted prompt history. */
export function openHistorySearchPicker(host: HistorySearchHost, history: readonly string[]): void {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i]!.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    unique.push(item);
  }
  if (!unique.length) {
    host.pushLine({ text: '  No prompt history in this session yet.', dimColor: true });
    return;
  }
  host.closePicker();
  const picker = new ChoicePicker<string>({
    title: 'Prompt history · / search · Enter load into composer',
    items: unique,
    label: (entry) => entry.replace(/\s+/g, ' ').trim().slice(0, 120),
    choose: (entry) => {
      host.closePicker();
      host.editor.setText(entry);
      host.tui.setFocus(host.editor);
      host.tui.requestRender();
    },
    close: () => host.closePicker(),
    repaint: () => host.tui.requestRender(),
    rows: () => host.terminal.rows,
  });
  host.setPickerHandle(host.tui.showOverlay(picker, { anchor: 'center', width: '85%' }));
  host.tui.requestRender();
}

export interface ConfigCommandHost {
  opts: TuiOpts;
  autonomy: string;
  setEffort: (effort: Effort) => void;
  pushLine: PushLine;
}

export function runShadowConfig(host: ConfigCommandHost, arg: string): void {
  const parts = arg.split(/\s+/).filter(Boolean);
  if (parts[0] === 'set') {
    const key = parts[1] ?? '';
    const raw = parts[2] ?? '';
    if (!key || !raw) {
      host.pushLine({ text: `  Usage: /config set <${SAFE_CONFIG_KEYS.join('|')}> <value>`, dimColor: true });
      return;
    }
    const parsed = parseSafeConfig(key, raw);
    if (!parsed.ok) {
      host.pushLine({ kind: 'error', text: `  ${parsed.message}`, color: C.red });
      return;
    }
    try {
      saveGlobalConfig({ [parsed.key]: parsed.value });
      (host.opts.cfg as unknown as Record<string, unknown>)[parsed.key] = parsed.value;
      if (parsed.key === 'effort') host.setEffort(parsed.value as Effort);
      host.pushLine({
        text: `  Config saved: ${parsed.key} = ${parsed.key === 'temperature' ? formatTemperature(parsed.value as number) : String(parsed.value)}${parsed.key === 'temperature' ? ' (self-hosted models only)' : ''}`,
        color: C.cyan,
      });
    } catch (error) {
      host.pushLine({ kind: 'error', text: `  Config save failed: ${approvalText((error as Error).message)}`, color: C.red });
    }
    return;
  }
  if (parts[0] === 'get') {
    const key = parts[1] ?? '';
    if (!key) {
      host.pushLine({ text: '  Usage: /config get <key>', dimColor: true });
      return;
    }
    const value = (host.opts.cfg as unknown as Record<string, unknown>)[key];
    const shown =
      isSecretKey(key) && value != null && value !== ''
        ? maskSecret(value)
        : JSON.stringify(redactConfig(value));
    host.pushLine({
      text: approvalText(`  ${key}: ${value === undefined ? '(unset)' : shown}`),
      dimColor: true,
    });
    return;
  }
  if (parts.length && parts[0] !== 'show' && parts[0] !== 'list') {
    host.pushLine({ text: '  Usage: /config [show|list|get <key>|set <safe-key> <value>]', dimColor: true });
    return;
  }
  const cfg = host.opts.cfg;
  host.pushLine({
    kind: 'system',
    text: 'config',
    lines: [
      { text: approvalText(`provider/model: ${cfg.provider}/${cfg.model}`), color: C.cyan },
      { text: `autonomy ${host.autonomy} · autoClassifier ${cfg.autoClassifier ? 'on' : 'off'} · fastMode ${cfg.fastMode ? 'on' : 'off'}`, dimColor: true },
      { text: `effort ${cfg.effort} · cacheTtl ${cfg.cacheTtl} · parallelTools ${cfg.parallelTools ? 'on' : 'off'}${cfg.costWarnUSD != null ? ` · costWarn $${cfg.costWarnUSD}` : ''}`, dimColor: true },
      { text: `temperature ${formatTemperature(cfg.temperature)} · self-hosted models only`, dimColor: true },
      {
        text: `maxIterations ${cfg.maxIterations || 'unlimited'} · wallClock ${cfg.budget?.maxWallClockSec ? `${Math.round((cfg.budget.maxWallClockSec / 3600) * 10) / 10}h` : 'unlimited'} · contextBudget ${cfg.contextBudget.toLocaleString()}`,
        dimColor: true,
      },
      { text: `${cfg.models?.length ?? 0} models configured · API keys hidden`, dimColor: true },
      { text: `Editable here: ${SAFE_CONFIG_KEYS.join(', ')}`, dimColor: true },
    ],
  });
}

export function runShadowPlugins(pushLine: PushLine, arg: string): void {
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  if (parts[0] === 'enable' || parts[0] === 'disable') {
    const name = parts[1] ?? '';
    if (!name) {
      pushLine({ text: `  Usage: /plugins ${parts[0]} <name>`, dimColor: true });
      return;
    }
    try {
      const info = setPluginEnabled(name, parts[0] === 'enable');
      pushLine({
        text: approvalText(`  ${parts[0] === 'enable' ? 'Enabled' : 'Disabled'} plugin "${info.name}" — restart or start a new session to apply.`),
        color: parts[0] === 'enable' ? C.green : C.yellow,
      });
    } catch (error) {
      pushLine({ kind: 'error', text: `  ${approvalText((error as Error).message)}`, color: C.red });
    }
    return;
  }
  if (parts.length && parts[0] !== 'list' && parts[0] !== 'show') {
    pushLine({ text: '  Usage: /plugins [list|enable <name>|disable <name>]', dimColor: true });
    return;
  }
  const lines: Array<{ text: string; color?: string; dimColor?: boolean }> = [];
  const plugins = listPlugins();
  if (!plugins.length) lines.push({ text: 'No plugins installed. `shadow plugin add <git-url | path>` installs one disabled.', dimColor: true });
  for (const plugin of plugins) {
    const counts =
      PLUGIN_CONTENT_DIRS.filter((kind) => plugin.counts[kind] > 0)
        .map((kind) => `${plugin.counts[kind]} ${kind}`)
        .join(' · ') || 'no content';
    const provenance =
      plugin.meta.source.kind === 'git'
        ? `${plugin.meta.source.url}${plugin.meta.source.commit ? ` @ ${plugin.meta.source.commit.slice(0, 12)}` : ''}`
        : plugin.meta.source.path;
    lines.push({
      text: `${plugin.meta.enabled ? '●' : '○'} ${displaySafe(plugin.name, 64)} v${displaySafe(plugin.manifest.version, 64)} [${plugin.meta.enabled ? 'enabled' : 'disabled'}] — ${displaySafe(plugin.manifest.description, 300)}`,
      color: plugin.meta.enabled ? C.green : C.yellow,
    });
    lines.push({ text: `    ${counts} · from ${displaySafe(provenance, 320)}`, dimColor: true });
  }
  lines.push({ text: 'Plugins are data-only: commands, output styles, skills, agents, and workflows.', dimColor: true });
  pushLine({ kind: 'system', text: 'plugins', lines });
}

export function runShadowMemory(workspaceRoot: string, pushLine: PushLine, arg = ''): void {
  const memory = ProjectMemory.load(workspaceRoot);
  const [action, key, ...value] = arg.trim().split(/\s+/);
  try {
    if (action === 'set' && key && value.length) memory.set(key, value.join(' '), { author: 'user', source: 'terminal /memory' });
    else if (action === 'delete' && key) memory.delete(key);
    else if (action && !['list', 'show'].includes(action)) {
      pushLine({ text: '  /memory [list|show <key>|set <key> <value>|delete <key>]', dimColor: true });
      return;
    }
  } catch (error) {
    pushLine({ kind: 'error', text: approvalText((error as Error).message), color: C.red });
    return;
  }
  const entries = memory.entries().filter((entry) => action !== 'show' || !key || entry.key === key);
  const index = entries
    .map((entry) => `${entry.key}: ${entry.value}\n  ${entry.author} · ${entry.source ?? 'source unspecified'} · ${entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : 'date unknown'}`)
    .join('\n');
  if (!index) {
    pushLine({ text: '  No memory facts stored yet.', dimColor: true });
    return;
  }
  pushLine({
    kind: 'system',
    text: 'memory',
    lines: index.split('\n').map((text) => ({ text: approvalText(text), dimColor: true })),
  });
}

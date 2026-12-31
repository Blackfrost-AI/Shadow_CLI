/**
 * Additional CLI subcommands & uniform `--help` helpers:
 *  - `shadow model <list|add|remove|enable|disable|default|test>` (CLI parity with `/model`)
 *  - `shadow completion <bash|zsh|fish>` (shell completion scripts)
 *  - Uniform subcommand usage text for subcommands that previously ignored `-h` / `--help`
 */
import { loadConfig, type ModelEntry } from '../config.js';
import {
  addModelPreset,
  defaultModelPatch,
  findModelPreset,
  parseModelAddArgs,
  removeModelPreset,
  setModelPresetEnabled,
} from '../config/modelPresets.js';
import {
  collectSyncEndpoints,
  formatModelSyncLines,
  syncModelCatalogs,
  type SyncModelCatalogsOptions,
} from '../config/modelSync.js';
import { ensureVaultReady } from '../auth/unlock.js';
import { vaultExists } from '../auth/vault.js';
import { loadGlobalConfig, saveGlobalConfig, vaultUnlocked } from '../state/globalStore.js';

export function wantsHelp(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h') || args[0] === 'help';
}

export const CLI_SUBCOMMANDS = [
  'onboard',
  'web',
  'acp',
  'update',
  'export',
  'corpus',
  'mcp',
  'local',
  'model',
  'config',
  'doctor',
  'egress',
  'resume',
  'login',
  'plugin',
  'skills',
  'harness',
  'completion',
] as const;

export const CLI_FLAGS = [
  '--system',
  '--autonomy',
  '--provider',
  '--model',
  '--models',
  '--base-url',
  '--effort',
  '--profile',
  '--harness',
  '--addon',
  '--style',
  '--theme',
  '--renderer',
  '--fast',
  '--max-output-tokens',
  '--max-iterations',
  '--context-budget',
  '--max-wall-sec',
  '--long-horizon',
  '--workspace',
  '--add-dir',
  '--dry-run',
  '--plan-mode',
  '--task',
  '--prompt',
  '-p',
  '--output-format',
  '--json',
  '--output-schema',
  '--ephemeral',
  '--repl',
  '--screen-reader',
  '--reduced-motion',
  '--web',
  '--web-port',
  '--offline',
  '--no-sandbox',
  '--yolo',
  '--log-level',
  '-v',
  '--version',
  '-h',
  '--help',
] as const;

export const SUBCOMMAND_USAGE = {
  export: [
    'usage: shadow export [out-path] [--session <file>] [--out <path>] [--html]',
    '',
    '  Export the latest workspace session (or --session <file>) to Markdown or standalone HTML.',
  ].join('\n'),
  doctor: [
    'usage: shadow doctor [privacy | model [preset-name]] [--privacy] [--offline]',
    '',
    '  doctor               diagnose Node, ripgrep, credentials, provider, and guardrails',
    '  doctor --privacy     prove privacy posture (egress, keys-at-rest, offline; no network)',
    '  doctor model [name]  run agentic capability probes on the active model or a named preset',
  ].join('\n'),
  egress: [
    'usage: shadow egress',
    '',
    '  Show the persistent outbound-connection receipt (~/.shadow/egress.log).',
  ].join('\n'),
  update: [
    'usage: shadow update [--offline]',
    '',
    '  Self-update Shadow (git checkout → pull+rebuild; binary install → signed release verify).',
  ].join('\n'),
  resume: [
    'usage: shadow resume [query] [--session <id|path>] [--from-claude] [--trust-legacy] [options]',
    '',
    '  Resume a prior session in this workspace from its latest context snapshot.',
  ].join('\n'),
  config: [
    'usage: shadow config init',
    '',
    '  Seed a documented ~/.shadow/config.json template + safe defaults (never overwrites).',
  ].join('\n'),
  mcp: [
    'usage: shadow mcp <list | enable browser | enable context-cooler [--path <p>] | disable <name> | endpoint-discovery>',
  ].join('\n'),
  model: [
    'usage: shadow model <command>',
    '',
    '  list                                          list configured model presets',
    '  add <label> <provider> <model> [url] [--self-hosted]  add a preset to global config',
    '  remove <label>                                remove a preset by label',
    '  enable <label> | disable <label>              enable or disable a preset',
    '  default <label>                               set the default model for future launches',
    '  sync [group|url] [--offline]                  refresh onboarded API presets from live /models',
    '  test [label]                                  run capability probes on active or named model',
  ].join('\n'),
  completion: [
    'usage: shadow completion <bash | zsh | fish>',
    '',
    '  Print a shell completion script for shadow subcommands and flags.',
    '  Examples:',
    '    eval "$(shadow completion zsh)"',
    '    eval "$(shadow completion bash)"',
    '    shadow completion fish | source',
  ].join('\n'),
} as const;

export async function runModelCommand(
  args: string[],
  cwd: string,
  runDoctorModel: (name: string | undefined, cwd: string) => Promise<void>,
  write: (s: string) => void = (s) => process.stdout.write(s),
  writeErr: (s: string) => void = (s) => process.stderr.write(s),
  syncOptions?: Omit<SyncModelCatalogsOptions, 'filter' | 'offline'>,
): Promise<number> {
  const sub = args[0] ?? 'list';
  if (wantsHelp(args)) {
    write(SUBCOMMAND_USAGE.model + '\n');
    return 0;
  }
  const globalCfg = loadGlobalConfig();
  const models: ModelEntry[] = Array.isArray(globalCfg.models) ? [...(globalCfg.models as ModelEntry[])] : [];

  if (sub === 'list' || sub === 'show') {
    const cfg = loadConfig(cwd, {});
    if (!models.length) {
      write('No model presets configured. Use `shadow model add <label> <provider> <model> [baseUrl]` or `shadow onboard`.\n');
      return 0;
    }
    for (const m of models) {
      const active = m.provider === cfg.provider && m.model === cfg.model ? '*' : ' ';
      const disabled = m.disabled ? ' [disabled]' : '';
      const url = m.baseUrl ? ` · ${m.baseUrl}` : '';
      const selfHosted = m.selfHosted ? ' · self-hosted' : '';
      write(`${active} ${m.label}${disabled} — ${m.provider}/${m.model}${url}${selfHosted}\n`);
    }
    return 0;
  }

  if (sub === 'add') {
    const parsed = parseModelAddArgs(args);
    if (!parsed.ok) {
      writeErr(parsed.message + '\n');
      return 1;
    }
    const next = addModelPreset(models, parsed.value);
    if (!next.ok) {
      writeErr(next.message + '\n');
      return 1;
    }
    saveGlobalConfig({ models: next.value });
    write(`Added model preset: ${parsed.value.label}\n`);
    return 0;
  }

  if (sub === 'remove' || sub === 'delete') {
    const label = args[1] ?? '';
    const next = removeModelPreset(models, label);
    if (!next.ok) {
      writeErr(next.message + '\n');
      return 1;
    }
    saveGlobalConfig({ models: next.value });
    write(`Removed model preset: ${label}\n`);
    return 0;
  }

  if (sub === 'enable' || sub === 'disable') {
    const label = args[1] ?? '';
    const next = setModelPresetEnabled(models, label, sub === 'enable');
    if (!next.ok) {
      writeErr(next.message + '\n');
      return 1;
    }
    saveGlobalConfig({ models: next.value });
    write(`${sub === 'enable' ? 'Enabled' : 'Disabled'} model preset: ${label}\n`);
    return 0;
  }

  if (sub === 'default' || sub === 'set-default') {
    const label = args[1] ?? '';
    const entry = findModelPreset(models, label);
    if (!entry) {
      writeErr(label ? `No model preset named "${label}".\n` : 'Usage: shadow model default <label>\n');
      return 1;
    }
    if (entry.disabled) {
      writeErr(`Cannot make disabled preset "${entry.label}" the default.\n`);
      return 1;
    }
    saveGlobalConfig(defaultModelPatch(entry));
    write(`Default model saved: ${entry.label} (${entry.provider}/${entry.model})\n`);
    return 0;
  }

  if (sub === 'sync') {
    const rest = args.slice(1);
    const offline = rest.includes('--offline');
    const filter = rest.filter((a) => a !== '--offline').join(' ').trim() || undefined;
    const targets = collectSyncEndpoints(models, filter);
    if (targets.some((t) => Boolean(t.credRef)) && !syncOptions?.resolveCredential && vaultExists() && !vaultUnlocked()) {
      const unlocked = await ensureVaultReady(write);
      if (!unlocked) {
        writeErr('Could not unlock your credential vault. Set SHADOW_VAULT_PASSWORD or re-run to retry.\n');
        return 1;
      }
    }
    const report = await syncModelCatalogs({ ...syncOptions, filter, offline });
    const lines = formatModelSyncLines(report, filter);
    for (const line of lines) write(line + '\n');
    if (report.outcomes.length === 0) return filter ? 1 : 0;
    return report.outcomes.every((o) => o.status === 'error') ? 1 : 0;
  }

  if (sub === 'test') {
    await runDoctorModel(args[1], cwd);
    return process.exitCode ? Number(process.exitCode) : 0;
  }

  writeErr(`unknown subcommand: ${sub}\n${SUBCOMMAND_USAGE.model}\n`);
  return 1;
}

export function generateCompletionScript(shell: string): string | null {
  const subs = CLI_SUBCOMMANDS.join(' ');
  const flags = CLI_FLAGS.join(' ');
  if (shell === 'bash') {
    return [
      '_shadow_completions() {',
      '  local cur="${COMP_WORDS[COMP_CWORD]}"',
      '  if [[ ${COMP_CWORD} -eq 1 && "${cur}" != -* ]]; then',
      `    COMPREPLY=( $(compgen -W "${subs}" -- "\${cur}") )`,
      '    return 0',
      '  fi',
      `  COMPREPLY=( $(compgen -W "${flags}" -- "\${cur}") )`,
      '}',
      'complete -F _shadow_completions shadow',
      '',
    ].join('\n');
  }
  if (shell === 'zsh') {
    return [
      '#compdef shadow',
      '_shadow() {',
      '  local -a subcommands flags',
      `  subcommands=(${CLI_SUBCOMMANDS.map((c) => `'${c}'`).join(' ')})`,
      `  flags=(${CLI_FLAGS.map((f) => `'${f}'`).join(' ')})`,
      '  if (( CURRENT == 2 )); then',
      '    _describe "command" subcommands',
      '    _describe "option" flags',
      '    return',
      '  fi',
      '  _describe "option" flags',
      '}',
      'compdef _shadow shadow',
      '',
    ].join('\n');
  }
  if (shell === 'fish') {
    return [
      ...CLI_SUBCOMMANDS.map((c) => `complete -c shadow -n '__fish_use_subcommand' -a '${c}'`),
      ...CLI_FLAGS.filter((f) => f.startsWith('--')).map((f) => `complete -c shadow -l '${f.slice(2)}'`),
      '',
    ].join('\n');
  }
  return null;
}

export function runCompletionCommand(
  args: string[],
  write: (s: string) => void = (s) => process.stdout.write(s),
  writeErr: (s: string) => void = (s) => process.stderr.write(s),
): number {
  if (!args.length || wantsHelp(args)) {
    write(SUBCOMMAND_USAGE.completion + '\n');
    return 0;
  }
  const script = generateCompletionScript(args[0]!.toLowerCase());
  if (!script) {
    writeErr(`Unsupported shell "${args[0]}". Use bash, zsh, or fish.\n`);
    return 1;
  }
  write(script);
  return 0;
}

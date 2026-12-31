#!/usr/bin/env node
import { GLYPHS } from './tui/glyphs.js';
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve, parse, join } from 'node:path';
import { homedir } from 'node:os';
import { stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  resolveApiKey,
  resolveAuthToken,
  resolveBaseUrl,
  resolveEntryCredential,
  resolveProviderCredential,
  type ShadowConfig,
  type ModelEntry,
} from './config.js';
import { vaultExists } from './auth/vault.js';
import { vaultUnlocked } from './state/globalStore.js';
import { createProvider, entryStreamContract } from './provider/index.js';
import { assessReasoningReplayAlias } from './provider/openai.js';
import {
  configuredContextWindow,
  detectServerContextWindow,
  ensureLocalServer,
  stopGgufServers,
  forceStopGgufServers,
  ggufServerUp,
  isLocalServedEntry,
  MLX_INSTALL_HINT,
} from './gguf.js';
import {
  addLocalModel,
  formatLocalList,
  listLocalModels,
  parseLocalAddArgs,
  removeLocalModel,
  testLocalModel,
  LLAMA_INSTALL_HINT,
} from './local/garage.js';
import {
  assertAccountPresetCompatible,
  defaultModelPatch,
  findModelPreset,
  findRememberedModelPreset,
  resolveActiveModelPreset,
} from './config/modelPresets.js';
import type { Message } from './provider/provider.js';
import { runLock, CLI_HOLDER } from './web/runLock.js';
import { updateInstalledBinary } from './update/binary.js';
import { ensureVaultReady } from './auth/unlock.js';
import { makeAgentTool, makeScheduleWakeupTool } from './tools/index.js';
import { makeProjectJobsTool, makeProjectRoomTool, makeAcceptanceCheckTool } from './tools/projectJobs.js';
import { makeCollaborationTool } from './agent/collaboration.js';
import { makeConductorTool } from './agent/conductor.js';
import { makeConductorDispatcher, type ConductorDispatcherDeps } from './agent/conductorDispatcher.js';
import type {
  BlackboxProductionProvisioningOptions,
} from './security/blackbox/provisioning.js';
import type { BlackboxProviderAccounting, BlackboxRuntimeOptions } from './security/blackbox/runtime.js';
import type { OperatorCapabilityDelivery } from './security/blackbox/operatorCli.js';
import { z } from 'zod';
import type { Tool, ToolContext, ToolResult } from './tools/types.js';
import type { RunShellData } from './tools/runShell.js';
import { createMcpManager } from './mcp/manager.js';
import { runEndpointDiscoveryServer } from './mcp/endpointDiscovery.js';
import {
  disableMcpServer,
  enableContextCooler,
  enablePlaywrightBrowser,
  loadGlobalMcpServers,
  mcpListLines,
  saveGlobalMcpServers,
} from './mcp/manage.js';
import { attachBgAgentDelivery, BG_TASK_WAKE_LINE } from './agent/busListeners.js';
import { EventBus } from './agent/events.js';
import { WorkCenter } from './app/workCenter.js';
import { queryWorkHistory, readLatestWorkCenterSnapshot, recordWorkCenterSnapshot } from './state/workCenterPersistence.js';
import { Budget } from './agent/budget.js';
import { Context } from './agent/context.js';
import { AgentLoop } from './agent/loop.js';
import { buildLoopDeps } from './agent/loopDeps.js';
import { makeOpsWorkerGate } from './security/ops/workerGate.js';
import { runOpsCommand } from './security/ops/operator.js';
import { makeOpsDispatchTool } from './tools/opsDispatch.js';
import { subProviderFor } from './auth/spec.js';
import { runAccountLogin } from './auth/login.js';
import { codexAuthPath, grokAuthPath, importOfficialCredential, type SubProvider } from './auth/index.js';
import { isOfflineMode } from './safety/egress.js';
import { ensureFreshSubscriptionCredential } from './auth/refresh.js';
import { resolveAutoModel } from './local/autoEndpoint.js';
import { createReadTracker } from './tools/readTracker.js';
import { createAgentSession } from './agent/bootstrap.js';
import { MAX_WAKEUPS_PER_WINDOW } from './agent/wakeup.js';
import { raiseAutonomy, type AutonomyLevel } from './safety/permissions.js';
import { makeDenylist } from './safety/denylist.js';
import type { ToolCall } from './provider/provider.js';
import { Logger } from './util/logger.js';
import { lc } from './util/lc.js';
import { createInterface } from 'node:readline/promises';
import { AutoApproveGate, AutoDenyGate, SessionApprovals, type ApprovalGate } from './agent/approval.js';
import { stopLspServices } from './agent/lsp/index.js';
import { ReplGate, headlessInputSource } from './replGate.js';
import { loadGlobalConfig, saveGlobalConfig, ensureShadowLayout, configPath, GLOBAL_DIR } from './state/globalStore.js';
import {
  configInit,
  formatConfigInit,
  globalConfigLooksEmpty,
  FIRST_RUN_HINT,
} from './config/configInit.js';
import { listResumableSessions, readSessionState, resolveSessionMatches, trustLegacySession } from './state/resume.js';
import { captureSessionState } from './state/sessionState.js';
import { recordSessionHarnessBinding } from './state/sessionHarnessBinding.js';
import { ModelProfileResolver } from './agent/modelProfiles.js';
import { ConsultationService } from './agent/consultation.js';
import { recoverOrphanJobsIfPresent } from './state/jobStore.js';
import { SessionLog } from './state/session.js';
import { isDumbTerm, queryTerminalBackground, themeForBackground } from './util/themeDetect.js';
import { normalizeThemeName } from './tui/theme.js';
import { type OutputStyle } from './agent/styles.js';
import type { PrivacyConfigView } from './doctor/privacy.js';
import { DEV_UNRESTRICTED, resolveUnrestricted } from './buildProfile.js';
import { unconfinedBanner } from './safety/sandbox.js';
import { attachRenderer } from './tui/headless.js';
import { INSTALL_DIR } from './installDir.js';
import { readVersion } from './version.js';
import { runHookPhase } from './hooks/runner.js';
import { parseArgs } from './cli/flags.js';
import {
  CLI_SUBCOMMANDS,
  SUBCOMMAND_USAGE,
  runCompletionCommand,
  runModelCommand,
  wantsHelp,
} from './cli/cliCommands.js';
import { runReplSlash } from './cli/replSlash.js';
import { installAutomationOutput, loadOutputSchema, readTaskInput, schemaTask } from './cli/automation.js';
import { attachScreenReader } from './tui/screenReader.js';
import { shouldAutoOnboard, NO_PROVIDER_HINT } from './cli/autoOnboard.js';
import {
  discoverHarnessCatalog,
  loadHarnessPackage,
  CLI_LATE_NATIVE_HARNESS_TOOLS,
  MAX_SELECTED_HARNESS_ADDONS,
  SHADOW_SECURITY_FOUNDATION,
} from './harness/index.js';

// INSTALL_DIR (package root) is imported from ./installDir.js at the top — its own module so
// src/web/* can share it without pulling in this file's top-level main().
// The version's single source of truth (package.json, or the build-injected env) lives in
// ./version.js so non-index entry points (the ACP adapter) share it.
const VERSION = readVersion();
// Exporting main enables host injection without CLI or automation side effects on import.
// Bun's direct-execution marker preserves compiled binaries; realpath comparison supports
// Node entry points and symlinked package bins.
const directExecution = (import.meta as ImportMeta & { main?: boolean }).main === true || (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
const automation = directExecution ? installAutomationOutput(process.argv.slice(2)) : undefined;

/** Sentinel raced against rl.question so an interactive REPL exits cleanly on EOF. */
const CLOSED = Symbol('repl-closed');

async function runExport(args: string[], cwd: string): Promise<void> {
  let sessionPath: string | undefined;
  let outPath: string | undefined;
  let html = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--session') sessionPath = resolve(cwd, args[++i] ?? '');
    else if (a === '--out') outPath = args[++i];
    else if (a === '--html') html = true;
    else if (!a.startsWith('-') && !outPath) outPath = a;
  }
  const workspaceRoot = resolve(cwd);
  if (!sessionPath) {
    const sessions = (await import('./state/session.js')).SessionLog.list(workspaceRoot);
    sessionPath = sessions[0];
  }
  if (!sessionPath) {
    process.stderr.write('No session log found. Run shadow first or pass --session <file>.\n');
    process.exit(1);
  }
  const cfg = loadConfig(cwd, {});
  const { exportSessionFile } = await import('./state/chatExport.js');
  const { path, bytes } = exportSessionFile(sessionPath, workspaceRoot, {
    version: VERSION,
    workspaceRoot,
    provider: cfg.provider,
    model: cfg.model,
    style: cfg.lastStyle,
    autonomy: cfg.autonomy,
  }, outPath, html ? 'html' : 'markdown');
  stdout.write(`Exported ${bytes} bytes → ${path}\n`);
}

function helpText(): string {
  return [
    'shadow — agentic CLI runtime',
    '',
    'Usage: shadow [command] [options] [prompt]',
    '',
    'Commands:',
    '  onboard              browser setup — connect, discover models, verify + encrypt',
    '  onboard --terminal   terminal-only setup (headless / SSH; also --cli)',
    '  onboard --no-open    print the local setup URL without opening a browser',
    '  web                  launch the local companion web console (loopback only)',
    '  update               self-update: git checkout → pull+rebuild; binary install → re-fetch from host',
    '  export [path]        export session log to markdown, or standalone HTML with --html (--session, --out)',
    '  corpus <on|off|status|export|stats>  capture YOUR OWN sessions as training data — local only,',
    '                       opt-in per workspace, redacted on write and on export, no network path',
    '  mcp <list|enable|disable|endpoint-discovery>  manage MCP servers or serve saved endpoint inventory',
    '  plugin <add|list|enable|disable|remove|search>  local-first plugin manager (data-only markdown bundles)',
    '  skills <list|search|install>  discover and manage local/catalog skills',
    '  harness <list|show|validate|enable|disable|use>  manage trusted local harness add-ons',
    '  model <list|add|remove|enable|disable|default|sync|test>  manage, sync, and probe model presets',
    '  local <add|list|test|use|remove>  manage local models — .gguf or MLX (no Ollama/LM Studio needed)',
    '  config init          seed a documented config template + safe defaults (never overwrites existing config)',
    '  doctor               diagnose Node, ripgrep, credentials, provider, guardrails',
    '  doctor --privacy     prove this config\'s privacy posture: egress, keys-at-rest, offline (no network)',
    '  doctor model [name]  capability test: can this model code agentically? (active model or a preset)',
    '  egress               show the outbound-connection receipt (~/.shadow/egress.log) — who Shadow talked to, why, allowed/denied',
    '  resume [--session <id/path>] [--from-claude]  resume a prior session from its latest context snapshot',
    '                       --from-claude first imports Claude Code sessions (~/.claude/projects)',
    '                       into the Shadow session store, then resumes as normal',
    '                       --trust-legacy explicitly migrates one verified pre-harness log',
    '                       into an owner-only, path-and-content-bound legacy receipt',
    '  login chatgpt|claude subscription sign-in (or use onboard → Subscription account)',
    '  login status        list account connections; login logout <profile-id> signs ChatGPT out',
    '  acp                  ACP agent for editors (Zed et al.) — JSON-RPC 2.0 over stdio; --add-project',
    '  completion <bash|zsh|fish>  print shell completion script',
    '',
    'Options:',
    '  --system <path>      external system prompt markdown',
    '  --autonomy <level>   manual | auto-read | auto-edit | full   (default auto-edit)',
    '                       full = "full auto": auto-approve everything AND drop the filesystem jail + OS sandbox',
    '                       (catastrophic-command denylist stays on; use --yolo to drop that too).',
    '  --provider <name>    anthropic | openai | mock (ChatGPT/Claude subscriptions via plugins)',
    '  --model <id>         model id (default claude-opus-4-8)',
    '  --models <a,b,c>     allowlist of model labels for Ctrl+P quick cycling',
    '  --profile <name>     activate a named profile from ~/.shadow/config.json — bundles model +',
    '                       harness + autonomy + context + runtime limits (also SHADOW_PROFILE)',
    '  --harness <id>       use a local harness add-on for this new session (repeatable; also --addon)',
    '  --style <name>       proactive | explanatory | learning | procedural',
    '  --theme <name>       override UI color theme for this run (shadow, og, light, matrix, …)',
    '  --renderer <pi>      terminal renderer (Shadow fullscreen pi-tui)',
    '  --base-url <url>     override provider base URL (also ANTHROPIC_BASE_URL / OPENAI_BASE_URL)',
    '  --effort <level>     reasoning depth on Claude 4.6+: low | medium | high | xhigh | max  (default high)',
    '  --fast               Anthropic fast mode (premium low-latency; disables extended thinking)',
    '  --max-output-tokens <n>  per-call output cap (raise for verbose "thinking" models)',
    '  --max-iterations <n>     loop iteration cap (default 200; 0 = unlimited)',
    '  --context-budget <n>     token budget before summarization (default 100000)',
    '  --max-wall-sec <n>       wall-clock ceiling in seconds (0 = disable wall-clock stop)',
    '  --long-horizon           long-horizon coding/CI mode: unlimited iterations, no wall-clock stop, 6h sub-agent headroom',
    '  --workspace <path>   workspace root (default cwd)',
    '  --add-dir <path>     grant read/write to a dir outside the workspace (repeatable; widens jail + sandbox)',
    '  --dry-run            write/exec tools become no-ops that report intent',
    '  --plan-mode          explore/read first, write a plan, then approve before implementing',
    '  -p, --prompt, --task "<text>"  run a single task non-interactively and exit (or pass a positional prompt)',
    '  --output-format <text|json|jsonl>  text (default), one result, or versioned event stream',
    '  --json              shorthand for --output-format jsonl (one-shot/piped input)',
    '  --output-schema <path>  validate final JSON against a local JSON Schema; default format json',
    '  --ephemeral         omit session transcript/snapshots; tool artifacts and security receipts remain',
    '  --web               also mirror this session to a loopback browser console (read-only)',
    '  --web-port <n>      port for the --web mirror (0/absent picks a free port)',
    '  --repl               force the plain-text REPL (skip the fullscreen terminal UI)',
    '  --screen-reader      stable text output, named speakers, and text approvals',
    '  --reduced-motion     disable the TUI spinner animation',
    '  --offline            hard no-cloud, no-web mode: requires a LOCAL model, drops web_fetch/',
    '                       web_search + MCP, and denies run_shell network. Nothing leaves the box',
    '                       except traffic to your local model server.',
    '  --no-sandbox         disable only the OS sandbox for run_shell — writes escape the workspace (prefer --yolo for full off)',
    '  --yolo               THE sandbox-off + guardrails-off flag: autonomy=full, auto-approve everything',
    '                       (incl. denylisted), never ask, drop filesystem jail (grant root), and OS sandbox off.',
    '                       (writes go anywhere the OS allows). Aliases: --nuke, --dangerously-skip-permissions.',
    '                       Use with care — this is "I know what I am doing" mode.',
    '  --log-level <l>      silent | error | info | debug',
    '  -v, --version        print version',
    '  -h, --help           show this help',
    '',
    'Examples:',
    '  shadow                                  interactive terminal UI in the current directory',
    '  shadow "fix the failing tests"          one-shot task with positional prompt',
    '  shadow --task "fix the failing tests"   one-shot, scriptable',
    '  shadow --yolo --task "build the app"    fully autonomous, no prompts',
    '  shadow --provider mock --task hi        no API key needed',
    '  shadow mcp enable browser               add isolated Chrome tools (requires Node/npm+npx)',
  ].join('\n');
}

function harnessUsage(): string {
  return [
    'usage: shadow harness <command>',
    '',
    '  list                 show the Security foundation and local add-ons',
    '  show <id>            inspect one installed add-on',
    '  validate <id>        validate its manifest, paths, and digest',
    '  enable <id>          add it to future new sessions',
    '  disable <id>         remove it from future new sessions',
    '  use <id|security>    use exactly this add-on, or the Security foundation alone',
    '',
    'Drop packages under ~/.shadow/harnesses/<id>/. Selection never changes the provider,',
    'model, endpoint, credentials, permissions, or sandbox. Existing sessions stay unchanged.',
    '',
  ].join('\n');
}

function safeHarnessText(value: unknown, max = 500): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/g, '').slice(0, max);
}

/** Local-only harness management. It performs no provider call, fetch, clone, or install. */
function runHarnessCommand(args: string[]): void {
  const fail = (message: string): void => {
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  };
  const sub = args[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    stdout.write(harnessUsage());
    return;
  }
  const catalog = discoverHarnessCatalog();
  const raw = loadGlobalConfig().harnesses;
  const selected = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];

  if (sub === 'list') {
    stdout.write(`  ${lc.green('●')} ${lc.bold(SHADOW_SECURITY_FOUNDATION.id)} v${SHADOW_SECURITY_FOUNDATION.version} [always on] — ${SHADOW_SECURITY_FOUNDATION.description}\n`);
    for (const pkg of catalog.packages) {
      const enabled = selected.includes(pkg.id);
      stdout.write(
        `  ${enabled ? lc.green('●') : lc.yellow('○')} ${lc.bold(safeHarnessText(pkg.id, 64))} ` +
          `v${safeHarnessText(pkg.manifest.version, 64)} [${enabled ? 'enabled' : 'disabled'}] — ` +
          `${safeHarnessText(pkg.manifest.description)}\n`,
      );
    }
    for (const issue of catalog.issues) {
      stdout.write(`  ${lc.red('!')} ${safeHarnessText(issue.directory ?? 'catalog', 64)} — ${safeHarnessText(issue.message)}\n`);
    }
    if (catalog.packages.length === 0 && catalog.issues.length === 0) {
      stdout.write(`  ${lc.gray(`No add-ons found under ${catalog.root}.`)}\n`);
    }
    stdout.write('Commands: shadow harness show|validate|enable|disable|use\n');
    return;
  }

  const id = (args[1] ?? '').trim();
  if (!id) return fail(`usage: shadow harness ${sub} <id>`);

  if (sub === 'enable' || sub === 'disable' || sub === 'use') {
    try {
      let next: string[];
      if (sub === 'use' && (id === 'security' || id === SHADOW_SECURITY_FOUNDATION.id || id === 'none')) {
        next = [];
      } else {
        if (sub !== 'disable') loadHarnessPackage(id);
        if (sub === 'use') next = [id];
        else if (sub === 'enable') {
          next = [...new Set([...selected, id])];
          if (next.length > MAX_SELECTED_HARNESS_ADDONS) {
            throw new Error(`at most ${MAX_SELECTED_HARNESS_ADDONS} harness add-ons may be selected`);
          }
        }
        else next = selected.filter((item) => item !== id);
      }
      saveGlobalConfig({ harnesses: next });
      stdout.write(
        `Harness add-ons for new sessions: ${next.join(', ') || '(Security foundation only)'}. ` +
          'Current sessions are unchanged.\n',
      );
    } catch (error) {
      fail((error as Error).message);
    }
    return;
  }

  if (sub === 'show' || sub === 'validate') {
    try {
      const pkg = loadHarnessPackage(id);
      stdout.write(`${pkg.manifest.title} (${pkg.id}@${pkg.manifest.version})\n`);
      stdout.write(`  ${pkg.manifest.description}\n`);
      stdout.write(`  digest: ${pkg.digest}\n`);
      stdout.write(`  files: ${pkg.files.length} · bytes: ${pkg.bytes} · instructions: ${pkg.instructions.length}\n`);
      stdout.write(`  skills: ${pkg.contentDirs.skills ?? '(none)'}\n`);
      stdout.write(`  required tools: ${pkg.manifest.tools.add.join(', ') || '(none)'}\n`);
      stdout.write(`  removed tools: ${pkg.manifest.tools.remove.join(', ') || '(none)'}\n`);
      if (sub === 'validate') {
        stdout.write(lc.green('  valid package structure') + '\n');
        stdout.write('  runtime readiness is checked against the selected host when a new session starts\n');
      }
    } catch (error) {
      fail((error as Error).message);
    }
    return;
  }

  fail(harnessUsage().trimEnd());
}


/**
 * Binary install: no .git, so fetch the platform asset from the fixed release origin,
 * authenticate its signed manifest with the pinned offline key, verify SHA-256, and replace
 * atomically. No downloaded script is ever executed and installer env overrides are ignored.
 */
async function updateBinary(): Promise<never> {
  const dir = parse(process.execPath).dir;
  stdout.write(`Updating Shadow binary in ${dir} (current v${VERSION})…\n`);
  try {
    const verified = await updateInstalledBinary(process.execPath);
    stdout.write(`Verified signed ${verified.asset} from ${verified.base}.\n`);
  } catch (e) {
    process.stderr.write(`\nupdate failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
  process.exit(0);
}

/**
 * `shadow update` — self-update this install.
 * - git/dev checkout: `git fetch` + hard-reset to origin + refresh deps, then rebuild dist/
 *   from the pulled source (`npm run build`). dist/ is a tracked artifact that a release can
 *   forget to recommit, leaving the pulled dist/ stale — recompiling guarantees the running
 *   code matches the source we just pulled. Refuses on the source box (unpushed local commits).
 * - binary install (no .git): re-fetch the binary from the public host (see updateBinary).
 */
async function runUpdate(): Promise<void> {
  if (!existsSync(resolve(INSTALL_DIR, '.git'))) {
    await updateBinary(); // never returns
  }
  const before = VERSION;
  stdout.write(`Updating Shadow in ${INSTALL_DIR} (current v${before})…\n`);
  const git = (args: string[]): string => execFileSync('git', args, { cwd: INSTALL_DIR }).toString().trim();
  try {
    const dirty = git(['status', '--porcelain', '--untracked-files=normal']);
    if (dirty) {
      process.stderr.write(
        '\nThis checkout has uncommitted or untracked changes — refusing to overwrite them.\n' +
          'Commit, stash, or remove the listed work before updating:\n' +
          dirty.split('\n').map((line) => `  ${line}`).join('\n') + '\n',
      );
      process.exit(1);
    }
    execFileSync('git', ['fetch', 'origin', '--prune'], { cwd: INSTALL_DIR, stdio: 'inherit' });
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']) || 'main';
    if (branch === 'HEAD') throw new Error('cannot update a detached HEAD checkout');
    let upstream = `origin/${branch}`;
    try {
      upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    } catch {
      // Preserve the historical origin/<branch> default when no upstream is configured.
    }
    // Refuse to discard local commits the remote doesn't have — that's the source/master box, not a mirror.
    const ahead = git(['rev-list', '--count', `${upstream}..HEAD`]);
    if (ahead !== '0') {
      process.stderr.write(
        `\nThis checkout has ${ahead} local commit(s) not on ${upstream} — refusing to discard them.\n` +
          `Looks like the source box rather than a pull-only mirror. Push your work first, or if this box\n` +
          `is meant to mirror the remote exactly, run:  git reset --hard ${upstream}\n`,
      );
      process.exit(1);
    }
    // Pull-only mirror: hard-reset to the remote so a rebuilt dist/ or a re-resolved package-lock.json
    // (which makes `git pull --ff-only` refuse) never blocks the update.
    execFileSync('git', ['reset', '--hard', upstream], { cwd: INSTALL_DIR, stdio: 'inherit' });
    execFileSync('npm', ['install', '--no-fund', '--no-audit'], { cwd: INSTALL_DIR, stdio: 'inherit' });
    // Recompile: the pulled dist/ is a tracked artifact that can lag the source (a release may
    // forget to recommit it), which silently keeps `shadow update` running old code. Building
    // here guarantees the running artifact matches the code we just pulled.
    stdout.write('Rebuilding…\n');
    execFileSync('npm', ['run', 'build'], { cwd: INSTALL_DIR, stdio: 'inherit' });
  } catch (e) {
    process.stderr.write(`\nupdate failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
  stdout.write(`\n✓ Shadow updated v${before} → v${readVersion()}. Run \`shadow\` to use it.\n`);
}

/** `shadow config init` — documented template + safe defaults, strictly additive. */
function runConfigCommand(args: string[]): void {
  if (args[0] !== 'init') {
    process.stderr.write('Usage: shadow config init\n');
    process.exit(1);
  }
  const res = configInit(GLOBAL_DIR, configPath(), { loadGlobalConfig, saveGlobalConfig });
  process.stdout.write(formatConfigInit(res, configPath()) + '\n');
}



/** True when the chosen provider has no usable credentials/endpoint yet. */
function needsOnboarding(cfg: ShadowConfig, lastPicked?: ModelEntry): boolean {
  if (cfg.provider === 'mock') return false;
  // A model entry may carry its OWN apiKey/authToken/baseUrl (per-model creds in the
  // picker — see the activeModelEntry resolution below). Use the same endpoint-bound resolver as
  // bootstrap: while a trusted profile is active its selected global preset may intentionally be
  // absent from cfg.models because an untrusted project models[] array replaced the visible list.
  // Looking only in cfg.models would let that project force a configured cloud profile back into
  // onboarding before bootstrap could consume its trusted connection/credential.
  const entry = resolveActiveModelPreset(cfg, { lastPicked });
  if (entry?.connection ?? cfg.connection) return false;
  // A local .gguf model is self-sufficient by definition — Shadow serves it itself; there is no
  // key or endpoint to configure. Without this, a pure-local user (no cloud key anywhere) got
  // bounced into the onboarding wizard on EVERY launch.
  if (entry?.gguf || entry?.mlx || entry?.vllm) return false;
  if (entry?.apiKey || entry?.authToken || entry?.baseUrl) return false;
  if (entry?.credRef) {
    const credential = resolveEntryCredential(entry, { vaultIsLocked: vaultExists() && !vaultUnlocked() });
    if (credential.ok && (credential.apiKey || credential.authToken)) return false;
  }
  if (resolveApiKey(cfg.provider) || resolveAuthToken(cfg.provider)) return false;
  if (resolveBaseUrl(cfg.provider, cfg.baseUrl)) return false;
  return true;
}

/**
 * `shadow mcp <list|enable|disable>` — manage MCP servers in ~/.shadow/config.json.
 * `enable browser` adds isolated Chrome automation, while `enable context-cooler`
 * wires token-efficient "think in code" retrieval. Both load on the next launch.
 */
function runMcp(args: string[]): void {
  const sub = args[0];
  if (sub === 'endpoint-discovery') {
    void runEndpointDiscoveryServer();
    return;
  }
  const servers = loadGlobalMcpServers();

  if (sub === 'list') {
    stdout.write(`MCP servers (~/.shadow/config.json):\n${mcpListLines(servers).map((line) => `  ${line}`).join('\n')}\n`);
    stdout.write('Commands: shadow mcp enable browser · shadow mcp enable context-cooler --path <path> · shadow mcp disable <name>\n');
    return;
  }

  if (sub === 'disable') {
    const name = args[1];
    const change = disableMcpServer(servers, name ?? '');
    if (change.ok) saveGlobalMcpServers(change.servers);
    stdout.write(change.message + '\n');
    return;
  }

  if (sub === 'enable') {
    if (args[1] === 'browser') {
      const change = enablePlaywrightBrowser(servers);
      if (change.ok) saveGlobalMcpServers(change.servers);
      stdout.write(change.message + '\n');
      if (change.ok) {
        stdout.write('Restart Shadow to load browser tools. Uses an isolated Chrome profile; requires Node.js, npm, and npx.\n');
      }
      return;
    }
    if (args[1] === 'context-cooler') {
      const pIdx = args.indexOf('--path');
      const change = enableContextCooler(servers, pIdx >= 0 ? args[pIdx + 1] : undefined);
      if (change.ok) saveGlobalMcpServers(change.servers);
      stdout.write(change.message + '\n');
      if (change.ok) stdout.write('Restart shadow; its ctx_* tools (token-efficient retrieval) will load.\n');
      return;
    }
    return void stdout.write('usage: shadow mcp enable <browser | context-cooler [--path <dir|server.js>]>\n');
  }

  stdout.write('usage: shadow mcp <list | enable browser | enable context-cooler [--path <p>] | disable <name>>\n');
}

// ── Plugin manager (P3-07 — local-first, auditable, DATA-only) ──────────────

function pluginUsage(): string {
  return [
    'usage: shadow plugin <command>',
    '',
    '  add <git-url | path>   install a plugin (installs DISABLED — review, then enable)',
    '  add <name>             resolve <name> against your configured plugin index, then install',
    '  list                   show installed plugins (status · provenance · contributions)',
    '  enable <name>          enable an installed plugin',
    '  disable <name>         disable a plugin (files stay installed)',
    '  remove <name>          archive the plugin under ~/.shadow/plugins/.removed/',
    '  search [query]         search the configured index (pluginIndexUrl — none by default)',
    '  doctor <name | path>   report what a plugin ships vs what Shadow installs (drops, dangling refs)',
    '',
    'Plugins are DATA-only: they contribute markdown to the five declarative surfaces',
    '(commands, output-styles, skills, agents, workflows). Hooks and MCP servers can NEVER',
    'be installed by a plugin — those stay manual entries in ~/.shadow/config.json.',
    '',
  ].join('\n');
}

type IndexCfg = { pluginIndexUrl?: string; pluginIndexKey?: string };

async function runPlugin(args: string[], offline = false): Promise<void> {
  const {
    installPluginFromArg, installPluginFromGit, listPlugins, setPluginEnabled, removePlugin,
    PLUGIN_CONTENT_DIRS, displaySafe,
  } = await import('./plugins/manager.js');
  const { fetchPluginIndex, filterIndex, resolveIndexUrl } = await import('./plugins/registry.js');
  const fail = (msg: string): void => {
    process.stderr.write(msg + '\n');
    process.exitCode = 1;
  };
  const sub = args[0];

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    stdout.write(pluginUsage());
    return;
  }

  if (sub === 'list') {
    const plugins = listPlugins();
    if (plugins.length === 0) {
      stdout.write('No plugins installed. `shadow plugin add <git-url | path>` installs one — disabled until you enable it.\n');
      return;
    }
    for (const p of plugins) {
      const status = p.meta.enabled ? lc.green('enabled ') : lc.yellow('disabled');
      const prov = p.meta.source.kind === 'git'
        ? `${p.meta.source.url}${p.meta.source.commit ? ` @ ${p.meta.source.commit.slice(0, 12)}` : ''}`
        : p.meta.source.path;
      const counts = PLUGIN_CONTENT_DIRS
        .filter((k) => p.counts[k] > 0)
        .map((k) => `${p.counts[k]} ${k}`)
        .join(', ') || 'no content';
      // Every field below is attacker-controlled (manifest/index bytes) — displaySafe before print.
      stdout.write(`  ${status} ${lc.bold(p.name)} v${displaySafe(p.manifest.version, 64)} — ${displaySafe(p.manifest.description, 300)}\n`);
      stdout.write(`         ${lc.gray(`${counts} · from ${displaySafe(prov, 320)}`)}\n`);
    }
    stdout.write('Commands: shadow plugin enable <name> · disable <name> · remove <name> · search [query]\n');
    return;
  }

  if (sub === 'add') {
    const arg = (args[1] ?? '').trim();
    if (!arg) return fail('usage: shadow plugin add <git-url | path | index-name>');
    // A bare token with no path/URL shape is an index NAME lookup; anything else is a direct source.
    const directSource =
      arg.includes('/') || arg.includes(':') || arg.includes('@') || arg.startsWith('.') || arg.startsWith('~');
    try {
      let source = arg;
      if (!directSource) {
        const gcfg = loadGlobalConfig() as IndexCfg;
        const url = await resolveIndexUrl(arg, gcfg);
        if (!url) {
          return fail(
            `plugin "${arg}" is not in your configured index. Use a git URL or path directly: shadow plugin add <git-url | path>`,
          );
        }
        stdout.write(lc.gray(`index entry "${arg}" → ${displaySafe(url, 320)}\n`));
        source = url;
      }
      const info = directSource ? installPluginFromArg(source, { offline }) : installPluginFromGit(source, { offline });
      stdout.write(lc.green(`✓ installed plugin "${info.name}" v${displaySafe(info.manifest.version, 64)} — DISABLED until you review it`) + '\n');
      stdout.write(`  files:  ${info.dir}\n`);
      stdout.write(`  enable: shadow plugin enable ${info.name}   (or /plugins enable ${info.name} in the TUI)\n`);
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  if (sub === 'enable' || sub === 'disable') {
    const name = (args[1] ?? '').trim();
    if (!name) return fail(`usage: shadow plugin ${sub} <name>`);
    try {
      const info = setPluginEnabled(name, sub === 'enable');
      if (sub === 'enable') {
        stdout.write(lc.green(`✓ enabled plugin "${info.name}"`) + ' — start a new session (or restart) to load its content.\n');
      } else {
        stdout.write(lc.yellow(`disabled plugin "${info.name}"`) + ' — start a new session (or restart) to unload its content.\n');
      }
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  if (sub === 'remove') {
    const name = (args[1] ?? '').trim();
    if (!name) return fail('usage: shadow plugin remove <name>');
    try {
      const archive = removePlugin(name);
      stdout.write(`archived plugin "${name}" → ${archive}\n`);
      stdout.write(lc.gray('(remove archives, never deletes — the folder can be restored or inspected)\n'));
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  if (sub === 'doctor') {
    // Read-only: reports what a plugin ships versus what Shadow actually installs. Never
    // executes plugin content and never writes to the plugin tree.
    const target = (args[1] ?? '').trim();
    if (!target) return fail('usage: shadow plugin doctor <name | path>');
    const { diagnosePlugin, formatDoctorReport, resolveDiagnosisRoot } = await import(
      './plugins/doctor.js'
    );
    const { pluginsDir } = await import('./plugins/manager.js');
    // Resolve an installed name to its directory; otherwise treat the argument as a path.
    let root = target;
    try {
      const installed = join(pluginsDir(), target);
      if (lstatSync(installed).isDirectory()) root = installed;
    } catch {
      /* not an installed name — use the path as given */
    }
    try {
      // An installed copy has already lost its non-markdown files, so diagnosing it would
      // report every script reference as missing. Prefer the recorded local source when it
      // still exists — that is the tree that answers "what gets dropped".
      const resolved = resolveDiagnosisRoot(resolve(root));
      const report = diagnosePlugin(resolved.root);
      stdout.write(formatDoctorReport(report, resolved.sourceOf) + '\n');
      if (!report.clean) process.exitCode = 1;
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  if (sub === 'search') {
    const query = args.slice(1).join(' ');
    try {
      const idx = await fetchPluginIndex(loadGlobalConfig() as IndexCfg);
      const badge = idx.keyConfigured
        ? lc.green('signature verified')
        : lc.yellow('unsigned index — entries are untrusted listings; review before installing');
      stdout.write(`index: ${displaySafe(idx.sourceUrl, 2048)} (${badge})\n`);
      const rows = filterIndex(idx.entries, query);
      if (rows.length === 0) {
        stdout.write('no matching entries.\n');
        return;
      }
      for (const e of rows) {
        stdout.write(`  ${lc.bold(e.name)}${e.version ? ` v${e.version}` : ''} — ${e.description}\n`);
        stdout.write(`         ${lc.gray(displaySafe(e.url, 2048))}\n`);
      }
      stdout.write('Install: shadow plugin add <url>  (installs DISABLED — review the files before enabling)\n');
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  stdout.write(pluginUsage());
  process.exitCode = 1;
}

/**
 * Skills Option C (W5): `shadow skills search|install` — a skills-aware view over the
 * EXISTING plugin-index machinery. The index is per-plugin (IndexEntry), so installing
 * a skill means installing the plugin that carries it; the output discloses every
 * sibling skill the plugin ships. Search stays display-only (local filter of the whole
 * fetched index — no remote query endpoint, no telemetry). Installs arrive DISABLED.
 */
async function runSkillsCommand(args: string[], offline = false): Promise<void> {
  const { installPluginFromGit, displaySafe } = await import('./plugins/manager.js');
  const { fetchPluginIndex, filterIndex, resolveIndexUrl } = await import('./plugins/registry.js');
  const fail = (msg: string): void => {
    process.stderr.write(msg + '\n');
    process.exitCode = 1;
  };
  const sub = args[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    stdout.write(
      [
        'usage: shadow skills <command>',
        '',
        '  search [query]     search the configured index for plugins carrying skills',
        '  install <plugin>   resolve against the index and install the carrying plugin (DISABLED)',
        '  list               list skills discovered for the current workspace',
        '',
        'Skills ship inside data-only plugins: installing a skill installs the whole',
        'plugin (all its skills are disclosed before enabling). No central catalog exists',
        'by default — the index is your own configured pluginIndexUrl, fetched directly.',
      ].join('\n') + '\n',
    );
    return;
  }

  if (sub === 'search') {
    const query = args.slice(1).join(' ');
    try {
      const idx = await fetchPluginIndex(loadGlobalConfig() as IndexCfg);
      const badge = idx.keyConfigured
        ? lc.green('signature verified')
        : lc.yellow('unsigned index — entries are untrusted listings; review before installing');
      stdout.write(`index: ${displaySafe(idx.sourceUrl, 2048)} (${badge})\n`);
      // Skills-aware filter: only entries that declare skills in their listing.
      const rows = filterIndex(idx.entries, query).filter((e) => (e.skills?.length ?? 0) > 0);
      if (rows.length === 0) {
        stdout.write('no matching entries carrying skills.\n');
        return;
      }
      for (const e of rows) {
        stdout.write(`  ${lc.bold(e.name)}${e.version ? ` v${e.version}` : ''} — ${displaySafe(e.description, 300)}\n`);
        stdout.write(`         ${lc.gray(`skills: ${(e.skills ?? []).map((s) => displaySafe(s, 64)).join(', ')}`)}\n`);
        stdout.write(`         ${lc.gray(displaySafe(e.url, 2048))}\n`);
      }
      stdout.write('Install: shadow skills install <name>  (plugin arrives DISABLED — review before enabling)\n');
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  if (sub === 'install') {
    const name = (args[1] ?? '').trim();
    if (!name) return fail('usage: shadow skills install <plugin-name>');
    try {
      const gcfg = loadGlobalConfig() as IndexCfg;
      const url = await resolveIndexUrl(name, gcfg);
      if (!url) {
        return fail(
          `plugin "${name}" (skill carrier) is not in your configured index. Use a direct git URL with shadow plugin add, ` +
          'or configure pluginIndexUrl. Shadow ships no central catalog — that is the zero-telemetry stance, not an omission.',
        );
      }
      stdout.write(lc.gray(`index entry "${name}" → ${displaySafe(url, 320)}\n`));
      const info = installPluginFromGit(url, { offline });
      stdout.write(lc.green(`✓ installed plugin "${info.name}" — DISABLED until you review it`) + '\n');
      // REVIEW-R6: disclose EVERY skill the plugin carries — installing one name lands siblings too.
      stdout.write(`  ships ${info.counts.skills ?? 0} skill(s)\n`);
      if ((info.counts.skills ?? 0) > 1) {
        stdout.write(lc.yellow('  note: this plugin carries more than one skill — all of them arrive together.\n'));
      }
      stdout.write(`  files:  ${info.dir}\n`);
      stdout.write('  review: shadow plugin doctor ' + info.name + '\n');
      stdout.write(`  enable: shadow plugin enable ${info.name}   (loads its skills at the next session start)\n`);
    } catch (err) {
      return fail((err as Error).message);
    }
    return;
  }

  if (sub === 'list') {
    const { discoverSkillCatalog } = await import('./skills/loader.js');
    const cwd = process.cwd();
    const catalog = discoverSkillCatalog(cwd);
    const rows = catalog.skills;
    if (!rows.length) {
      stdout.write('No skills discovered for this workspace (bundled skills ship regardless; they are part of the agent).\n');
      return;
    }
    for (const s of rows) {
      stdout.write(`  ${s.name.padEnd(24)} [${s.source}] ${displaySafe(s.description, 120)}\n`);
    }
    if (catalog.conflicts.length) {
      stdout.write(lc.yellow('precedence conflicts (first-seen wins):\n'));
      for (const c of catalog.conflicts) {
        stdout.write(`  ${c.name}: ${c.selected} ← ${c.shadowed}\n`);
      }
    }
    return;
  }

  stdout.write('usage: shadow skills <search|install|list>\n');
  process.exitCode = 1;
}

// Minimal ANSI helpers for `shadow local` output (matches the onboarding tone).


/** Locate the llama-server binary: explicit override, then PATH (command -v / where). */
/** Locate mlx_lm.server: $SHADOW_MLX_SERVER, else PATH. (Apple Silicon backend.) */
function findMlxServer(): string | undefined {
  const explicit = process.env.SHADOW_MLX_SERVER;
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  try {
    const out = execFileSync('sh', ['-c', 'command -v mlx_lm.server'], { stdio: ['ignore', 'pipe', 'ignore'] });
    return out.toString().trim().split(/\r?\n/)[0] || undefined;
  } catch {
    return undefined;
  }
}

function findLlamaServer(): string | undefined {
  const explicit = process.env.SHADOW_LLAMA_SERVER;
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('where', ['llama-server'], { stdio: ['ignore', 'pipe', 'ignore'] })
        : execFileSync('sh', ['-c', 'command -v llama-server'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.toString().trim().split(/\r?\n/)[0];
    return first || undefined;
  } catch {
    return undefined;
  }
}

/** Is Homebrew available (the one-command install path for llama.cpp on macOS/Linux)? */
function hasBrew(): boolean {
  try {
    execFileSync('sh', ['-c', 'command -v brew'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure llama-server is available, OFFERING to `brew install llama.cpp` when it's missing and we're
 * on an interactive TTY with Homebrew. Returns the resolved binary path, or undefined (after printing
 * the manual install hint). Used by `local add`/`test` and the session pre-flight so a user setting up
 * a local GGUF gets a one-keypress fix instead of a dead end.
 */
async function ensureLlamaServer(stdout: NodeJS.WriteStream): Promise<string | undefined> {
  const found = findLlamaServer();
  if (found) return found;
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
  if (interactive && hasBrew()) {
    const rl = createInterface({ input: process.stdin, output: stdout });
    let ans = '';
    try {
      ans = (await rl.question(lc.yellow('llama-server (llama.cpp) is not installed. Install it now with `brew install llama.cpp`? [y/N] '))).trim().toLowerCase();
    } finally {
      rl.close();
    }
    if (ans === 'y' || ans === 'yes') {
      stdout.write(lc.gray('  running: brew install llama.cpp …') + '\n');
      try {
        execFileSync('brew', ['install', 'llama.cpp'], { stdio: 'inherit' });
      } catch {
        stdout.write(lc.red('  brew install failed.\n') + LLAMA_INSTALL_HINT + '\n');
        return undefined;
      }
      const now = findLlamaServer();
      if (now) {
        stdout.write(lc.green(`  ✓ llama.cpp installed → ${now}`) + '\n');
        return now;
      }
      stdout.write(lc.yellow('  installed, but llama-server is still not on your PATH.\n') + LLAMA_INSTALL_HINT + '\n');
      return undefined;
    }
  }
  stdout.write(lc.yellow('  ⚠ ' + LLAMA_INSTALL_HINT.split('\n').join('\n    ')) + '\n');
  return undefined;
}

function localUsage(): string {
  return [
    'usage: shadow local <command>',
    '',
    '  add <path-to.gguf | mlx-folder | mlx-community/model> [--name <n>] [--ctx <n>] [--gpu-layers <n>]   register a local model',
    '  add --endpoint <http://<host>:<port>/v1> [--name <n>] [--model <id>]   register a LAN server,',
    '                                                                    tracking whatever model it serves',
    '  list                                                               list registered local models',
    '  test <name>                                                        start it + run a connection test',
    '  use <name>                                                         make it the default model',
    '  remove <name>                                                      remove a local model preset',
    '',
  ].join('\n');
}

/**
 * `shadow local <add|list|test|use|remove>` — manage local .gguf models with zero
 * external runtime. Shares all core logic with the `/local` TUI command (src/local/garage.ts).
 */
async function runLocal(args: string[]): Promise<void> {
  const sub = args[0];
  const cwd = process.cwd();

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    stdout.write(localUsage());
    return;
  }

  if (sub === 'list') {
    const cfg = loadConfig(cwd, {});
    for (const line of formatLocalList(cfg.models)) stdout.write(`  ${line}\n`);
    return;
  }

  if (sub === 'add') {
    const parsed = parseLocalAddArgs(args.slice(1));
    if (!parsed.ok) {
      process.stderr.write(parsed.message + '\n');
      process.exitCode = 1;
      return;
    }
    // Persist against the GLOBAL model list: loadConfig(cwd).models is the project-merged view,
    // and saving it back to global config would replace every global preset with a project's list.
    const globalModels = (loadGlobalConfig().models as ModelEntry[] | undefined) ?? [];
    const res = addLocalModel(globalModels, parsed.value);
    if (!res.ok) {
      process.stderr.write(res.message + '\n');
      process.exitCode = 1;
      return;
    }
    saveGlobalConfig({ models: res.value.models });
    const e = res.value.entry;
    stdout.write(lc.green(`✓ Added local model "${e.label}"`) + '\n');
    if (e.autoModel && e.baseUrl) {
      // An endpoint entry launches nothing here, so none of the local-runtime advice below applies.
      stdout.write(`    endpoint:   ${e.baseUrl}\n`);
      stdout.write(`    model:      detected from the server (fallback "${e.model}" if it is unreachable)\n`);
      if (res.note) stdout.write(lc.yellow(`    ⚠ ${res.note}`) + '\n');
      stdout.write(lc.gray(`  Next: shadow local use ${e.label}`) + '\n');
      return;
    }
    if (e.mlx) {
      stdout.write(`    target:     ${e.mlx}  (mlx)\n`);
    } else {
      stdout.write(`    file:       ${e.gguf}\n`);
      stdout.write(`    ctx:        ${e.ctx}\n`);
      stdout.write(`    gpu-layers: ${e.gpuLayers}\n`);
    }
    if (res.note) stdout.write(lc.yellow(`    ⚠ ${res.note}`) + '\n');
    if (e.mlx) {
      // MLX backend: no brew formula — print the pip/uv hint when mlx_lm.server is missing.
      if (!findMlxServer()) stdout.write(lc.yellow('    ⚠ ' + MLX_INSTALL_HINT.split('\n').join('\n      ')) + '\n');
    } else if (!findLlamaServer()) {
      stdout.write(lc.gray('    Preset saved. To run it, llama.cpp (llama-server) is needed:') + '\n');
      await ensureLlamaServer(stdout); // offers `brew install llama.cpp` on an interactive TTY
    }
    stdout.write(lc.gray(`  Next: shadow local test ${e.label}`) + '\n');
    return;
  }

  if (sub === 'remove' || sub === 'delete') {
    const name = args[1] ?? '';
    // Same as `add`: reconcile against the GLOBAL list, not the project-merged view.
    const globalModels = (loadGlobalConfig().models as ModelEntry[] | undefined) ?? [];
    const res = removeLocalModel(globalModels, name);
    if (!res.ok) {
      process.stderr.write(res.message + '\n');
      process.exitCode = 1;
      return;
    }
    saveGlobalConfig({ models: res.value });
    stdout.write(lc.green(`✓ Removed local model "${name}"`) + '\n');
    return;
  }

  if (sub === 'use') {
    const name = args[1] ?? '';
    const cfg = loadConfig(cwd, {});
    const entry = findModelPreset(listLocalModels(cfg.models), name);
    if (!entry) {
      process.stderr.write((name ? `No local model named "${name}".` : 'usage: shadow local use <name>') + '\n');
      process.exitCode = 1;
      return;
    }
    saveGlobalConfig(defaultModelPatch(entry));
    stdout.write(lc.green(`✓ Active model → ${entry.label}`) + lc.gray(` (local: ${entry.gguf ?? entry.mlx ?? entry.vllm})`) + '\n');
    stdout.write(lc.gray('  Run `shadow` to start a session with it.') + '\n');
    return;
  }

  if (sub === 'test') {
    const name = args[1] ?? '';
    const cfg = loadConfig(cwd, {});
    const entry = findModelPreset(listLocalModels(cfg.models), name);
    if (!entry) {
      process.stderr.write((name ? `No local model named "${name}".` : 'usage: shadow local test <name>') + '\n');
      process.exitCode = 1;
      return;
    }
    if (entry.gguf && !entry.ggufServer && !(await ensureLlamaServer(stdout))) {
      process.exitCode = 1;
      return;
    }
    stdout.write(lc.gray(`Testing "${entry.label}" — starting local server…`) + '\n');
    const res = await testLocalModel(
      entry,
      (m) => stdout.write(lc.gray(`  ${m}`) + '\n'),
      cfg.temperature,
    );
    await stopGgufServers(); // tear down the server we started for the one-shot test
    if (res.ok) {
      stdout.write(lc.green(`✓ PASS — ${entry.label}`) + '\n');
      stdout.write(`    endpoint: ${res.endpoint}\n`);
      if (res.tokensPerSec)
        stdout.write(`    speed:    ~${res.tokensPerSec.toFixed(1)} tok/s (${res.outputTokens} tokens)\n`);
      if (res.reply) stdout.write(`    reply:    ${res.reply}\n`);
    } else {
      stdout.write(lc.red(`✗ FAIL — ${entry.label}`) + '\n');
      if (res.endpoint) stdout.write(`    endpoint: ${res.endpoint}\n`);
      stdout.write(lc.red(`    ${res.error}`) + '\n');
      process.exitCode = 1;
    }
    return;
  }

  process.stderr.write(`unknown subcommand: ${sub}\n` + localUsage());
  process.exitCode = 1;
}

/**
 * `shadow doctor model [<preset>]` — capability triage of the active model (or a named
 * preset): drive it through a few real agentic probes and print a verdict. Resolves the
 * provider the same way the main session does (per-model key, gguf auto-serve), then hands
 * a ready Provider to the shared core in src/doctor/modelCheck.ts.
 */
async function runDoctorModel(name: string | undefined, cwd: string): Promise<void> {
  const cfg = loadConfig(cwd, {});
  let targetCfg = cfg;
  let selectedLabel: string | undefined;
  let entry: ModelEntry | undefined;
  if (name) {
    entry = findModelPreset(cfg.models, name);
    if (!entry) {
      process.stderr.write(`No model preset named "${name}". Try \`shadow doctor model\` (active model) or add one with \`/model add\`.\n`);
      process.exitCode = 1;
      return;
    }
  } else {
    // Mirror main()'s active-model resolution: the last `/model` pick wins UNLESS an
    // explicit env override is set (loadConfig already folded SHADOW_MODEL/PROVIDER into
    // cfg.provider/cfg.model), in which case the env-selected model is the active one.
    const envPinned = Boolean(
      process.env.SHADOW_MODEL || process.env.SHADOW_PROVIDER || process.env.SHADOW_BASE_URL,
    );
    const remembered = !envPinned && cfg.profile?.model == null
      ? findRememberedModelPreset(cfg)
      : undefined;
    if (remembered) {
      selectedLabel = remembered.label;
      targetCfg = {
        ...cfg,
        provider: remembered.provider,
        model: remembered.model,
        baseUrl: remembered.baseUrl,
        selfHosted: remembered.selfHosted,
        connection: remembered.connection,
      };
    }
    try {
      entry = resolveActiveModelPreset(targetCfg, { lastPicked: remembered, targetPinned: envPinned });
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : 'The selected model connection is invalid.'}\n`);
      process.exitCode = 1;
      return;
    }
  }

  try { if (entry) assertAccountPresetCompatible(entry); }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'The selected model connection is invalid.'}\n`);
    process.exitCode = 1;
    return;
  }
  // Account connections own their authentication and do not need an API vault unlock.
  if (!(entry ? entry.connection : targetCfg.connection) && !await ensureVaultReady((line) => stdout.write(line))) {
    process.stderr.write('Could not unlock the API credential vault. Set SHADOW_VAULT_PASSWORD and retry.\n');
    process.exitCode = 1;
    return;
  }

  const provider = entry?.provider ?? targetCfg.provider;
  let model = entry?.model ?? targetCfg.model;
  const label = selectedLabel ?? entry?.label ?? `${provider}/${model}`;
  const isLocal = isLocalServedEntry(entry);
  const connection = entry ? entry.connection : targetCfg.connection;
  const allowImport = !connection && process.env.SHADOW_ALLOW_IMPORT === '1';

  let startProvider = provider;
  const configuredBaseUrl = resolveBaseUrl(provider, entry?.baseUrl ?? targetCfg.baseUrl, connection);
  let baseUrl = configuredBaseUrl;
  const cred = resolveEntryCredential(entry ?? { provider, connection: targetCfg.connection }, { vaultIsLocked: vaultExists() && !vaultUnlocked() });
  if (!cred.ok) {
    process.stderr.write(
      lc.red(
        `✗ "${entry?.label ?? model}" needs the vault slot "${cred.slot}", which is ` +
          (cred.reason === 'locked' ? 'locked. Unlock it, or set SHADOW_VAULT_PASSWORD.' : 'empty. Re-add the key.'),
      ) + '\n',
    );
    process.exit(1);
  }
  // Slot resolution never falls back to the adapter key, so a miss above cannot leak your
  // OpenAI key to this preset's baseUrl. allowImport only applies to the provider-level path.
  // Same endpoint binding as boot: `/model test` must exercise the credential's OWN endpoint, or a
  // subscription check would report on a host the token is not valid at (and send it there).
  if (allowImport) {
    const subForModel = subProviderFor(provider, model);
    if (subForModel) {
      await ensureFreshSubscriptionCredential(subForModel, {
        nowSec: Math.floor(Date.now() / 1000),
        allowNetwork: !isOfflineMode(),
      });
    }
  }
  const providerCred =
    cred.source === 'provider'
      ? resolveProviderCredential(provider, { model, allowImport, configuredBaseUrl })
      : { bearer: cred.apiKey, source: 'store' as const };
  if (providerCred.conflict) process.stderr.write(lc.yellow(`⚠ ${providerCred.conflict}\n`));
  if (providerCred.baseUrl) baseUrl = providerCred.baseUrl;
  let apiKey = providerCred.bearer;
  const authToken = cred.authToken;

  if (entry && isLocalServedEntry(entry)) {
    if (entry.gguf && !entry.ggufServer) await ensureLlamaServer(stdout); // offer `brew install llama.cpp` before we try to spawn it
    if (entry.mlx && !findMlxServer()) stdout.write(lc.yellow('  ⚠ ' + MLX_INSTALL_HINT.split('\n').join('\n    ')) + '\n');
    try {
      const r = await ensureLocalServer(entry, (m) => stdout.write(lc.gray(`  ${m}`) + '\n'));
      startProvider = 'openai';
      baseUrl = r.baseUrl;
      apiKey = entry.apiKey ?? 'sk-local';
    } catch (e) {
      process.stderr.write(lc.red(`✗ local model failed: ${(e as Error).message}`) + '\n');
      process.exitCode = 1;
      return;
    }
  }

  // `/model test` on an `autoModel` entry must exercise the model the endpoint ACTUALLY serves —
  // probing the preset's fallback id would report a false "model not found".
  const autoProbe = await resolveAutoModel(entry ?? undefined);
  if (autoProbe.baseUrl) baseUrl = autoProbe.baseUrl;
  if (autoProbe.model) model = autoProbe.model;
  if (autoProbe.error && entry?.autoModel) process.stderr.write(lc.yellow(`⚠ ${autoProbe.error}\n`));

  let probeProvider;
  try {
    probeProvider = createProvider({
      // F10-01: probe with the entry's real wire contract (idle knobs + capability block).
      ...entryStreamContract(entry ?? { connection: targetCfg.connection }, targetCfg.stream),
      provider: startProvider,
      model,
      apiKey,
      authToken,
      baseUrl,
      // A local launcher rewrote baseUrl; otherwise the credential's endpoint contract travels with it.
      extraHeaders: isLocal ? undefined : providerCred.extraHeaders,
      wire: isLocal ? undefined : providerCred.wire,
      // A named remote preset must opt in itself. The top-level marker applies only when no
      // preset owns this diagnostic target, so testing a cloud preset cannot inherit it.
      selfHosted: entry?.selfHosted ?? (!entry ? targetCfg.selfHosted : undefined),
    });
  } catch (e) {
    process.stderr.write(lc.red(`✗ ${(e as Error).message}`) + '\n');
    process.exitCode = 1;
    return;
  }

  stdout.write(lc.gray(`Testing ${label} — running capability probes (this can take up to a minute)…`) + '\n');
  const { runModelCheck, formatModelCheckReport } = await import('./doctor/modelCheck.js');
  const result = await runModelCheck(probeProvider, {
    model,
    providerName: startProvider,
    isLocal,
    temperature: cfg.temperature,
    log: (m) => stdout.write(lc.gray(`  ${m}`) + '\n'),
  });
  if (entry?.gguf) await stopGgufServers(); // tear down the server we spun up for the probe

  stdout.write(
    '\n' +
      formatModelCheckReport(result, { pass: lc.green, fail: lc.red, head: lc.bold, dim: lc.gray }) +
      '\n',
  );
  if (result.verdict === 'chat-only') process.exitCode = 1;
}

async function runLogin(args: string[]): Promise<void> {
  const provider = args[0] ?? 'status';
  if (provider === 'import') {
    // Explicit legacy import remains available for existing installations.
    const target = args[1] ?? 'all';
    const providers: SubProvider[] =
      target === 'all' ? ['codex', 'grok'] : target === 'codex' || target === 'grok' ? [target] : [];
    if (!providers.length) {
      process.stderr.write('usage: shadow login import [codex|grok|all]\n');
      process.exitCode = 1;
      return;
    }
    for (const p of providers) {
      const o = importOfficialCredential(p);
      if (!o.imported) {
        stdout.write(
          `${p}: no credential found at ${p === 'codex' ? codexAuthPath() : grokAuthPath()} — ` +
            `sign in with the official CLI first.\n`,
        );
        continue;
      }
      stdout.write(
        `${p}: imported ${o.kind}${o.hasRefresh ? ' (refresh token present)' : ''}` +
          `${o.expiresAt ? ` — expires ${new Date(o.expiresAt * 1000).toISOString()}` : ''}\n`,
      );
    }
    stdout.write('\nStart Shadow with SHADOW_ALLOW_IMPORT=1 to use it.\n');
    return;
  }

  if (provider === 'grok') {
    stdout.write('Grok consumer OAuth is not supported (ToS). Use an xAI API key via `shadow onboard`.\n');
    return;
  }

  process.exitCode = await runAccountLogin(args);
}

/**
 * `resume --from-claude`: scan ~/.claude/projects and import every Claude Code transcript into
 * the Shadow session store (READ-ONLY on the source tree), printing one status line per file,
 * then return so the normal resume flow picks a session — imported ones included.
 */
async function runFromClaudeImport(workspaceRoot: string): Promise<void> {
  const { scanClaudeSessions, importClaudeSession } = await import('./state/claudeImport.js');
  const baseDir = join(homedir(), '.claude', 'projects');
  stdout.write(`Scanning ${baseDir} for Claude Code sessions...\n`);
  const scan = scanClaudeSessions(baseDir);
  for (const w of scan.warnings) stdout.write(`  warning: ${w}\n`);
  if (!scan.sessions.length) {
    stdout.write('No Claude Code sessions found.\n');
    return;
  }
  if (scan.truncated) stdout.write(`  note: listing capped at ${scan.sessions.length} sessions (most recent first)\n`);
  const targetStore = SessionLog.sessionsDir(workspaceRoot);
  let imported = 0;
  let duplicates = 0;
  let tooLarge = 0;
  let failed = 0;
  for (const s of scan.sessions) {
    const r = importClaudeSession(s.file, targetStore);
    const label = [s.projectPath, s.title ? `"${s.title}"` : ''].filter(Boolean).join(' — ');
    switch (r.status) {
      case 'imported':
        try {
          // The importer just durably created this exact target from the owner-side Claude store.
          // Issue its legacy receipt now; duplicates are deliberately not auto-trusted below.
          trustLegacySession(r.targetPath!);
          imported++;
          stdout.write(`  imported          ${r.sessionId}${label ? ` (${label})` : ''}\n`);
        } catch (error) {
          failed++;
          stdout.write(`  failed            ${r.sessionId}: could not bind imported session: ${(error as Error).message}\n`);
        }
        break;
      case 'skipped-duplicate':
        duplicates++;
        stdout.write(`  skipped-duplicate ${r.sessionId} (already imported)\n`);
        break;
      case 'skipped-too-large':
        tooLarge++;
        stdout.write(`  skipped-too-large ${r.sessionId}${label ? ` (${label})` : ''}\n`);
        break;
      case 'failed':
        failed++;
        stdout.write(`  failed            ${r.sessionId}: ${r.error ?? 'unknown error'}\n`);
        break;
    }
  }
  stdout.write(
    `Imported ${imported} session(s), ${duplicates} already imported, ${tooLarge} too large, ${failed} failed.\n`,
  );
}

export type TerminalBlackboxProvisioningOptions =
  Omit<BlackboxProductionProvisioningOptions, 'resolveProfile' | 'accounting'> & {
    /** Accepted for host compatibility; trusted-global ModelProfileResolver always wins. */
    resolveProfile?: BlackboxRuntimeOptions['resolveProfile'];
    accounting?: BlackboxProviderAccounting;
    /** Operator-owned prices; never the effective config's project-layerable priceTable. */
    priceTable: ShadowConfig['priceTable'];
  };

export interface TerminalConductorHost {
  /** Stable host boundary; the changing BlackboxRuntime API is deliberately not constructed here. */
  blackbox?: ConductorDispatcherDeps['blackbox'];
  /** Explicit operator-only production composition; never derived from model or project input. */
  blackboxProvisioning?: TerminalBlackboxProvisioningOptions;
  /** Operator-owned signed delivery authority; direct startup injects it at the raw boundary. */
  blackboxDelivery?: OperatorCapabilityDelivery;
  /** Operator-owned host resources. main calls this once on every return or startup failure. */
  closeBlackbox?: () => void | Promise<void>;
}

// AgentLoop parses inputSchema before Tool.run. Keep every field raw (unknown), so this
// descriptive model-facing schema cannot strip `version` or reject it before negotiation.
const terminalConductorInputSchema = z.object({
  version: z.unknown().optional().describe('Exact dispatch version: legacy-v1 or blackbox-v1; omitted means legacy-v1.'),
  prompt: z.unknown().optional().describe('Legacy-v1 objective.'),
  pool: z.unknown().optional(), roleProfiles: z.unknown().optional(), maxRounds: z.unknown().optional(),
  expectedArtifacts: z.unknown().optional(), checks: z.unknown().optional(), deadlineSeconds: z.unknown().optional(),
  maxTokens: z.unknown().optional(), maxCostUSD: z.unknown().optional(),
  capability: z.unknown().optional().describe('Programmatic host-issued capability. Direct operator delivery rejects model-supplied capabilities and injects the active signed envelope.'),
  task: z.unknown().optional().describe('Blackbox-v1 host-projected task.'),
  comparatorIds: z.unknown().optional().describe('Blackbox-v1 host-selected comparator IDs.'),
}).passthrough();

const TERMINAL_BLACKBOX_ROLES = ['thinker', 'worker', 'verifier'] as const;

/** Resolve and compose only operator-supplied authority after the host profile resolver exists. */
export async function composeTerminalBlackboxProductionHost(input: {
  options: TerminalBlackboxProvisioningOptions;
  profiles: Pick<ModelProfileResolver, 'list' | 'resolve'>;
  workspaceRoot: string;
}): Promise<NonNullable<ConductorDispatcherDeps['blackbox']>> {
  const configured = input.options;
  const roleProfiles = configured?.roleProfiles as Record<string, unknown> | undefined;
  const exactRoles = Object.keys(roleProfiles ?? {}).sort().join(',') ===
    [...TERMINAL_BLACKBOX_ROLES].sort().join(',');
  if (!configured || !configured.policyStore || typeof configured.policyStore.authorize !== 'function' ||
      !configured.productionTrust || !exactRoles || TERMINAL_BLACKBOX_ROLES.some((role) =>
        typeof roleProfiles?.[role] !== 'string' || !roleProfiles[role]) ||
      typeof configured.provisionCredentials !== 'function' ||
      !configured.priceTable || typeof configured.priceTable !== 'object' || Array.isArray(configured.priceTable) ||
      (configured.resolveProfile !== undefined && typeof configured.resolveProfile !== 'function') ||
      (configured.accounting !== undefined &&
        (!configured.accounting || typeof configured.accounting.estimate !== 'function' ||
          typeof configured.accounting.actual !== 'function'))) {
    throw new Error('incomplete operator blackbox provisioning configuration; legacy-v1 was not substituted');
  }
  for (const role of TERMINAL_BLACKBOX_ROLES) {
    const reference = configured.roleProfiles[role];
    const matches = input.profiles.list().filter((profile) => profile.profile === reference);
    if (matches.length !== 1) {
      throw new Error(`blackbox ${role} requires exactly one enabled trusted-global preset named ${JSON.stringify(reference)}`);
    }
  }

  const {
    makeTerminalBlackboxProvisioningOptions,
    makeBlackboxProductionHostHandler,
  } = await import('./security/blackbox/provisioning.js');
  const adapted = makeTerminalBlackboxProvisioningOptions({
    policyStore: configured.policyStore,
    productionTrust: configured.productionTrust,
    roleProfiles: configured.roleProfiles,
    // Never delegate hardened role resolution to a second, potentially project-layered authority.
    resolveProfile: (reference) => input.profiles.resolve(reference),
    priceTable: configured.priceTable,
    provisionCredentials: configured.provisionCredentials,
    ...(configured.providerWireBytes ? { providerWireBytes: configured.providerWireBytes } : {}),
    ...(configured.registryPath ? { registryPath: configured.registryPath } : {}),
    ...(configured.resourceDirectory ? { resourceDirectory: configured.resourceDirectory } : {}),
    workspaceRoot: configured.workspaceRoot ?? input.workspaceRoot,
  });
  return makeBlackboxProductionHostHandler({
    ...adapted,
    ...configured,
    resolveProfile: adapted.resolveProfile,
    accounting: configured.accounting ?? adapted.accounting,
    workspaceRoot: adapted.workspaceRoot,
  });
}

/**
 * Build the terminal's raw dispatcher at one fail-closed composition boundary.
 * Trusted-global config/resolver creation is supplied by main and runs inside the guard.
 */
export async function composeTerminalConductorDispatcher(input: {
  legacyConductor: ConductorDispatcherDeps['legacy'];
  host: TerminalConductorHost;
  workspaceRoot: string;
  createBlackboxProfiles: () => Pick<ModelProfileResolver, 'list' | 'resolve'>;
}): Promise<Tool<unknown, unknown>> {
  const { host, legacyConductor } = input;
  if (host.blackbox && host.blackboxProvisioning) {
    throw new Error('Configure exactly one of blackbox or blackboxProvisioning; ambiguous hardened authority is refused.');
  }
  if (host.blackboxProvisioning) {
    try {
      host.blackbox = await composeTerminalBlackboxProductionHost({
        options: host.blackboxProvisioning,
        profiles: input.createBlackboxProfiles(),
        workspaceRoot: input.workspaceRoot,
      });
    } catch {
      // Missing operator config/dependencies disable only hardened dispatch. Do not throw
      // adapter details into model-facing output and never substitute the legacy conductor.
      host.blackbox = undefined;
    }
  }
  const conductor = makeConductorDispatcher({
    legacy: legacyConductor,
    ...(host.blackbox ? { blackbox: host.blackbox } : {}),
  });
  conductor.inputSchema = terminalConductorInputSchema;
  conductor.searchAliases = legacyConductor.searchAliases;
  conductor.description = `${legacyConductor.description} Explicit blackbox-v1 requires a host handler and never falls back to legacy.`;
  if (host.blackboxDelivery) {
    const delivery = host.blackboxDelivery;
    const dispatch = conductor.run.bind(conductor);
    conductor.run = async (rawInput, ctx) => {
      if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) &&
          (rawInput as Record<string, unknown>).version === 'blackbox-v1') {
        let delivered: ReturnType<OperatorCapabilityDelivery['deliver']>;
        try {
          delivered = delivery.deliver(rawInput);
        } catch (error) {
          return delivery.failure(error);
        }
        return dispatch(delivered, ctx);
      }
      // Versionless, explicit legacy-v1, and unknown-version negotiation remain byte-for-byte
      // on the original dispatcher path. Only exact blackbox-v1 receives operator authority.
      return dispatch(rawInput, ctx);
    };
  }
  return conductor;
}

/** Preserve the original startup error while still attempting operator cleanup; cleanup errors fail a successful start. */
export async function runWithTerminalBlackboxCleanup<T>(
  host: Pick<TerminalConductorHost, 'closeBlackbox'>,
  run: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try { await host.closeBlackbox?.(); } catch { /* preserve the startup failure */ }
    throw error;
  }
  await host.closeBlackbox?.();
  return result;
}

export async function main(hostOptions: TerminalConductorHost = {}): Promise<void> {
  const host: TerminalConductorHost = { ...hostOptions };
  const rawArgv = process.argv.slice(2);
  const fastPath = rawArgv.length === 1 && ['--version', '-v', '--help', '-h'].includes(rawArgv[0]!);
  // Only the real direct entry loads trusted-global authority. Imported/embed main() calls keep
  // their explicit host options and have no config, command, or filesystem side effects.
  if (directExecution && Object.keys(hostOptions).length === 0 && !fastPath && rawArgv[0] !== 'blackbox') {
    const { loadDirectOperatorHost } = await import('./security/blackbox/operatorCli.js');
    const operator = loadDirectOperatorHost({ globalDir: GLOBAL_DIR, cwd: process.cwd(), argv: rawArgv });
    if (operator) {
      host.blackboxProvisioning = operator.options;
      host.blackboxDelivery = operator.delivery;
      host.closeBlackbox = operator.close;
    }
  }
  await runWithTerminalBlackboxCleanup(host, () => runTerminalMain(host));
}

async function runTerminalMain(host: TerminalConductorHost): Promise<void> {
  if (host.blackbox && host.blackboxProvisioning) {
    throw new Error('Configure exactly one of blackbox or blackboxProvisioning; ambiguous hardened authority is refused.');
  }
  const rawArgv = process.argv.slice(2);
  // Fast-path bare --version / --help BEFORE touching ~/.shadow layout or dynamic config repair.
  if (rawArgv.length === 1 && (rawArgv[0] === '--version' || rawArgv[0] === '-v')) {
    stdout.write(`shadow ${VERSION}\n`);
    return;
  }
  if (rawArgv.length === 1 && (rawArgv[0] === '--help' || rawArgv[0] === '-h')) {
    stdout.write(helpText() + '\n');
    return;
  }
  const adminSubcommands = new Set<string>([...CLI_SUBCOMMANDS, 'plugins', 'harnesses', 'blackbox'].filter((s) => s !== 'resume'));
  if (automation && process.argv[2] && adminSubcommands.has(process.argv[2])) {
    throw new Error('machine output supports task/piped runs and resume, not administrative subcommands');
  }
  if (directExecution && rawArgv[0] === 'blackbox') {
    const { runBlackboxOperatorCli } = await import('./security/blackbox/operatorCli.js');
    process.exitCode = await runBlackboxOperatorCli({ globalDir: GLOBAL_DIR, argv: rawArgv.slice(1) });
    return;
  }
  // A drafting process has no project bootstrap, preset repair or update chores.
  if (rawArgv[0] === 'acp' && rawArgv.includes('--flake')) {
    const { runAcp } = await import('./acp/cli.js');
    await runAcp(rawArgv.slice(1));
    return;
  }
  ensureShadowLayout();
  // Self-heal local presets whose label is a bare HuggingFace snapshot hash (added before
  // deriveLocalName understood model FOLDERS). Cosmetic-only and best-effort: it renames the
  // label the `/model` picker shows, never the wire model an MLX server hot-loads.
  try {
    const { repairLocalLabels } = await import('./local/garage.js');
    const g = loadGlobalConfig();
    if (Array.isArray(g.models) && g.models.length > 0) {
      const fixed = repairLocalLabels(g.models as ModelEntry[]);
      if (fixed.renamed.length > 0) saveGlobalConfig({ models: fixed.models });
    }
  } catch {
    /* never block startup on a cosmetic migration */
  }
  // Windows self-update renames the prior exe to shadow.exe.old (a running exe can
  // only be renamed, not deleted) — clean it up best-effort on the next launch.
  if (process.platform === 'win32') {
    try {
      unlinkSync(process.execPath + '.old');
    } catch {
      /* absent, or a prior shadow still running — ignore */
    }
  }
  let argv = process.argv.slice(2);
  let resumeSessionPath: string | undefined;
  let trustLegacyResume = false;

  if (argv[0] === 'login') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write('usage: shadow login [status|chatgpt [profile-id] [--no-open]|claude|logout <profile-id>|import [codex|grok|all]]\n');
      return;
    }
    await runLogin(argv.slice(1));
    return;
  }
  if (argv[0] === 'resume') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.resume + '\n');
      return;
    }
    const rest: string[] = [];
    let fromClaude = false;
    let resumeQuery: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--session' && argv[i + 1]) {
        resumeQuery = argv[++i]!;
      } else if (a === '--from-claude') {
        fromClaude = true;
      } else if (a === '--trust-legacy') {
        trustLegacyResume = true;
      } else if (!a.startsWith('-') && (i === 1 || argv[i - 1] === '--trust-legacy')) {
        resumeQuery = a;
      } else {
        rest.push(a);
      }
    }
    if (fromClaude) {
      await runFromClaudeImport(resolve(process.cwd()));
    }
    if (resumeQuery) {
      const matches = resolveSessionMatches(listResumableSessions(resolve(process.cwd())), resumeQuery);
      if (matches.length > 1) {
        process.stderr.write(`Multiple sessions match "${resumeQuery}". Use a session ID, or /resume ${resumeQuery} for the picker:\n${matches.map((match) => `  ${match.id}  ${match.title}`).join('\n')}\n`);
        process.exit(1);
      }
      resumeSessionPath = matches[0]?.path ?? resolve(process.cwd(), resumeQuery);
    }
    if (!resumeSessionPath) {
      const sessions = listResumableSessions(resolve(process.cwd()));
      resumeSessionPath = sessions[0]?.path;
    }
    if (!resumeSessionPath) {
      process.stderr.write('No resumable session found. Pass --session <path>.\n');
      process.exit(1);
    }
    if (trustLegacyResume) {
      if (!resumeQuery) {
        process.stderr.write('--trust-legacy requires an explicit session id or --session <path>; it never trusts the newest log implicitly.\n');
        process.exit(1);
      }
      try {
        trustLegacySession(resumeSessionPath);
        stdout.write(
          `Trusted one legacy session: ${SessionLog.sessionIdFromPath(resumeSessionPath)}. ` +
            'The owner-only receipt is bound to this absolute path and exact file content.\n',
        );
      } catch (error) {
        process.stderr.write(`Cannot trust legacy session: ${(error as Error).message}\n`);
        process.exit(1);
      }
    }
    argv = rest;
  }

  if (argv[0] === 'onboard') {
    const { runOnboarding } = await import('./onboard/command.js');
    if (!(await runOnboarding(argv.slice(1), (s) => stdout.write(s)))) process.exitCode = 1;
    return;
  }
  if (argv[0] === 'web') {
    const { runWeb, parseWebArgs, WEB_USAGE } = await import('./web/cli.js');
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write(WEB_USAGE + '\n');
      return;
    }
    const { port, open } = parseWebArgs(argv.slice(1));
    await runWeb({ write: (s) => stdout.write(s), port, open });
    return;
  }
  if (argv[0] === 'acp') {
    // ACP (Agent Client Protocol) agent for editors — JSON-RPC 2.0 over stdio. RPC owns
    // stdout; everything else goes to stderr (see src/acp/cli.ts).
    const { runAcp } = await import('./acp/cli.js');
    await runAcp(argv.slice(1));
    return;
  }
  if (argv[0] === 'update') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.update + '\n');
      return;
    }
    if (argv.includes('--offline')) {
      process.stderr.write('offline mode: updates require network access; no update was attempted.\n');
      process.exitCode = 1;
      return;
    }
    await runUpdate();
    return;
  }
  if (argv[0] === 'export') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.export + '\n');
      return;
    }
    await runExport(argv.slice(1), process.cwd());
    return;
  }
  if (argv[0] === 'corpus') {
    const { runCorpus } = await import('./cli/corpus.js');
    await runCorpus(argv.slice(1), process.cwd());
    return;
  }
  if (argv[0] === 'mcp') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.mcp + '\n');
      return;
    }
    runMcp(argv.slice(1));
    return;
  }
  if (argv[0] === 'local') {
    await runLocal(argv.slice(1));
    return;
  }
  if (argv[0] === 'model') {
    process.exitCode = await runModelCommand(argv.slice(1), process.cwd(), runDoctorModel);
    return;
  }
  if (argv[0] === 'completion') {
    process.exitCode = runCompletionCommand(argv.slice(1));
    return;
  }
  if (argv[0] === 'config') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.config + '\n');
      return;
    }
    runConfigCommand(argv.slice(1));
    return;
  }
  if (argv[0] === 'doctor') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.doctor + '\n');
      return;
    }
    if (argv[1] === 'model') {
      await runDoctorModel(argv[2], process.cwd());
      return;
    }
    if (argv[1] === 'privacy' || argv.includes('--privacy')) {
      // Prove the active config's privacy posture. Makes NO network calls and NO vault-unlock
      // attempt — base-URL resolution reads the credential store only as it already sits (already
      // unlocked, legacy plaintext file, or not at all); it never prompts. `--offline` shows the
      // offline posture.
      const cfg = loadConfig(process.cwd(), {});
      // Name the endpoint a real session would talk to, not the raw config keys: recall the /model
      // pick exactly like main() below, then fold the candidate through resolveBaseUrl (explicit >
      // ANTHROPIC/OPENAI_BASE_URL > credential store — the same fold bootstrap applies before every
      // request). Without it, a baseUrl supplied by the env or the credential store made the header,
      // the egress line, and the "prompts go to" warning name a host this machine never talks to.
      const {
        buildPrivacyReport,
        gatherPrivacyEnv,
        formatPrivacyReport,
        effectiveSessionEndpoint,
      } = await import('./doctor/privacy.js');
      const view = cfg as unknown as PrivacyConfigView;
      const endpoint = effectiveSessionEndpoint(view, {
        envModel: process.env.SHADOW_MODEL,
        envProvider: process.env.SHADOW_PROVIDER,
        envBaseUrl: process.env.SHADOW_BASE_URL,
      });
      const report = buildPrivacyReport(
        { ...view, provider: endpoint.provider, model: endpoint.model, baseUrl: endpoint.baseUrl, connection: endpoint.connection },
        gatherPrivacyEnv(argv.includes('--offline')),
      );
      // P3-08: the zero-telemetry claim backed by its RUNTIME receipt — aggregate the egress journal
      // from disk (pure local read) + surface quarantine policy state, so the report never reads
      // cleaner than reality.
      const { readEgressLogAggregate, egressLogPath } = await import('./safety/egress.js');
      const rows = await readEgressLogAggregate();
      const denied = rows.reduce((n, r) => n + r.denied, 0);
      const flagged = rows.reduce((n, r) => n + r.flagged, 0);
      const eg = cfg.egress ?? { mode: 'observe', allow: [] };
      report.receipt = [
        rows.length
          ? `${rows.length} host${rows.length === 1 ? '' : 's'} journaled — current journal + one kept rotation (${denied} denied, ${flagged} flagged ⚑ outside allowlist) — full table: shadow egress`
          : 'no egress journaled yet — the table appears after the first outbound request',
        `quarantine: mode=${eg.mode}${eg.mode === 'observe' ? ' (flags, does not block)' : ' (blocks)'}; allowlist: ${eg.allow.length} user entr${eg.allow.length === 1 ? 'y' : 'ies'} (duckduckgo defaults always included)${eg.allow.length ? '' : ' — set "egress": {"allow": [...]} in ~/.shadow/config.json'}`,
        `journal: ${egressLogPath()} (local file, 0600 — never leaves this machine)`,
      ];
      stdout.write(formatPrivacyReport(report, stdout.isTTY) + '\n');
      return;
    }
    const { runDoctor, formatDoctorReport } = await import('./doctor.js');
    const report = runDoctor(process.cwd());
    stdout.write(formatDoctorReport(report, VERSION) + '\n');
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (argv[0] === 'egress') {
    if (wantsHelp(argv.slice(1))) {
      stdout.write(SUBCOMMAND_USAGE.egress + '\n');
      return;
    }
    // The runtime receipt: aggregate ~/.shadow/egress.log from DISK so this works in a fresh
    // process, independent of whatever session recorded it (P2-01 acceptance criterion).
    const { readEgressLogAggregate, formatEgressReport, egressLogPath } = await import('./safety/egress.js');
    const rows = await readEgressLogAggregate();
    stdout.write(formatEgressReport(rows, egressLogPath()) + '\n');
    return;
  }
  if (argv[0] === 'plugin' || argv[0] === 'plugins') {
    await runPlugin(argv.slice(1), argv.includes('--offline'));
    return;
  }
  if (argv[0] === 'skills') {
    await runSkillsCommand(argv.slice(1), argv.includes('--offline'));
    return;
  }
  if (argv[0] === 'harness' || argv[0] === 'harnesses') {
    runHarnessCommand(argv.slice(1));
    return;
  }
  const flags = parseArgs(argv);
  if (flags.help) {
    if (automation) { automation.information(helpText()); process.exitCode = automation.finish(); return; }
    stdout.write(helpText() + '\n');
    return;
  }
  if (flags.version) {
    if (automation) { automation.information(`shadow ${VERSION}`); process.exitCode = automation.finish(); return; }
    stdout.write(`shadow ${VERSION}\n`);
    return;
  }
  if ((automation || flags.ephemeral) && !flags.task && process.stdin.isTTY) {
    throw new Error('machine output and --ephemeral require --task or piped input');
  }
  if (flags.ephemeral && (flags.repl || flags.web || flags.screenReader)) {
    throw new Error('--ephemeral is available for one-shot tasks and piped input, not interactive sessions');
  }
  const outputSchema = flags.outputSchema ? loadOutputSchema(resolve(flags.outputSchema)) : undefined;
  automation?.configure({ schema: outputSchema, ephemeral: flags.ephemeral });

  // Capture the pipe before starting provider/MCP resources. An asynchronous read keeps
  // cancellation responsive even when a producer holds stdin open without sending EOF.
  let pipedStdin: string | null = null;
  if (!process.stdin.isTTY && !flags.task) {
    const inputAbort = new AbortController();
    const interruptInput = () => { automation?.cancel('SIGINT'); process.exitCode = 130; inputAbort.abort(); };
    const terminateInput = () => { automation?.cancel('SIGTERM'); process.exitCode = 143; inputAbort.abort(); };
    process.on('SIGINT', interruptInput);
    process.on('SIGTERM', terminateInput);
    try { pipedStdin = await readTaskInput(process.stdin, inputAbort.signal); }
    finally { process.removeListener('SIGINT', interruptInput); process.removeListener('SIGTERM', terminateInput); }
    if (automation && !pipedStdin.trim()) throw new Error('piped task is empty');
  }

  const cwd = process.cwd();
  // ── Unrestricted mode (filesystem jail + OS sandbox dropped) ────────────────
  // A run is "unrestricted" when any of:
  //   • --yolo (and aliases --nuke / --dangerously-skip-permissions), OR
  //   • full autonomy (autonomy=full — "full auto"), OR
  //   • the internal dev build (buildProfile DEV_UNRESTRICTED=true) unless SHADOW_GUARDRAILS=on.
  // The sterile public build sets DEV_UNRESTRICTED=false, so there guardrails are ON by default
  // and only --yolo or full-auto remove them. `unrestricted` is resolved BELOW (after config load)
  // because it depends on the effective autonomy, which may come from the saved config default —
  // not just the --autonomy flag.

  const overrides: Record<string, unknown> = {
    provider: flags.provider,
    model: flags.model,
    // `--base-url` is a trusted one-run endpoint selection and must participate in the
    // pre-onboarding config view. Bootstrap also receives the raw flag so it can preserve
    // endpoint-bound credential checks (for example, subscription connections cannot be
    // redirected), but omitting it here made a fresh self-hosted launch look unconfigured.
    baseUrl: flags.baseUrl,
    autonomy: flags.autonomy,
    logLevel: flags.logLevel,
    dryRun: flags.dryRun,
    systemPromptPath: flags.system,
    effort: flags.effort,
    fastMode: flags.fast,
    additionalDirectories: flags.addDir,
    maxOutputTokens: flags.maxOutputTokens,
    maxIterations: flags.maxIterations,
    contextBudget: flags.contextBudget,
    harnesses: flags.harnesses,
  };
  if (flags.longHorizon) {
    if (flags.maxIterations == null) overrides.maxIterations = 0;
    overrides.subagentWallClockMinutes = 360;
    if (flags.maxWallSec == null) overrides.budget = { backstopWallClockSec: 0 };
  }
  if (flags.maxWallSec != null) {
    overrides.budget = flags.maxWallSec === 0 ? { backstopWallClockSec: 0 } : { maxWallClockSec: flags.maxWallSec };
  }
  // `flags.profile` falls back to SHADOW_PROFILE inside loadConfig (P2-11 named profiles).
  let cfg = loadConfig(cwd, overrides, flags.profile);

  // Default to the last model picked via `/model`, unless the user explicitly
  // chose one this run (--model / SHADOW_MODEL or any explicit endpoint override always win),
  // an active profile declares a model (P2-11: the profile switch must stay atomic — a stale
  // lastModel recall must not
  // silently win the model key back from the profile), or the saved label no longer matches
  // a configured entry (ignore it gracefully).
  const lastPicked =
    !flags.model &&
    !flags.provider &&
    !flags.baseUrl &&
    !process.env.SHADOW_MODEL &&
    !process.env.SHADOW_PROVIDER &&
    !process.env.SHADOW_BASE_URL &&
    cfg.profile?.model == null &&
    cfg.lastModel
      ? findRememberedModelPreset(cfg)
      : undefined;
  if (lastPicked) {
    cfg = {
      ...cfg,
      provider: lastPicked.provider,
      model: lastPicked.model,
      baseUrl: lastPicked.baseUrl,
      // Scope the top-level marker to the direct top-level target. A remembered cloud preset
      // must not inherit `selfHosted: true` from a different endpoint.
      selfHosted: lastPicked.selfHosted,
      connection: lastPicked.connection,
    };
  }

  // Resolve billing identity before touching the API vault. A subscription session must not
  // stall on an unrelated encrypted API key; API selections still unlock before resolution.
  if (!resolveActiveModelPreset(cfg, { lastPicked })?.connection) {
    const vaultOk = await ensureVaultReady((line) => stdout.write(line));
    if (!vaultOk) {
      process.stderr.write('Could not unlock your credential vault. Set SHADOW_VAULT_PASSWORD or re-run to retry.\n');
      process.exit(1);
    }
  }

  const log = new Logger(cfg.logLevel);
  if (flags.reducedMotion) cfg.reducedMotion = true;

  // First run with no provider configured → guide the user through setup.
  if (needsOnboarding(cfg, lastPicked)) {
    // T2 Phase 2 — first-run hint: an empty config.json means no one knows which knobs exist
    // (that's the Windows "blank config" report). One line on stderr; disappears once
    // `shadow config init` seeds defaults.
    if (globalConfigLooksEmpty(configPath())) process.stderr.write(FIRST_RUN_HINT + '\n');
    // 1.1 — the decision is a pure function (unit-tested): only a GENUINELY interactive first
    // run gets the wizard; one-shot (--task), --repl, and piped/redirected runs keep the
    // stderr hint + exit path so scripts see machine-readable output, never a prompt.
    if (!shouldAutoOnboard({
      configured: false,
      stdinIsTTY: !!process.stdin.isTTY,
      stdoutIsTTY: !!process.stdout.isTTY,
      taskMode: !!flags.task,
      replMode: !!flags.repl || !!flags.screenReader,
    })) {
      process.stderr.write(NO_PROVIDER_HINT + '\n');
      process.exit(1);
    }
    const { runOnboarding } = await import('./onboard/command.js');
    const ok = await runOnboarding([], (s) => stdout.write(s));
    if (!ok) {
      // A cancelled wizard used to die silently with exit 0 — indistinguishable from success.
      process.stderr.write(NO_PROVIDER_HINT + '\n');
      process.exit(1);
    }
    cfg = loadConfig(cwd, overrides, flags.profile); // pick up the freshly-saved provider/model/credentials
  }

  // Resolve unrestricted now that cfg.autonomy is final (from --autonomy OR the saved config
  // default). Full autonomy drops the filesystem jail + OS sandbox, just like --yolo; the dev
  // build is always unrestricted unless SHADOW_GUARDRAILS=on. NOTE: the catastrophic-command
  // denylist is a SEPARATE guard — it stays active under full-auto and is disabled only by --yolo.
  const unrestricted = resolveUnrestricted({
    yolo: flags.yolo,
    autonomy: cfg.autonomy,
    guardrailsForced: process.env.SHADOW_GUARDRAILS === 'on',
  });
  if (flags.noSandbox || unrestricted) cfg = { ...cfg, sandbox: 'off' };

  // P3-04 — the unconfined state must be IMPOSSIBLE TO MISS: a loud banner at startup whenever
  // the sandbox was requested but this host has no tool to enforce it (the failure policy then
  // decides what the approval gate does about it — see sandboxFailurePolicy). Printed before any
  // UI starts so both the TUI and headless paths show it.
  {
    const banner = unconfinedBanner(cfg.sandbox, cfg.sandboxFailurePolicy);
    if (banner) process.stderr.write(`${banner}\n`);
  }

  const workspaceRoot = resolve(cwd, flags.workspace ?? '.');
  // Extra granted roots (config additionalDirectories / --add-dir), absolute + de-duped.
  // These widen BOTH the file-tool jail and the run_shell sandbox so an approved write
  // outside the workspace actually lands, instead of being blocked by the boundary.
  const additionalRoots = [...new Set((cfg.additionalDirectories ?? []).map((d) => resolve(cwd, d)))].filter(
    (d) => d !== workspaceRoot,
  );
  // Unrestricted (dev default, or --yolo): grant the filesystem root so the file-tool jail
  // confines nothing (the OS sandbox is dropped above). OS permissions still apply — writing
  // under / still needs root, so an absolute path like /pictures fails as EACCES, not a jail error.
  if (unrestricted) {
    const fsRoot = parse(workspaceRoot).root || '/';
    if (!additionalRoots.includes(fsRoot)) additionalRoots.push(fsRoot);
  }
  const activeStyle = flags.style ?? cfg.lastStyle;
  if (flags.style) saveGlobalConfig({ lastStyle: activeStyle });
  if (flags.planMode) saveGlobalConfig({ planMode: true });
  const session = await createAgentSession({
    cfg,
    flags,
    installDir: INSTALL_DIR,
    cwd,
    workspaceRoot,
    additionalRoots,
    activeStyle,
    unrestricted,
    lastPicked,
    resumeSessionPath,
    deferredHarnessTools: CLI_LATE_NATIVE_HARNESS_TOOLS,
    write: (s) => stdout.write(s),
    fail: (message) => {
      process.stderr.write(message);
      process.exit(1);
    },
    // The gguf/MLX launch stays here: it offers an interactive `brew install` and its helpers
    // (ensureLlamaServer, findMlxServer) have call sites elsewhere in this file.
    launchLocalServer: async (activeModelEntry, offline) => {
      if (!isLocalServedEntry(activeModelEntry)) return null;
      // Session pre-flight: on an interactive TTY, a missing llama-server gets the one-keypress
      // brew offer HERE — previously only `local add`/`local test`/`doctor model` offered it, and a
      // fresh user launching `shadow` with a gguf active hit a raw spawn error instead.
      // Guards (reviewed): never in --task runs (they are non-interactive by design, even under a
      // PTY wrapper); never when the entry names its OWN binary or $SHADOW_LLAMA_SERVER is set
      // (PATH lookup would false-nag); never when a server is ALREADY answering on the entry's
      // port (nothing to install for).
      if (
        !flags.task &&
        process.stdin.isTTY &&
        process.stdout.isTTY &&
        activeModelEntry!.gguf &&
        !activeModelEntry!.ggufServer &&
        !process.env.SHADOW_LLAMA_SERVER &&
        !(await ggufServerUp(activeModelEntry!))
      ) {
        await ensureLlamaServer(process.stdout as NodeJS.WriteStream);
      }
      if (activeModelEntry?.mlx && !findMlxServer() && !(await ggufServerUp(activeModelEntry))) {
        process.stderr.write(lc.yellow('  ⚠ ' + MLX_INSTALL_HINT.split('\n').join('\n    ')) + '\n');
      }
      try {
        const r = await ensureLocalServer(activeModelEntry!, (m) => console.error(`  ${m}`), { offline });
        return {
          provider: 'openai',
          baseUrl: r.baseUrl,
          apiKey: activeModelEntry!.apiKey ?? 'sk-local',
          ctxWindow:
            (await detectServerContextWindow(r.baseUrl)) ??
            configuredContextWindow(activeModelEntry!) ??
            32_768,
        };
      } catch (e) {
        console.error(`local model failed: ${(e as Error).message}`);
        process.exit(1);
      }
    },
  });

  // Bind harness-aware snapshots outside the workspace before this session can write one. Agent
  // file tools cannot rewrite this owner-only receipt under the normal workspace jail.
  if (session.sessionLog.persistent) recordSessionHarnessBinding(session.sessionLog.path, session.harnessState);

  // Destructured so the rest of main() reads exactly as it did before the extraction.
  cfg = session.cfg;
  const { provider, registry, bg, watchers, memory, todoList, planMode, mission, wakeup, skills, sessionLog, offline, context } =
    session;
  const fullSystemForStyle = session.systemForStyle;
  const fullSystem = session.system;
  void memory;
  void skills;

  // P2-11 (/fork): the transcript target is swappable at runtime — /fork replaces the live log
  // with the fork's. Every writer that outlives a single turn (the bus→recordEvent subscriber
  // below, the sub-agent loop-deps factory, the wakeup rate-limit recorder) MUST read through
  // this holder rather than capture the bootstrap-scope `sessionLog`, otherwise post-fork turns
  // would keep appending events to the SOURCE transcript. The holder is passed to the TUI as
  // `sessionLogBox` and /fork re-points it, so one rebind fixes every long-lived writer at once.
  const sessionLogBox = { current: sessionLog };

  const bus = new EventBus();
  const workCenter = new WorkCenter();
  workCenter.subscribe(bus);
  // Watchers are durable, so the Work Center projects them at read time instead of mirroring them;
  // this is what makes a watcher armed in a previous session still visible now.
  workCenter.attachWatchers(watchers);
  workCenter.restore(resumeSessionPath ? readSessionState(resumeSessionPath).workCenter ?? null : readLatestWorkCenterSnapshot(sessionLog.path));
  workCenter.syncTodos(todoList.snapshot());
  // Keep WorkCenter in its dedicated `.work.json` sidecar (not duplicated inside every JSONL
  // context_snapshot line, which previously embedded ~766 KB per snapshot and triggered 2 MB full
  // dumps every few tool calls). resumeSession hydrates WorkCenter from `.work.json` automatically.
  const stateOwners = { mission, planMode, todoList, harness: session.harnessState };
  sessionLog.bindSessionState(context, () => captureSessionState(stateOwners));
  // Coalesce synchronous restore/update notifications into one coherent state. Mutations remain
  // journal data only: loading this bundle never restarts tools or background workers.
  let controlSnapshotQueued = false;
  const persistControls = () => {
    if (controlSnapshotQueued) return;
    controlSnapshotQueued = true;
    queueMicrotask(() => {
      controlSnapshotQueued = false;
      const target = sessionLogBox.current;
      target.bindSessionState(context, () => captureSessionState(stateOwners));
      target.recordSnapshot(context, target.lastSnapshotTurn ?? 0);
    });
  };
  mission.onUpdate(persistControls);
  planMode.onUpdate(persistControls);
  todoList.onUpdate(persistControls);
  bg.attachWorkCenter(workCenter);
  // Coalesce bursts (streaming shell output/tool events) into bounded durable `.work.json` sidecars.
  // Do NOT call persistControls() here — WorkCenter persists to `.work.json`, not the JSONL log.
  const workSnapshotWrites = new Map<SessionLog, { snapshot: ReturnType<WorkCenter['snapshot']>; timer?: ReturnType<typeof setTimeout> }>();
  workCenter.onUpdate((snapshot) => {
    const target = sessionLogBox.current;
    const state = workSnapshotWrites.get(target) ?? { snapshot };
    state.snapshot = snapshot;
    workSnapshotWrites.set(target, state);
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      recordWorkCenterSnapshot(target, state.snapshot);
      workSnapshotWrites.delete(target);
    }, 250);
    state.timer.unref?.();
  });
  // A resumed run writes into a fresh SessionLog. Seed its sidecar immediately so an otherwise
  // idle resume still carries the completed Work Center history into the new lineage.
  if (resumeSessionPath) {
    recordWorkCenterSnapshot(sessionLog, workCenter.snapshot());
    sessionLog.recordSnapshot(context, 0);
    sessionLog.record({ kind: 'resumed_from', sessionId: SessionLog.sessionIdFromPath(resumeSessionPath), path: resumeSessionPath });
  }
  // recordEvent drops the per-token stream deltas (text/thinking/shell_output) that used to
  // trigger a redact+stringify+write on EVERY token; the committed assistant_done/reasoning_done
  // events carry the same text for resume/replay (P1B-06).
  bus.on((e) => sessionLogBox.current.recordEvent(e));

  // P1A-10: warn once at startup when the active model's reasoning-replay contract is
  // alias-ambiguous — a self-hosted endpoint whose id carries no known reasoning marker and that
  // has no capability override. Pointing at the pre-set override (capabilities block) resolves it.
  const aliasReasoningWarning = assessReasoningReplayAlias(
    session.activeModelEntry?.model ?? cfg.model,
    {
      selfHosted: session.startSelfHosted,
      capabilities: session.activeModelEntry?.capabilities,
    },
  );
  if (aliasReasoningWarning) {
    bus.emit({ type: 'finding', severity: 'warn', title: 'Alias-safe reasoning replay', body: aliasReasoningWarning });
  }

  // Hoisted above the --web mirror below: its model()/autonomy() getters close over these live
  // bindings, and a GET /api/sessions can call them while main() is still awaiting MCP startup
  // (openBrowser fires first) — a TDZ ReferenceError otherwise. Reassignments stay at their
  // original sites (autonomy: raiseAutonomy at the "always" approval; model: onModelSwitch).
  let autonomy: AutonomyLevel = (flags.yolo ?? false) ? 'full' : cfg.autonomy;
  let activeAgentModel = cfg.model; // re-pointed at the session's WIRE model once built (below)

  // --web: mirror this session to a loopback browser console. The bus is already
  // multi-subscriber, so this is additive — the TUI/headless renderer still gets every event
  // and the loop is unaware. Strictly READ-ONLY: approvals are still answered in the
  // terminal, so there is no window where a browser can drive a privileged session without
  // an approval gate. Attached here, before the plan_mode emit below, so the mirror does not
  // miss the initial snapshot.
  let webMirror: { url: string; close: () => Promise<void> } | null = null;
  // Shared box the TUI populates at mount (runTui.setAbortGetter, below) with a getter for its live
  // turn controller. Created here — before startWebServer — so the mirror's getAbort can close over
  // it; until the TUI mounts it returns null (no turn is running yet anyway). This is what lets the
  // browser interrupt the terminal's turn (canInterrupt) without being able to drive it.
  const cliAbort: { get: () => AbortController | null } = { get: () => null };
  if (flags.web) {
    try {
      const { startWebServer } = await import('./web/server.js');
      const handle = await startWebServer({
        bus,
        port: flags.webPort,
        // Pass the workspace so the mirror reports the right path under `--workspace sub/`
        // (it was defaulting to process.cwd()). The reserved session bypasses the allowlist —
        // this is the user's own terminal, in a directory they chose.
        workspaceRoot,
        // A live TERMINAL mirror: model/autonomy are read live (they track /model and the
        // always-approval); getAbort exposes the terminal's turn controller so the browser can
        // interrupt (but not prompt — canPrompt stays false).
        mirror: {
          model: () => activeAgentModel,
          autonomy: () => autonomy,
          getAbort: () => cliAbort.get(),
        },
      });
      webMirror = handle;
      stdout.write(`\nMirroring this session at ${handle.url}\n`);
      stdout.write('Read-only: approvals are answered here in the terminal.\n\n');
      const { openBrowser } = await import('./web/browser.js');
      openBrowser(handle.url);
    } catch (e) {
      // A mirror that fails to start must never take the agent run down with it.
      stdout.write(`\nCould not start the web mirror: ${e instanceof Error ? e.message : String(e)}\n\n`);
    }
  }

  // A todo_write call updates the list → emit a `todo` event the TUI renders.
  todoList.onUpdate((items) => bus.emit({ type: 'todo', items }));
  planMode.onUpdate((plan) => bus.emit({ type: 'plan_mode', plan }));
  bus.emit({ type: 'plan_mode', plan: planMode.snapshot() });
  // /goal mission state → `mission` events. The bus→recordEvent subscriber journals each
  // one, so resume (readMissionSnapshot) and the web/TUI HUDs all read the same stream.
  mission.onUpdate((m) => bus.emit({ type: 'mission', mission: m }));
  bus.emit({ type: 'mission', mission: mission.snapshot() });

  // --yolo / --nuke / --dangerously-skip-permissions: bypass ALL gating.
  const yolo = flags.yolo ?? false;
  // --yolo is the canonical "turn off all guardrails + sandbox" flag.
  // It forces full autonomy, auto-approve, denylist bypass, fs root grant, and OS sandbox off.
  if (yolo) {
    flags.noSandbox = true; // ensure sandbox explicitly off
  }
  // `autonomy` (mutable — the REPL's "always" approval raises it across turns) is declared above,
  // hoisted over the --web mirror so its live getter is TDZ-safe.

  // M2: catastrophic-command guard. Forces confirmation for denylisted shell
  // commands regardless of autonomy level (even at `full`). Disabled under --yolo.
  const denylist = makeDenylist(cfg.denylistExtra);
  const forceConfirm = yolo
    ? undefined
    : (call: ToolCall): string | null => {
        if (call.name !== 'run_shell') return null;
        const input = call.input as { command?: unknown } | undefined;
        const command = typeof input?.command === 'string' ? input.command : '';
        const why = denylist(command);
        return why ? `denylisted: ${why}` : null;
      };

  if (yolo) {
    stdout.write(
      '\x1b[1;33m⚠  YOLO mode: all permission checks disabled (autonomy=full, auto-approve ' +
        'everything, denylist off). The agent will run anything without asking.\x1b[0m\n',
    );
  } else if (unrestricted && !DEV_UNRESTRICTED) {
    // Full autonomy dropped the jail + sandbox on a guardrails-on (sterile) build — say so,
    // since it's otherwise silent. (The denylist + gates per autonomy still apply.)
    stdout.write(
      '\x1b[1;33m⚠  Full autonomy: filesystem jail + OS sandbox disabled (writes can leave the ' +
        'workspace). Catastrophic-command denylist still active.\x1b[0m\n',
    );
  }

  // Only emit the structured "ready" line when output is piped/redirected (logs, CI).
  // In an interactive terminal it's just noise above the banner, which already shows this.
  if (!process.stdout.isTTY) {
    // Log the WIRE model (what the endpoint is actually asked for), not the preset identity. For an
  // `autoModel` entry those differ, and a log line naming the stale preset id sends anyone reading
  // it to debug the wrong model.
  log.info('shadow ready', { provider: cfg.provider, model: session.wireModel, autonomy });
  }


  // Deliver bg agent (and future) task results + record launches for snapshot/recovery to the *main* context (not throwaway sub ctxs).
  // 11.6.0: also WAKE on completion. Buffered notifications used to sit unread until the next
  // human turn — an idle session never picked up a finished (or ceiling-truncated 'partial')
  // sub-agent. The seam coalesces a batch to one wake and routes through wakeup.tryFire so the
  // F04-09 rate ceiling + onRateLimited visibility below apply; a dropped wake leaves the buffer
  // intact (hosts drain only at turn start). The wake line is short and synthetic — the drained
  // buffer carries the real content. The web host has no attach site; web wake is out of scope.
  const pendingNotifications = attachBgAgentDelivery(bus, context, () =>
    wakeup.tryFire(
      { id: 'bg-task-wake', delaySec: 0, reason: 'background task', task: 'pick up the task notification(s) and continue', at: Date.now() },
      // Lazy on purpose: wakeupHandler.fire is installed by the host (app/tui/headless) further
      // down; notifications only arrive once a turn is running, so it is always set by then.
      (task, reason) => wakeupHandler.fire(task, reason),
    ),
    { workspaceRoot, sessionId: SessionLog.sessionIdFromPath(sessionLogBox.current.path), sessionLog: sessionLogBox.current,
      getSession: () => ({ sessionId: SessionLog.sessionIdFromPath(sessionLogBox.current.path), sessionLog: sessionLogBox.current }) },
  );

  // Offline mode: skip MCP servers entirely — they are outbound connectors (another egress
  // vector), so an offline session keeps nothing but the local model.
  const mcpClients: Array<{ stop(): void }> = [];
  const mcpManager = offline ? undefined : createMcpManager({ registry, workspaceRoot,
    jail: { additionalRoots, enabled: (cfg.sandbox ?? 'auto') !== 'off', failurePolicy: cfg.sandboxFailurePolicy ?? 'auto' },
    onCallStart: (event) => bus.emit({ type: 'mcp_call', ...event }),
    onCallEnd: (event) => bus.emit({ type: 'mcp_call', ...event }),
    onProgress: (event) => bus.emit({ type: 'mcp_progress', ...event }),
  });
  if (mcpManager) mcpClients.push({ stop: () => mcpManager.stopAll() });
  let mcpSettled: Promise<void> | undefined;
  if (offline) {
    const mcpCount = Object.keys(cfg.mcpServers ?? {}).length;
    if (mcpCount > 0) stdout.write(lc.gray(`Offline: skipping ${mcpCount} MCP server(s).`) + '\n');
  } else if (Object.keys(cfg.mcpServers ?? {}).length > 0) {
    // F06-09: first paint is NOT gated on MCP connects. The loop resolves tools by NAME at call
    // time (registry.get) and re-exports schemas every turn, so a server that registers late is
    // merely "not there yet" for the first moments — never an error. Clients are tracked from
    // CONSTRUCTION (onClient) so the exit handler below kills in-flight children too. Headless
    // runs still await the settle before the first turn (a one-shot task gets its full toolbox);
    // only the interactive TUI starts painting immediately.
    // P3-08 Phase 3: stdio children get the OS jail (network off unless a server is granted
    // `network: true`); the session's sandbox request state decides whether the jail is armed.
    const connecting = Promise.all(Object.entries(cfg.mcpServers).map(([name, config]) => mcpManager!.reconnect(name, config)));
    mcpSettled = connecting.then(
      () => undefined,
      () => undefined, // per-server failures are warned by registerMcpServers itself
    );
  }

  // Shutdown cleanup: DETACH background shells so they outlive us, stop stdio MCP children and
  // gguf/LSP servers (infrastructure we own and must not leak).
  //
  // Background shells are user WORK, not orphans: each is spawned `detached: true` as its own
  // process-group leader precisely so it can survive the turn. SIGKILLing them here converted every
  // detached shell into turn-scoped work and is why a long download died mid-progress at 35/84 with
  // no traceback and no error line — no `nohup`/`setsid`/separate terminal could survive it, because
  // the killer was this process. They are unref'd instead, and remain reachable with `shadow`'s
  // bash_output/kill_shell within the session, or by pid afterwards.
  //
  // MCP/LSP/gguf children stay in this list: those really are infrastructure with no owner left.
  let coreCleanedUp = false;
  const shutdownCore = (): void => {
    if (coreCleanedUp) return;
    coreCleanedUp = true;
    try {
      bg.releaseForExit();
    } catch {
      /* best effort — leaving a shell alive is the desired outcome anyway */
    }
    for (const c of mcpClients) {
      try {
        c.stop();
      } catch {
        /* best effort */
      }
    }
    try {
      stopLspServices(); // plan 3.1 — LSP children are unref'd; stop them so none outlive us
    } catch {
      /* best effort */
    }
  };
  process.on('exit', () => {
    shutdownCore();
    // The final worker event can arrive inside the 250 ms coalescing window. Flush the complete
    // data bundle synchronously at exit so a completed worker does not reappear as interrupted.
    for (const [target, pending] of workSnapshotWrites) {
      if (pending.timer) clearTimeout(pending.timer);
      recordWorkCenterSnapshot(target, pending.snapshot);
    }
    workSnapshotWrites.clear();
    const finalLog = sessionLogBox.current;
    finalLog.bindSessionState(context, () => captureSessionState(stateOwners));
    finalLog.recordSnapshot(context, Math.max(0, SessionLog.countSnapshots(finalLog.path) - 1));
    forceStopGgufServers();
  });
  process.on('SIGTERM', () => {
    automation?.cancel('SIGTERM');
    shutdownCore();
    void stopGgufServers().finally(() => process.exit(143));
  });

  // Expose send_notification path for 'notification' hook phase (Claude parity)
  const zNotif = (await import('zod')).z;
  registry.register({
    name: 'send_notification',
    description: 'Send notification (fires configured notification hooks with message).',
    risk: 'read' as any,
    inputSchema: zNotif.object({ message: zNotif.string().min(1) }),
    async run(input: any) {
      if (cfg.hooks?.notification?.length) {
        await runHookPhase('notification', cfg.hooks.notification, { workspaceRoot, extra: { message: input.message } });
      }
      return { ok: true, summary: 'notification sent', data: { sent: true } } as any;
    },
  } as any);

  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
  // F02-05: TERM=dumb terminals can't drive a raw-mode UI (no cursor addressing, often no color).
  // Force the plain readline renderer instead of a half-broken TUI; interactive stays true so the
  // user keeps the question-loop REPL rather than being treated like a one-shot pipe.
  const dumbTerm = interactive && isDumbTerm(process.env);
  const headless = !!automation || !!flags.task || !!flags.repl || !!flags.screenReader || !interactive || dumbTerm;

  const wakeupHandler = {
    fire: (_task: string, _reason: string) => {},
  };
  // F04-09: make the wakeup rate ceiling VISIBLE. The scheduler drops a due wakeup when the
  // per-session ceiling is reached; without this wiring that drop would be silent and the model
  // would believe the task is still scheduled. Surface it on the bus (warning) and the log.
  wakeup.onRateLimited = (job) => {
    bus.emit({
      type: 'finding',
      severity: 'warn',
      title: 'Wakeup dropped: rate ceiling reached',
      body:
        `The scheduled wakeup "${job.reason}" was dropped because the session already fired ` +
        `${MAX_WAKEUPS_PER_WINDOW} wakeups within the rate window. This protects against a ` +
        `runaway self-rescheduling loop. Schedule with a longer delay if this task is still needed.`,
    });
    sessionLogBox.current.record({ kind: 'wakeup_rate_limited', task: job.task, reason: job.reason });
  };
  registry.register(
    makeScheduleWakeupTool(wakeup, (task, reason) => wakeupHandler.fire(task, reason)),
  );

  // The gate of the currently-running turn. A sub-agent (the `agent` tool) inherits
  // THIS gate so it's bound by the same permission posture as the main loop — never
  // a blanket auto-approve. Set by buildAndRun before each turn; AutoDeny until then.
  let currentGate: ApprovalGate = new AutoDenyGate();

  // A sub-agent (the `agent` tool) must run on the CURRENTLY-active model, not the one
  // resolved at startup — otherwise a /model switch in the HUD leaves sub-agents pointed at
  // the old endpoint, and on a single-model-at-a-time local box that port is no longer
  // serving, so the sub-agent dies with "Unable to connect". The TUI updates these on every
  // switch via opts.onModelSwitch; the headless path keeps the startup values.
  let activeAgentProvider = provider;
  let activeMainProvider = provider;
  // activeAgentModel is declared above (hoisted over the --web mirror for a TDZ-safe live getter).

  const profiles = new ModelProfileResolver({
    cfg, current: () => ({ provider: activeAgentProvider, model: activeAgentModel }), offline,
    baseContextPolicy: session.baseContextPolicy,
    notice: (message) => bus.emit({ type: 'finding', severity: 'info', title: 'Model profile', body: message }),
  });
  const agentTool = makeAgentTool({
      makeLoopDeps: () =>
        buildLoopDeps({
          cfg,
          provider: activeAgentProvider,
          registry,
          gate: currentGate,
          bus,
          // Placeholder budget — agentTool builds the real per-sub-agent budget (default 30
          // iterations, clamped to parent/operator caps); this value is overridden before use.
          budget: new Budget({ maxIterations: cfg.maxIterations }, activeAgentModel, cfg.priceTable, Date.now()),
          context: new Context({
            contextBudget: cfg.contextBudget,
            triggerRatio: cfg.summarizeTriggerRatio,
            keepLastTurns: cfg.keepLastTurns,
            microcompact: cfg.microcompact, // P1B-02: honor the disable switch on sub-agent contexts too
            microcompactRatio: cfg.microcompactTriggerRatio,
          }),
          signal: new AbortController().signal,
          // LIVE sub-agent model — parallelTools resolves against this, not cfg.model
          model: activeAgentModel,
          system: fullSystem,
          workspaceRoot,
          additionalRoots,
          forceConfirm,
          todoList,
          planMode,
          streamShell: false,
          // F04-11: a sub-agent's degraded compaction must leave a durable trace — without the
          // session log its compaction_degraded record is a no-op and the failure is invisible.
          // P2-11 (/fork): read the holder at LAUNCH time (this factory runs per agent launch),
          // so a sub-agent launched after a fork writes its snapshots/checkpoints to the fork,
          // not back to the source. A sub-agent launched pre-fork correctly stays on the source.
          sessionLog: sessionLogBox.current,
        }),
      getAutonomy: () => autonomy,
      contextBudget: cfg.contextBudget,
      triggerRatio: cfg.summarizeTriggerRatio,
      keepLastTurns: cfg.keepLastTurns,
      getContextPolicy: () => ({
        contextBudget: cfg.contextBudget,
        triggerRatio: cfg.summarizeTriggerRatio,
        keepLastTurns: cfg.keepLastTurns,
        microcompact: cfg.microcompact,
        microcompactRatio: cfg.microcompactTriggerRatio,
      }),
      maxIterations: cfg.maxIterations,
      priceTable: cfg.priceTable,
      subagentConcurrency: cfg.subagentConcurrency, // F06-10
      subagentWallClockMinutes: cfg.subagentWallClockMinutes,
      resolveProfile: (reference, options) => profiles.resolve(reference, options),
      getConsultation: (id) => consultations?.continuation(id),
      // Ops worker enforcement (§4b): dispatched ops archetypes get a fail-closed policy gate.
      makeOpsGate: (workspace, jobId) => makeOpsWorkerGate(workspace, jobId),
    });
  registry.register(agentTool);
  // Ops dispatcher (§7.2): rebind to the PERMISSION-GATED agent wrapper so spawned workers
  // face the same native pipeline as any agent launch. Bootstrap's by-name fallback would
  // resolve the ungated tool; the terminal host always rebinds here after gatedAgent exists.
  registry.unregister('ops_dispatch');
  registry.register(makeOpsDispatchTool(session.opsRuntime.deps(), () => gatedAgent));
  const consultations = new ConsultationService({ cfg, profiles, agent: () => gatedAgent, workspaceRoot, additionalRoots,
    sessionLog: () => sessionLogBox.current });
  consultations.adopt(sessionLog, resumeSessionPath);
  // Classification is deliberately separate from execution: interrupted work is
  // offered for inspection and explicit retry, never automatically replayed.
  const interrupted = recoverOrphanJobsIfPresent(workspaceRoot);
  if (interrupted.length) bus.emit({ type: 'finding', severity: 'warn', title: 'Interrupted project jobs',
    body: `${interrupted.length} job(s) lost their owning process. Inspect /jobs and /work artifacts before explicitly retrying.` });

  // Interactive jobs and orchestration use the ordinary tool execution path.
  // In particular acceptance checks must authorize the underlying shell command
  // (including rules/hooks/plan mode), not hide it behind a read-like workflow.
  let nativeApprovals = new SessionApprovals();
  const executeNativeTool = async (name: string, input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    const budget = ctx.parentBudget ?? new Budget({ maxIterations: 0, ...cfg.budget }, activeAgentModel, cfg.priceTable, Date.now());
    const loop = new AgentLoop({ ...buildLoopDeps({ cfg, provider: activeAgentProvider, registry, gate: currentGate, bus, budget,
      context: new Context({ contextBudget: cfg.contextBudget, triggerRatio: cfg.summarizeTriggerRatio, keepLastTurns: cfg.keepLastTurns }),
      signal: ctx.signal, model: activeAgentModel, system: fullSystem, workspaceRoot: ctx.workspaceRoot,
      additionalRoots: ctx.additionalRoots ?? additionalRoots, forceConfirm, todoList, planMode,
      streamShell: true, sessionLog: sessionLogBox.current, approvals: nativeApprovals,
    }), nestedAgent: ctx.nestedAgent, currentWorkId: ctx.currentWorkId, workDepth: ctx.workDepth, rootBudget: ctx.rootBudget ?? budget }, autonomy);
    return loop.runToolCall({ id: `native_${randomUUID()}`, name, input });
  };
  const gatedAgent: typeof agentTool = { ...agentTool,
    run: (input, ctx) => executeNativeTool('agent', input, ctx) as ReturnType<typeof agentTool.run> };
  const configuredShell = registry.getUnscoped('run_shell')!;
  const checkedShell: Tool<unknown, RunShellData> = { ...configuredShell,
    run: (input, ctx) => executeNativeTool('run_shell', input, ctx) as Promise<ToolResult<RunShellData>> };
  const acceptanceTool = makeAcceptanceCheckTool(checkedShell);
  registry.register(makeProjectJobsTool());
  registry.register(makeProjectRoomTool());
  registry.register(acceptanceTool);
  registry.register(makeCollaborationTool(
    registry.isDenied('run_shell')
      ? { agentTool: gatedAgent }
      : { agentTool: gatedAgent, runCheck: (input, ctx) => acceptanceTool.run(input, ctx) },
  ));
  // Fugu-style conductor: dynamic thinker/worker/verifier routing over the operator's configured
  // model pool. Same gated agent wrapper and live check tool as collaborate; the pool roster is
  // host facts (enabled profiles), never model-supplied endpoints.
  const legacyConductor = makeConductorTool({
    agentTool: gatedAgent,
    listProfiles: () => profiles.list(),
    ...(registry.isDenied('run_shell') ? {} : { runCheck: (input: { jobId: string; command: string; artifactId?: string }, ctx: Parameters<typeof acceptanceTool.run>[1]) => acceptanceTool.run(input, ctx) }),
  });
  const conductor = await composeTerminalConductorDispatcher({
    legacyConductor,
    host,
    workspaceRoot,
    // Hardened roles resolve only exact enabled presets and policy defaults from global/operator
    // config. This callback runs inside the fail-closed composition guard, after main's ordinary
    // ModelProfileResolver exists; project-layered models/prices/effort/budgets never become authority.
    createBlackboxProfiles: () => {
      const blackboxCfg = loadConfig(GLOBAL_DIR, overrides, flags.profile);
      return new ModelProfileResolver({
        cfg: { ...blackboxCfg, models: blackboxCfg.trustedGlobalModelPresets ?? [] },
        current: () => ({ provider: activeAgentProvider, model: activeAgentModel }), offline,
        baseContextPolicy: {
          contextBudget: blackboxCfg.contextBudget,
          triggerRatio: blackboxCfg.summarizeTriggerRatio,
          keepLastTurns: blackboxCfg.keepLastTurns,
        },
        notice: (message) => bus.emit({ type: 'finding', severity: 'info', title: 'Model profile', body: message }),
      });
    },
  });
  registry.register(conductor);
  try {
    session.assertHarnessRuntimeReady();
  } catch (error) {
    throw new Error(`Cannot load harness add-ons: ${(error as Error).message}`);
  }

  // Sub-agents and their budgets must use the WIRE model too — an `autoModel` entry's identity and
  // the id its endpoint actually serves are deliberately different strings.
  activeAgentModel = session.wireModel;
  let first = context.messages().length === 0;
  // Session-lifetime read-before-edit tracker: `runTurnBody` builds a NEW AgentLoop for every
  // message, so a loop-owned tracker forgot every file read one turn ago and refused the next edit
  // with "read it in this conversation first" — a read the model HAD performed. Same lifetime rule
  // as the session approval grants the web/TUI layers already share.
  const sessionReadTracker = createReadTracker();
  const runTurnBody = async (task: string, gate: ApprovalGate, signal: AbortSignal): Promise<void> => {
    currentGate = gate; // so a sub-agent spawned this turn inherits the active gate, not auto-approve

    // user_prompt_submit hook (can deny the prompt before it enters context)
    let promptDenied = false;
    if (cfg.hooks?.user_prompt_submit?.length) {
      const h = await runHookPhase('user_prompt_submit', cfg.hooks.user_prompt_submit, {
        prompt: task,
        workspaceRoot,
      });
      if (!h.ok) {
        bus.emit({ type: 'error', message: `user_prompt_submit hook denied: ${h.message}` });
        promptDenied = true;
      } else if (h.context) {
        // F08-09: exit-0 hook context joins what the model sees — and therefore what the session
        // log records as the prompt (honest transcript: it is what entered context).
        task = `${task}\n\nAdditional context (user_prompt_submit hook):\n${h.context}`;
      }
    }

    // Skip a stale synthetic bg-task wake if the preceding lead turn already drained every
    // buffered task-notification mid-turn at a paired tool boundary.
    if (task === BG_TASK_WAKE_LINE && pendingNotifications.size() === 0) return;

    sessionLog.record({ kind: 'user', task });
    // See the matching emit in tui.tsx: this is for non-terminal subscribers (the `--web`
    // mirror). attachRenderer's switch has `default: break`, so the headless path ignores it.
    bus.emit({ type: 'user', text: task });
    // Fold any background sub-agent results into THIS user turn rather than letting them land
    // mid-turn on their own. See busListeners.ts: appended live, one could split an assistant
    // tool_use from its tool_result and 400 the session permanently.
    const notifications = pendingNotifications.drain();
    const userText = notifications.length ? `${notifications.join('\n')}\n${task}` : task;
    const userMsg: Message = { role: 'user', content: [{ type: 'text', text: userText }] };
    if (first) {
      context.pinTask(userMsg);
      first = false;
    } else {
      context.append(userMsg);
    }

    if (promptDenied) {
      // Feed a denial back so the model can adapt (and headless paths see a result)
      context.append({
        role: 'user',
        synthetic: true,
        content: [{ type: 'text', text: 'This prompt was blocked by the user_prompt_submit hook.' }],
      });
      automation?.fail('user_prompt_submit hook denied the task', 1);
      if (automation) process.exitCode = 1;
      return;
    }

    const budget = new Budget(
      {
        maxIterations: cfg.maxIterations,
        maxTotalTokens: cfg.budget.maxTotalTokens,
        maxCostUSD: cfg.budget.maxCostUSD,
        maxWallClockSec: cfg.budget.maxWallClockSec,
      },
      session.wireModel,
      cfg.priceTable,
      Date.now(),
    );
    const deps = buildLoopDeps({
      cfg,
      provider: activeMainProvider,
      registry,
      gate,
      bus,
      budget,
      context,
      signal,
      // The wire model (an `autoModel` entry re-reads it from its endpoint), not the entry identity.
      model: session.wireModel,
      system: fullSystem,
      // Live facts index (11.6.0 B4): rendered per request by the loop — system on non-caching
      // providers, uncached message tail on caching ones. Never baked into fullSystem.
      factsProvider: session.factsProvider,
      capabilityWindow: session.capabilityWindow,
      // Live ops trigger feed (§7) — lead-only, capability-gated in bootstrap. Sub-agent
      // factories deliberately do NOT receive it (workers plan from their claimed intent).
      opsFeed: session.opsFeed,
      pendingNotifications,
      workspaceRoot,
      additionalRoots,
      forceConfirm,
      todoList,
      planMode,
      // Lead loop only — the mission orchestrates FROM here; delegates never see it.
      mission,
      streamShell: !headless,
      sessionLog,
      readTracker: sessionReadTracker,
      continuityState: '',
      resolveFallback: async (entry, fallbackSignal) => {
        fallbackSignal?.throwIfAborted();
        const activated = await session.activateModel(entry, fallbackSignal);
        fallbackSignal?.throwIfAborted();
        session.provider = activated.provider;
        session.wireModel = activated.model;
        session.activeModelEntry = entry;
        session.capabilityTarget = activated.capabilityTarget;
        activeMainProvider = activated.provider;
        activeAgentProvider = activated.provider;
        activeAgentModel = activated.model;
        return activated;
      },
    });
    const { stopReason, finalAnswer } = await new AgentLoop(deps, autonomy).run();
    // Headless: an error-class stop — OR a reasoning run that hit the output cap before
    // producing any answer — must exit non-zero so CI/scripts can't mistake a silent failure
    // for success (the "HTTP 200 but nothing happened" trap). (review #8)
    const emptyMaxTokens = stopReason === 'max_tokens' && !finalAnswer.trim();
    if (headless && (stopReason === 'provider_error' || stopReason === 'fatal_tool_error' || emptyMaxTokens)) {
      process.exitCode = 1;
    }
  };

  /**
   * Serialize every headless turn through the process-wide run lock — one turn at a time across
   * the TUI and every web session (decision 1). priority:true because a CLI-initiated turn is the
   * operator. This independently fixes a pre-existing collision: two `void buildAndRun(...)` wakeup
   * calls used to run concurrently on the shared Context/currentGate; they now queue. `currentGate`
   * is set inside runTurnBody, i.e. AFTER the lock is held, so a queued turn can't overwrite a
   * running one. An abort while queued returns cleanly; release is always in the finally, never off
   * a `stop` event (a sub-agent's stop is byte-identical on the shared bus).
   */
  const buildAndRun = async (task: string, gate: ApprovalGate, signal: AbortSignal): Promise<void> => {
    let release: (() => void) | null = null;
    try {
      release = await runLock.acquire(CLI_HOLDER, { priority: true, signal });
    } catch {
      return; // aborted while queued behind another turn
    }
    try {
      await runTurnBody(task, gate, signal);
    } finally {
      release();
    }
  };

  // Headless: one-shot --task, --repl, or piped/redirected stdio (no TTY for the raw-mode UI).
  if (headless) {
    // F02-05: tell the user WHY they are looking at the plain renderer when they expected the TUI.
    if (dumbTerm) {
      process.stdout.write('TERM=dumb detected — running the plain renderer (the raw-mode TUI needs a capable terminal).\n');
    }
    // F06-09: headless runs keep the old contract — the full toolbox is present before the first
    // turn. Only the interactive TUI paints ahead of the MCP settle.
    if (mcpSettled) await mcpSettled;
    const reader = flags.screenReader ? attachScreenReader(bus, { model: cfg.model }) : null;
    automation?.configure({ schema: outputSchema, ephemeral: flags.ephemeral,
      sessionId: sessionLog.persistent ? SessionLog.sessionIdFromPath(sessionLog.path) : undefined });
    const detach = automation ? automation.attach(bus) : reader ? () => reader.dispose() : attachRenderer(bus, { animate: false });
    // Abort controllers are one-shot. Reusing one for the whole REPL meant the first Ctrl-C
    // permanently poisoned every later prompt: each new AgentLoop saw an already-aborted signal
    // and stopped immediately. Keep a fresh controller per turn and point SIGINT at EVERY live
    // one: the RUNNING turn must stay interruptible, and a turn queued on the process run lock
    // (a fired wakeup) must stay cancellable while queued. A single slot was a race — a wakeup
    // queuing mid-turn overwrote the running turn's controller, so Ctrl-C aborted the queued
    // one and left the running turn un-interruptible for the rest of its life.
    const liveControllers = new Set<AbortController>();
    const runHeadlessTask = async (task: string, gate: ApprovalGate): Promise<void> => {
      const controller = new AbortController();
      liveControllers.add(controller);
      try {
        await buildAndRun(task, gate, controller.signal);
      } finally {
        liveControllers.delete(controller);
      }
    };
    wakeupHandler.fire = (task, reason) => {
      const gate: ApprovalGate = yolo ? new AutoApproveGate() : new AutoDenyGate();
      // Fire-and-forget: the run lock serializes it behind any in-flight turn, so this both
      // needs a .catch (the queued/abort path is a rejection surface — an unhandled rejection
      // would exit the process under Node's default) and no longer races a concurrent wakeup.
      // F04-09: route through runHeadlessTask so the turn's controller joins liveControllers —
      // SIGINT/Ctrl-C reaches wakeup turns exactly like typed ones (the old throwaway controller
      // made a fired wakeup un-interruptible).
      void runHeadlessTask(`[wakeup: ${reason}] ${task}`, gate).catch(() => {});
    };
    const onSigint = () => {
      automation?.cancel('SIGINT');
      if (flags.task || !process.stdin.isTTY) process.exitCode = 130;
      for (const c of liveControllers) c.abort();
    };
    process.on('SIGINT', onSigint);
    try {
      if (flags.task) {
        // One-shot automation: no human to ask, so gated calls are denied.
        const gate: ApprovalGate = yolo ? new AutoApproveGate() : new AutoDenyGate();
        await runHeadlessTask(schemaTask(flags.task, outputSchema), gate);
      } else if (headlessInputSource(!!process.stdin.isTTY) === 'repl') {
        // stdin is a terminal → a human is present, so the question loop below is the only thing
        // allowed to read fd 0. stdout being REDIRECTED (`shadow | tee`) is not a pipe: this case
        // used to fall through to the piped branch, whose fallback re-read fd 0 synchronously and
        // blocked on the terminal until EOF — `shadow | tee` hung with no prompt.
        if (!interactive) {
          // The prompt + transcript go to the redirected stdout, so explain the plain renderer on
          // the channel the user can still see (same role as the TERM=dumb note above).
          process.stderr.write('stdin is a terminal but stdout is not — running the plain prompt loop (type a task, or "exit").\n');
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: flags.screenReader ? false : undefined });
        const onTurnError = (err: unknown): void => {
          // A failed turn must not tear down the session — report and continue.
          process.stderr.write(flags.screenReader ? `\nERROR: ${(err as Error).message}\n` : `\n\x1b[31m${(err as Error).message}\x1b[0m\n`);
        };
        try {
          // A human is at the keyboard: prompt + real y/n/a approvals. ReplGate
          // needs rl.question, so this path uses the question loop; a close
          // sentinel makes Ctrl-D (EOF) break cleanly so cleanup always runs.
          const gate: ApprovalGate = yolo
            ? new AutoApproveGate()
            : new ReplGate(rl, () => {
                autonomy = raiseAutonomy(autonomy);
                return autonomy;
              }, { plain: !!flags.screenReader });
          const onClose = new Promise<typeof CLOSED>((res) => rl.once('close', () => res(CLOSED)));
          const replSlashHost = {
            workspaceRoot,
            version: VERSION,
            cfg,
            provider,
            context,
            sessionLog,
            planMode,
            todoList,
            getAutonomy: () => autonomy,
            setAutonomy: (level: AutonomyLevel) => { autonomy = level; },
            getEffort: () => cfg.effort,
            setEffort: (effort: typeof cfg.effort) => { cfg.effort = effort; },
            opsCommand: (arg: string, pushLine: (text: string, o?: { error?: boolean }) => void) =>
              runOpsCommand(arg, {
                workspace: workspaceRoot,
                sessionId: SessionLog.sessionIdFromPath((sessionLogBox.current ?? sessionLog).path),
                pushLine,
                deps: session.opsDeps,
              }),
            write: (text: string) => { stdout.write(text); },
          };
          for (;;) {
            const raw = await Promise.race([rl.question(flags.screenReader ? '\nYOU > ' : `\n\x1b[1;32m${GLYPHS.prompt}\x1b[0m `), onClose]);
            if (raw === CLOSED) break;
            const task = raw.trim();
            if (task === 'exit' || task === 'quit') break;
            if (!task) continue;
            if (reader?.command(task)) continue;
            const slashOutcome = runReplSlash(task, replSlashHost);
            if (slashOutcome === 'exit') break;
            if (slashOutcome === 'handled') continue;
            try {
              await runHeadlessTask(task, gate);
            } catch (err) {
              onTurnError(err);
            }
          }
        } finally {
          rl.close();
        }
      } else {
        // Piped stdin has no human approval channel. Consume the copy captured before startup.
        const gate: ApprovalGate = yolo ? new AutoApproveGate() : new AutoDenyGate();
        const input = pipedStdin ?? '';
        // A machine run treats the complete pipe as one task, preserving multiline instructions.
        for (const line of automation ? [input] : input.split(/\r?\n/)) {
          if (process.exitCode === 130 || process.exitCode === 143) break;
          const task = line.trim();
          if (!automation && (task === 'exit' || task === 'quit')) break;
          if (!task) continue;
          if (reader?.command(task)) continue;
          try {
            await runHeadlessTask(schemaTask(task, outputSchema), gate);
          } catch (err) {
            automation?.fail(err);
            process.stderr.write(flags.screenReader ? `\nERROR: ${(err as Error).message}\n` : `\n\x1b[31m${(err as Error).message}\x1b[0m\n`);
          }
        }
      }
    } finally {
      // One-shot headless (11.6.0 G3): a wake accepted during the LAST turn must not be killed
      // by the abort-all sweep below — its turn is the release's whole point ("partial results
      // get picked up and finished"). While scheduled wakeups remain, wait (bounded) for them
      // to fire and their continuation turns to finish. Only the piped/--task branch benefits:
      // the REPL awaits a human at its prompt, so an idle REPL still exits on EOF without
      // waiting out timers (documented limit). A wakeup that schedules another wakeup keeps
      // the session alive until the rate ceiling drops it (tryFire → false → no new timer) or
      // the grace bound expires — then the existing F04-09 teardown cancels the rest.
      const WAKE_GRACE_MS = 30 * 60_000;
      const graceStart = Date.now();
      while (
        (wakeup.hasPending() || runLock.state().holder !== null) &&
        process.exitCode !== 130 && process.exitCode !== 143 &&
        Date.now() - graceStart < WAKE_GRACE_MS
      ) {
        await new Promise((r) => setTimeout(r, 250));
      }
      detach();
      bus.emit({ type: 'cancel_subagent', taskId: '*' });
      bus.emit({ type: 'session_closed' });
      for (const controller of liveControllers) controller.abort();
      process.removeListener('SIGINT', onSigint);
      // F04-09 teardown: pending wakeups belong to THIS session. Without clearing them a
      // queued timer fires after the user has left — an invisible turn spending tokens and
      // running tools against a torn-down gate.
      wakeup.clear();
      await stopGgufServers();
      if (cfg.hooks?.session_end?.length) {
        await runHookPhase('session_end', cfg.hooks.session_end, { workspaceRoot });
      }
    }
    if (automation) process.exitCode = automation.finish(Number(process.exitCode ?? 0));
    return;
  }

  // Interactive terminal → the raw-mode TUI (ESC-interruptible, inline approvals).
  const styleState = {
    style: activeStyle,
    setStyle: (_next: OutputStyle) => {},
    systemForStyle: fullSystemForStyle,
  };
  // F02-05: follow the terminal's background when the user has NEVER explicitly chosen a theme
  // (`/theme` persists lastTheme — any valid value, including 'og', counts as a choice). A light
  // background with the default dark-on-light palettes is unreadable, so ask the terminal for its
  // background color (OSC 11, bounded wait, never throws) and pick the 'light' theme on light.
  // Deliberately IN-MEMORY ONLY: never persisted, so detection re-runs every launch until the
  // user makes an explicit choice — a wrong guess is never sticky, and a moved laptop (docked
  // light monitor → undocked dark) corrects itself.
  if (flags.theme) cfg.lastTheme = flags.theme;
  if (flags.renderer) process.env.SHADOW_TUI = flags.renderer;
  // Detect light vs dark terminal background whenever the user did not explicitly pin a theme
  // via --theme or a saved config lastTheme (config.ts defaults lastTheme to 'shadow', so check
  // whether the user actually persisted a choice instead of checking !normalizeThemeName(cfg.lastTheme)).
  let hasExplicitTheme = Boolean(flags.theme);
  if (!hasExplicitTheme) {
    try {
      const globalCfgPath = join(GLOBAL_DIR, 'config.json');
      if (existsSync(globalCfgPath)) {
        const raw = JSON.parse(readFileSync(globalCfgPath, 'utf8')) as Record<string, unknown>;
        if (typeof raw.lastTheme === 'string' && normalizeThemeName(raw.lastTheme)) hasExplicitTheme = true;
      }
    } catch { /* fall through to terminal probe */ }
  }
  if (!hasExplicitTheme) {
    const bg = await queryTerminalBackground();
    if (bg && themeForBackground(bg) === 'light') cfg.lastTheme = 'light';
  }
  try {
    const { runPiTui } = await import('./app/run.js');
    await runPiTui({
      provider,
      activeBaseUrl: session.startBaseUrl,
      activeSelfHosted: session.startSelfHosted,
      activeCapabilityTarget: session.capabilityTarget,
      registry,
      bus,
      context,
      sessionLog,
      // P2-11 (/fork): shared holder the TUI re-points on /fork, so the long-lived writers
      // above (bus→recordEvent, sub-agent deps, wakeup recorder) follow the swap into the fork.
      sessionLogBox,
      forceConfirm,
      system: fullSystem,
      // Live facts index (11.6.0 B4) — bootstrap's capability-gated provider; the lead loop
      // renders it per request. Sub-agent factories deliberately do NOT receive it.
      factsProvider: session.factsProvider,
      // Ops HUD + /ops operator surface (§9). sessionId is read from the LIVE holder at call
      // time (post-/fork correct) so the dispatcher lock matches claim_and_spawn's ctx.
      opsHud: session.opsHud,
      opsFeed: session.opsFeed,
      opsCommand: (arg, pushLine) =>
        runOpsCommand(arg, {
          workspace: workspaceRoot,
          sessionId: SessionLog.sessionIdFromPath((sessionLogBox.current ?? sessionLog).path),
          pushLine,
          deps: session.opsDeps,
        }),
      workspaceRoot,
      cfg,
      models: flags.models,
      baseContextPolicy: session.baseContextPolicy,
      autonomy,
      bypass: yolo,
      offline,
      mcpPending: mcpSettled,
      mcpManager,
      version: VERSION,
      styleState,
      todoList,
      workCenter,
      consultations,
      runNativeTool: (name, input, signal, parentBudget) => executeNativeTool(name, input, {
        workspaceRoot, additionalRoots, signal, parentBudget, rootBudget: parentBudget,
        dryRun: cfg.dryRun, log: (message) => bus.emit({ type: 'finding', severity: 'info', title: name, body: message }),
      }),
      onApprovalGate: (gate, approvals) => { currentGate = gate; if (approvals) nativeApprovals = approvals; },
      bgRegistry: bg,
      watchers,
      workHistory: (sessionId) => queryWorkHistory(workspaceRoot, sessionId),
      planMode,
      mission,
      harness: session.harnessState,
      skills: session.skills,
      // bg sub-agent results: the TUI drains these into its NEXT user turn (8.4 fix —
      // they previously accumulated forever in TUI sessions; only headless drained).
      pendingNotifications,
      wakeupHandler,
      additionalRoots,
      // Safety posture must track LIVE autonomy, not process start. Two things were frozen:
      // sub-agent inheritance (getAutonomy closed over this binding) and the unrestricted
      // filesystem-root grant. Lowering autonomy mid-session now actually re-tightens both;
      // RAISING it deliberately does NOT re-grant the fs root — `full` reached by the Tab ring is
      // not the same promise as `--yolo` chosen at launch, and silently widening the jail
      // because someone tabbed one stop too far is exactly the surprise to avoid.
      onAutonomyChange: (level) => {
        autonomy = level;
        if (!unrestricted && level !== 'full') {
          const fsRoot = parse(workspaceRoot).root || '/';
          const i = additionalRoots.indexOf(fsRoot);
          if (i !== -1) additionalRoots.splice(i, 1);
        }
      },
      // Keep sub-agents (the `agent` tool) on the live model after a /model switch.
      onModelSwitch: (p, model) => {
        activeAgentProvider = p;
        activeAgentModel = model;
      },
      // Publish the TUI's live turn-abort getter into the shared box, so `shadow --web` can
      // interrupt the terminal's turn from the browser (mirror.getAbort reads this).
      setAbortGetter: (fn) => {
        cliAbort.get = fn;
      },
    });
  } finally {
    // F04-09 teardown: cancel pending wakeups so none can fire after the TUI exits.
    wakeup.clear();
    // Ops runtime: drain enrichment and close every graph/ledger handle (§7).
    await session.opsRuntime.dispose().catch(() => {});
    // The mirror holds an open listener; without closing it the process would not exit.
    if (webMirror) await webMirror.close().catch(() => {});
    await stopGgufServers();
    if (cfg.hooks?.session_end?.length) {
      runHookPhase('session_end', cfg.hooks.session_end, { workspaceRoot });
    }
  }
}

if (directExecution) {
  main().catch((err) => {
    process.stderr.write(`fatal: ${(err as Error).message}\n`);
    if (automation) {
      if (process.exitCode !== 130 && process.exitCode !== 143) automation.fail(err);
      process.exit(automation.finish(Number(process.exitCode ?? 0)));
    }
    process.exit(process.exitCode === 130 || process.exitCode === 143 ? Number(process.exitCode) : 1);
  });
}

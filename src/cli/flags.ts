import { normalizeEffort } from '../agent/effort.js';
import { type AutonomyLevel } from '../safety/permissions.js';
import { type OutputStyle } from '../agent/styles.js';
import { normalizeThemeName, THEME_NAMES, type CanonicalThemeName } from '../tui/theme.js';

/** Parsed CLI flags for an interactive / one-shot `shadow` run. */
export interface Flags {
  system?: string;
  autonomy?: AutonomyLevel;
  provider?: string;
  model?: string;
  /** --models a,b,c: allowlist of model labels for Ctrl+P quick cycling (OMP parity). */
  models?: string[];
  baseUrl?: string;
  effort?: string;
  /** --profile <name>: activate a named profile from ~/.shadow/config.json (P2-11). */
  profile?: string;
  /** Provider-neutral harness add-ons selected for this new session. Repeatable/comma-separated. */
  harnesses?: string[];
  maxOutputTokens?: number;
  maxIterations?: number;
  contextBudget?: number;
  maxWallSec?: number;
  /** --long-horizon: unlimited iterations, no wall-clock ceiling, and extended sub-agent headroom. */
  longHorizon?: boolean;
  workspace?: string;
  addDir?: string[];
  fast?: boolean;
  logLevel?: string;
  dryRun?: boolean;
  task?: string;
  /** Machine output is opt-in; ordinary text output remains the default. */
  outputFormat?: 'text' | 'json' | 'jsonl';
  outputSchema?: string;
  /** Disable conversation journals and their sidecars for this one-shot run. */
  ephemeral?: boolean;
  repl?: boolean;
  screenReader?: boolean;
  reducedMotion?: boolean;
  yolo?: boolean;
  offline?: boolean;
  noSandbox?: boolean;
  style?: OutputStyle;
  planMode?: boolean;
  /** --theme <name>: override the UI color theme for this run. */
  theme?: CanonicalThemeName;
  /** --renderer <pi>: select the terminal renderer (fullscreen Shadow pi-tui). */
  renderer?: 'pi';
  /** --web: also mirror this session to a loopback browser console (read-only). */
  web?: boolean;
  /** --web-port N: port for the mirror; 0/absent picks a free one. */
  webPort?: number;
  help?: boolean;
  version?: boolean;
}

export const VALUE_TAKING_FLAGS: ReadonlySet<string> = new Set([
  '--web-port',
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
  '--max-output-tokens',
  '--max-iterations',
  '--context-budget',
  '--max-wall-sec',
  '--workspace',
  '--add-dir',
  '--log-level',
  '--task',
  '--prompt',
  '-p',
  '--output-format',
  '--output-schema',
  '--style',
  '--theme',
  '--renderer',
]);

const VALID_AUTONOMY: ReadonlySet<string> = new Set(['manual', 'auto-read', 'auto-edit', 'full']);
const VALID_LOG_LEVELS: ReadonlySet<string> = new Set(['silent', 'error', 'info', 'debug']);

function parseNonNegInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

function parsePositiveInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer`);
  return n;
}

export function parseArgs(argv: string[]): Flags {
  const f: Flags = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === '--') {
      const rest = argv.slice(i + 1);
      if (!rest.length) break;
      if (f.task !== undefined || positional.length > 0) {
        throw new Error('arguments after -- conflict with --task');
      }
      f.task = rest.join(' ');
      break;
    }
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const a = eq > 2 ? raw.slice(0, eq) : raw;
    let inline = eq > 2 ? raw.slice(eq + 1) : undefined;
    const next = (): string => {
      const value = inline !== undefined ? inline : argv[++i];
      inline = undefined;
      if (value === undefined || value === '' || /^-{1,2}[A-Za-z]/.test(value)) {
        throw new Error(`${a} requires a value`);
      }
      return value;
    };
    const noInlineValue = (): void => {
      if (inline !== undefined) throw new Error(`${a} does not take a value`);
    };
    switch (a) {
      case '--web':
        noInlineValue();
        f.web = true;
        break;
      case '--web-port': {
        const port = parseNonNegInt('--web-port', next());
        if (port > 65535) throw new Error('--web-port must be between 0 and 65535');
        f.webPort = port;
        f.web = true;
        break;
      }
      case '--system':
        f.system = next();
        break;
      case '--autonomy': {
        const level = next().toLowerCase();
        if (!VALID_AUTONOMY.has(level)) {
          throw new Error('--autonomy must be manual, auto-read, auto-edit, or full');
        }
        f.autonomy = level as AutonomyLevel;
        break;
      }
      case '--provider':
        f.provider = next();
        break;
      case '--model':
        f.model = next();
        break;
      case '--models':
        f.models = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--base-url':
        f.baseUrl = next();
        break;
      case '--effort': {
        const rawEffort = next();
        const normalized = normalizeEffort(rawEffort);
        if (!normalized) throw new Error('--effort must be low, medium, high, xhigh, or max');
        f.effort = normalized;
        break;
      }
      case '--profile':
        f.profile = next();
        break;
      case '--harness':
      case '--addon': {
        const ids = next().split(',').map((id) => id.trim()).filter(Boolean);
        (f.harnesses ??= []).push(...ids);
        break;
      }
      case '--max-output-tokens':
        f.maxOutputTokens = parsePositiveInt('--max-output-tokens', next());
        break;
      case '--max-iterations':
        f.maxIterations = parseNonNegInt('--max-iterations', next());
        break;
      case '--context-budget':
        f.contextBudget = parsePositiveInt('--context-budget', next());
        break;
      case '--max-wall-sec':
        f.maxWallSec = parseNonNegInt('--max-wall-sec', next());
        break;
      case '--long-horizon':
        noInlineValue();
        f.longHorizon = true;
        break;
      case '--workspace':
        f.workspace = next();
        break;
      case '--add-dir': {
        const d = next();
        if (d) (f.addDir ??= []).push(d);
        break;
      }
      case '--fast':
        noInlineValue();
        f.fast = true;
        break;
      case '--log-level': {
        const level = next().toLowerCase();
        if (!VALID_LOG_LEVELS.has(level)) {
          throw new Error('--log-level must be silent, error, info, or debug');
        }
        f.logLevel = level;
        break;
      }
      case '--dry-run':
        noInlineValue();
        f.dryRun = true;
        break;
      case '-p':
      case '--prompt':
      case '--task':
        if (f.task !== undefined) throw new Error('specify only one --task / -p / --prompt');
        f.task = next();
        break;
      case '--output-format': {
        const format = next();
        if (!['text', 'json', 'jsonl'].includes(format)) throw new Error('--output-format must be text, json, or jsonl');
        f.outputFormat = format as Flags['outputFormat'];
        break;
      }
      case '--json':
        noInlineValue();
        f.outputFormat = 'jsonl';
        break;
      case '--output-schema':
        f.outputSchema = next();
        break;
      case '--ephemeral':
        noInlineValue();
        f.ephemeral = true;
        break;
      case '--repl':
        noInlineValue();
        f.repl = true;
        break;
      case '--screen-reader':
        noInlineValue();
        f.screenReader = true;
        break;
      case '--reduced-motion':
        noInlineValue();
        f.reducedMotion = true;
        break;
      case '--offline':
        noInlineValue();
        f.offline = true;
        break;
      case '--no-sandbox':
        noInlineValue();
        f.noSandbox = true;
        break;
      case '--style':
        f.style = next() as OutputStyle;
        break;
      case '--theme': {
        const rawTheme = next();
        const theme = normalizeThemeName(rawTheme);
        if (!theme) throw new Error(`--theme must be one of: ${THEME_NAMES.join(', ')}`);
        f.theme = theme;
        break;
      }
      case '--renderer': {
        const rawRenderer = next().toLowerCase();
        if (rawRenderer === 'pi' || rawRenderer === 'shadow' || rawRenderer === 'fullscreen') f.renderer = 'pi';
        else throw new Error('--renderer must be pi (or shadow)');
        break;
      }
      case '--plan-mode':
        noInlineValue();
        f.planMode = true;
        break;
      case '--yolo':
      case '--nuke':
      case '--dangerously-skip-permissions':
        noInlineValue();
        f.yolo = true;
        break;
      case '-v':
      case '--version':
        noInlineValue();
        f.version = true;
        break;
      case '-h':
      case '--help':
        noInlineValue();
        f.help = true;
        break;
      default:
        if (raw.startsWith('-')) throw new Error(`unknown option: ${raw}`);
        positional.push(raw);
        break;
    }
  }
  if (positional.length > 0) {
    if (f.task !== undefined) throw new Error('positional prompt conflicts with --task');
    f.task = positional.join(' ');
  }
  if (f.outputSchema && !f.outputFormat) f.outputFormat = 'json';
  if (f.outputSchema && f.outputFormat === 'text') throw new Error('--output-schema requires json or jsonl output');
  if (f.outputFormat && f.outputFormat !== 'text' && (f.repl || f.screenReader || f.web)) {
    throw new Error('machine output requires a one-shot task or piped input; --repl, --screen-reader, and --web are incompatible');
  }
  return f;
}

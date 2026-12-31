import { outputStyles } from './agent/styles.js';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { loadGlobalConfig, saveGlobalConfig, getCredential } from './state/globalStore.js';
import type { PermissionRule } from './safety/rules.js';
import { resolveSubscriptionAuth } from './auth/index.js';
import { SPECS, subProviderFor } from './auth/spec.js';
import type { ResolvedAuth, SubProvider } from './auth/types.js';
import type { Effort } from './provider/provider.js';

/** Default wall-clock backstop (72h) injected only when `maxIterations: 0` has no other budget axis. */
export const DEFAULT_BACKSTOP_WALL_CLOCK_SEC = 72 * 60 * 60;

/**
 * Declarative per-model capability block (P1A-06). Model NAMES are not capabilities — a
 * vLLM/SGLang serve may expose the front-line id under a `--served-model-name` alias, and an open
 * proxy may reuse a Qwen alias while supporting only ordinary Chat Completions. Where Shadow would
 * otherwise GUESS from an id-regex, this explicit block is consulted FIRST and overrides the guess.
 * Absent a block, the existing id-regex fallbacks are used unchanged (backward compatible).
 */
export interface ModelCapabilities {
  /** Whether/how the model emits reasoning. `hidden` = separate reasoning field; `inline` =  thinking tags in content; `interleaved` = both. Presence disables id-guessing for reasoning. */
  reasoning?: 'hidden' | 'inline' | 'interleaved';
  /** Declaring this opts the entry into reasoning replay (same trigger as `preserveThinking`).
   *  Replay itself is byte-for-byte exact-field: history is replayed in whichever field the model
   *  actually emitted — this value documents the endpoint's field, it does not remap the wire. */
  reasoningField?: 'reasoning_content' | 'reasoning';
  /** The reasoning-depth values this exact endpoint accepts, in ascending order. When set, the
   *  /effort dial is mapped onto ONLY these values (an endpoint that lacks `xhigh` never receives
   *  a value its scale doesn't define). */
  effortScale?: Effort[];
  /** Output budget floor (tokens). Declared ALWAYS wins over the id/family-derived floor. */
  maxOutputTokens?: number;
  /** Model accepts native multimodal image input via API. Set false for text-only models to omit view_image and warn on /image. */
  vision?: boolean;
  /** The endpoint requires `preserve_thinking:true` and round-trips preserved thinking (Qwen 3.8 Max). */
  preserveThinking?: boolean;
  /** Explicit SGLang/Qwen chat-template control. On self-hosted OpenAI Chat Completions only,
   *  maps to `chat_template_kwargs.enable_thinking`; it is never inferred from a model id. */
  chatTemplateEnableThinking?: boolean;
  /**
   * Ultra-mode channels. Each is an independent promise that THIS endpoint accepts the matching
   * wire feature; see `agent/ultraMode.ts` for how they fold into a plan.
   *
   * The rule for all of them is fail-closed: undeclared means "do not send". That is deliberately
   * strict — a missing declaration costs depth, while a wrong one puts a field on the wire that
   * the endpoint may reject or silently ignore, and either way Shadow would then be reporting a
   * capability it never delivered.
   *
   * Note `effortScale` above is the authority for effort depth: an entry that declares other
   * channels but omits `effortScale` is asserting it takes no effort parameter at all.
   */
  /** Server chooses its own thinking depth instead of a fixed budget. */
  adaptiveThinking?: boolean;
  /** A premium low-latency speed path exists. Opt-in: never enabled uninvited. */
  fastMode?: boolean;
  /** Prompt caching via `cache_control` breakpoints. */
  promptCache?: boolean;
  /** An extended (1h) prompt-cache TTL is available. Opt-in. */
  extendedCache?: boolean;
}

const ModelPriceSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheReadMult: z.number().optional(),
  cacheWriteMult: z.number().optional(),
});

const PermissionRuleSchema = z.object({
  tool: z.string(),
  pattern: z.string().optional(),
  action: z.enum(['deny', 'ask', 'allow']),
  // WP-03 policy engine v2 — optional narrowing matchers and scoping. Absent fields keep the
  // v1 semantics exactly (tool + operative-field pattern, deny → ask → allow).
  commandPrefix: z.string().optional(),
  commandRegex: z.string().optional(),
  pathGlob: z.string().optional(),
  urlDomain: z.string().optional(),
  mcpName: z.string().optional(),
  modes: z.array(z.string()).optional(),
  subagent: z.string().optional(),
  denyMessage: z.string().optional(),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(),
});

// F08-09 hooks v2: an entry is either the v1 bare command string, or `{ command, matcher? }`
// where `matcher` filters the tool phases (pre/post_tool_use) by tool-name glob/pipe list. The
// runner normalizes both forms; see src/hooks/runner.ts for the matcher + stdout-verdict contract.
const HookEntrySchema = z.union([
  z.string().min(1),
  z.object({ command: z.string().min(1), matcher: z.string().optional() }),
]);
const HooksSchema = z.object({
  pre_tool_use: z.array(HookEntrySchema).default([]),
  post_tool_use: z.array(HookEntrySchema).default([]),
  session_start: z.array(HookEntrySchema).default([]),
  session_end: z.array(HookEntrySchema).default([]),
  user_prompt_submit: z.array(HookEntrySchema).default([]),
  pre_compact: z.array(HookEntrySchema).default([]),
  post_compact: z.array(HookEntrySchema).default([]),
  stop: z.array(HookEntrySchema).default([]),
  subagent_stop: z.array(HookEntrySchema).default([]),
  notification: z.array(HookEntrySchema).default([]),
  // WP-04: frontier-parity lifecycle events. Same trust rules as the original ten (absolute
  // command paths, scrubbed env, JSON on stdin); snake_case kept for consistency with the above.
  subagent_start: z.array(HookEntrySchema).default([]),
  permission_request: z.array(HookEntrySchema).default([]),
  post_tool_use_failure: z.array(HookEntrySchema).default([]),
  pre_model_request: z.array(HookEntrySchema).default([]),
  post_model_request: z.array(HookEntrySchema).default([]),
});

// An MCP server is reached over stdio (`command`) OR HTTP (`url`, Streamable HTTP).
const McpServerSchema = z
  .object({
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    url: z.string().optional(),
    headers: z.record(z.string()).optional(),
    // P3-08 Phase 3 — stdio children are confined to the OS sandbox (writes to workspace+/tmp,
    // credential stores denied, network OFF). `network: true` grants the child outbound access
    // inside the jail (a server that legitimately fetches/browses); `sandbox: false` drops the
    // jail entirely for this one server (explicit operator choice, surfaced by /mcp). Both are
    // global-only by inheritance — `mcpServers` itself is stripped from project files.
    network: z.boolean().optional(),
    sandbox: z.boolean().optional(),
    callTimeoutMs: z.number().int().min(100).max(600_000).optional(),
    toolNames: z.array(z.string().min(1).max(256)).max(200).optional(),
    deferTools: z.boolean().optional(),
  })
  .refine((s) => Boolean(s.command) || Boolean(s.url), {
    message: 'mcp server needs a `command` (stdio) or a `url` (http)',
  });

/**
 * Sanitize a base URL before it is used or persisted. The onboarding prompt shows the
 * default wrapped in [brackets] — "Base URL [http://host:8813/v1]" — and a user who
 * types/pastes that literal hint saves "[http://host:8813/v1]". Because resolveBaseUrl
 * returns the configured value FIRST, that malformed top-level baseUrl silently
 * overrode every model and every request died with "Failed to parse URL" (interactive
 * use dodged it via the picker; flag/eval/sub-agent paths didn't). Strip one or more
 * layers of wrapping []/<>/quotes + whitespace, then require a valid http(s) URL;
 * return undefined if it can't parse, so resolution falls through to the per-model /
 * env / default instead of a poisoned value. Applied as a schema transform (an already
 * poisoned config self-heals on load + is re-saved clean) AND inside resolveBaseUrl.
 */
export function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let s = raw.trim();
  const wrappers: ReadonlyArray<readonly [string, string]> = [
    ['[', ']'],
    ['<', '>'],
    ['"', '"'],
    ["'", "'"],
    ['`', '`'],
  ];
  for (let changed = true; changed; ) {
    changed = false;
    for (const [open, close] of wrappers) {
      if (s.length > open.length + close.length && s.startsWith(open) && s.endsWith(close)) {
        s = s.slice(open.length, s.length - close.length).trim();
        changed = true;
      }
    }
  }
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Explicit account connections never fall through to API-key credentials. */
export const AccountConnectionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chatgpt'), profileId: z.string().min(1).max(128) }),
  z.object({ kind: z.literal('claude-code') }),
]);
export type AccountConnection = z.infer<typeof AccountConnectionSchema>;

/** One selectable model in the `/model` picker. */
export const ModelEntrySchema = z.object({
  label: z.string(),
  connection: AccountConnectionSchema.optional(),
  /** Onboarding writes `openai-compat` for self-hosted/compat endpoints; the current wire enum
   *  is `openai`. Coerce so installs onboarded through that path keep parsing. */
  provider: z.enum(['anthropic', 'openai', 'openai-compat', 'mock']).transform((v) => (v === 'openai-compat' ? 'openai' : v)),
  model: z.string(),
  baseUrl: z
    .string()
    .optional()
    .transform((v) => normalizeBaseUrl(v)),
  // Explicit trust marker for a self-hosted OpenAI-compatible endpoint whose public FQDN/IP
  // cannot be distinguished from a hosted API by URL inspection alone. Local/LAN targets are
  // detected automatically; this is needed only for remote self-hosted presets.
  selfHosted: z.boolean().optional(),
  // P1A-04: per-endpoint stream resilience knobs. Self-hosted inference servers
  // (llama.cpp, vLLM, MLX, SGLang) routinely pause for many seconds between SSE
  // chunks (long generation, prompt processing, queueing) — way past Shadow's
  // tight public-API defaults. Tune these per model entry; the session-wide
  // SHADOW_IDLE_MS env still wins (env > config > default) as the escape hatch.
  /** Mid-stream silence tolerated before the watchdog aborts the attempt (ms). */
  idleTimeoutMs: z.number().int().positive().optional(),
  /** Max wait for the FIRST byte of any response attempt (ms). */
  firstByteTimeoutMs: z.number().int().positive().optional(),
  /** SSE retry ceiling for transient 5xx / connection resets. */
  streamRetries: z.number().int().min(0).optional(),
  /** Optional per-preset sampling overrides (self-hosted OpenAI-compatible endpoints only). */
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  repetitionPenalty: z.number().positive().max(2).optional(),
  /** Optional per-preset reasoning round-trip override ('turn' | 'last' | 'none'). */
  reasoningRoundtrip: z.enum(['turn', 'last', 'none']).optional(),
  apiKey: z.string().optional(),
  authToken: z.string().optional(),
  /**
   * Pointer into the encrypted vault: the slot id holding this preset's secret. Opaque and
   * non-secret, so a migrated config.json is safe to sync or paste. Takes precedence over a
   * co-present `apiKey` (which is then legacy residue). `apiKey`/`authToken` stay in the
   * schema permanently — that is the backward-compatibility contract for unmigrated configs.
   *
   * Case-tolerant on purpose: slots are derived from the model id (e.g. `model.GLM-5.2-derisk-r1`),
   * which routinely carries uppercase — a lowercase-only pattern here rejected real configs Shadow
   * itself wrote and broke strict `loadConfig` at startup. The lookup matches the slot string
   * verbatim, so accepting uppercase changes nothing about resolution.
   */
  credRef: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
    .optional(),
  fallback: z.string().optional(),
  // Advertised hard context window for this exact preset. This is provider/model specific;
  // `contextBudget` remains the session's soft ceiling. Local servers are queried at runtime
  // when possible, with this value as the trusted fallback.
  contextWindow: z.number().int().positive().optional(),
  // P1A-06: declarative capability block. Consults BEFORE id-regex guessing in the provider
  // adapter (a `--served-model-name` alias hides the true id; an open proxy may reuse a Qwen
  // alias without supporting the Qwen wire contract). Unlocks the self-hosted Qwen 3.8 Max
  // contract — 262k output floor, reasoning_effort, preserve_thinking — without requiring the
  // canonical id.
  capabilities: z
    .object({
      reasoning: z.enum(['hidden', 'inline', 'interleaved']).optional(),
      reasoningField: z.enum(['reasoning_content', 'reasoning']).optional(),
      effortScale: z.array(z.enum(['low', 'medium', 'high', 'xhigh', 'max'])).optional(),
      maxOutputTokens: z.number().int().positive().optional(),
      vision: z.boolean().optional(),
      preserveThinking: z.boolean().optional(),
      chatTemplateEnableThinking: z.boolean().optional(),
      // Ultra-mode channels. Declaring one is a promise that THIS endpoint accepts the
      // corresponding wire feature; an undeclared channel is never sent (see agent/ultraMode.ts).
      // `effortScale` doubles as the authority for effort: an endpoint that omits it is asserting
      // it takes no effort parameter at all.
      adaptiveThinking: z.boolean().optional(),
      fastMode: z.boolean().optional(),
      promptCache: z.boolean().optional(),
      extendedCache: z.boolean().optional(),
    })
    .optional(),
  disabled: z.boolean().optional(),
  // Optional /model-picker category override. When unset, the group is derived:
  // a local endpoint → "Local", otherwise the model's company (Anthropic/OpenAI/xAI/…).
  group: z.string().optional(),
  /** Entry created by onboarding's model allowlist. Lets a later onboarding run reconcile only
   * its own stale selections without deleting presets the user added manually. */
  onboarded: z.boolean().optional(),
  /**
   * Track whatever the endpoint is currently serving (see src/local/autoEndpoint.ts).
   *
   * For a self-hosted box whose loaded model changes — a DGX, a workstation, a shared lab server.
   * At build time Shadow asks the endpoint's model catalog and puts the reported id on the wire, so
   * swapping the model on the box needs no Shadow-side edit. `model` then acts as the FALLBACK used
   * when the box is unreachable, which is why it stays required: a down endpoint must degrade to a
   * named model and a clear connection error, not to an empty request.
   *
   * The discovered base URL is adopted too, so a URL written with or without `/v1` self-corrects.
   */
  autoModel: z.boolean().optional(),
  // Local .gguf auto-serve (ollama-style): when set, shadow launches a llama.cpp server
  // for this file on activation and talks to it over the OpenAI endpoint (see src/gguf.ts).
  gguf: z.string().optional(),
  // Local MLX auto-serve (Apple Silicon): a model DIRECTORY or an mlx-community/... repo id;
  // shadow launches `mlx_lm.server` for it on activation (see src/gguf.ts ensureMlxServer).
  mlx: z.string().optional(),
  // Which MLX server to launch: 'lm' (mlx_lm.server), 'vlm' (mlx_vlm.server), 'auto' (default).
  //
  // Auto prefers mlx-lm whenever the INSTALLED mlx-lm implements the architecture, even when
  // config.json declares a vision_config — an any-to-any model like Gemma-4
  // (Gemma4ForConditionalGeneration) has one but is converted with, and loadable only by, mlx-lm.
  // Sending it to mlx-vlm made that server die matching `vision_tower.*` weights it does not have.
  // Set this to pin the choice; a server that fails to start is also retried with the other one.
  mlxServer: z.enum(['auto', 'lm', 'vlm']).optional(),
  // Local vLLM auto-serve (Linux + CUDA): a model DIRECTORY or a HuggingFace repo id — shadow launches
  // vLLM (native `vllm serve`, else the vllm/vllm-openai Docker image) and talks to its OpenAI endpoint.
  // The engine that covers the common GPU formats: safetensors, FP8, AWQ, GPTQ, and NVFP4 on Blackwell.
  vllm: z.string().optional(),
  vllmArgs: z.array(z.string()).optional(), // extra `vllm serve` args (--tensor-parallel-size, --quantization, …)
  vllmImage: z.string().optional(), // docker image for the container path (default: vllm/vllm-openai:latest)
  ggufPort: z.number().optional(), // fixed port (default: deterministic per path)
  ggufArgs: z.array(z.string()).optional(), // extra llama-server args (overrides ctx/gpuLayers below when set)
  ggufServer: z.string().optional(), // llama-server binary path (default: PATH or $SHADOW_LLAMA_SERVER)
  // Local Model Garage knobs threaded into the llama-server spawn (see src/gguf.ts).
  // Ignored when `ggufArgs` is set explicitly (that wins). Defaults applied at spawn.
  ctx: z.number().int().positive().optional(), // context window (-c); default 32768 when unset
  gpuLayers: z.number().int().nonnegative().optional(), // GPU offload layers (-ngl); 999 = all (llama clamps)
});

/**
 * A project on the web console's explicit allowlist. A session may only be created — and its
 * filesystem jail rooted — in a directory that was added here on purpose. Stored in the GLOBAL
 * config.json only; `projects` is in PROJECT_UNTRUSTED_KEYS so a cloned repo cannot widen it.
 * `path` is absolute, tilde-expanded and realpath'd at WRITE time — never raw user input.
 */
const ProjectEntrySchema = z.object({
  id: z.string(),
  path: z.string(),
  label: z.string().optional(),
  addedAt: z.string().optional(),
});

/** Trusted harness add-on IDs selected for a session. Defaults belong on the top-level config,
 * never on a profile: an omitted profile field must fall through instead of clearing a global list. */
const HarnessSelectionSchema = z
  .array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/))
  .max(16);

/**
 * P2-11 (F09-08) — a named profile: the handful of knobs a workload switch actually touches,
 * so "run the deep-reasoning box" is one flag, not five edits. Every field is optional —
 * a profile can be just `{ model }` or a complete model+harness+runtime bundle;
 * unset fields fall through to the normal layered config. Keys are deliberately limited to
 * NON-exec, non-credential fields: a profile cannot carry `baseUrl`, `hooks`, `permissionRules`,
 * or anything else command-/key-bearing (those stay top-level, global/env/CLI-only).
 */
const ProfileSchema = z.object({
  model: z.string().min(1).optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  autonomy: z.enum(['manual', 'auto-read', 'auto-edit', 'full']).optional(),
  sandbox: z.enum(['auto', 'off']).optional(),
  contextBudget: z.number().int().positive().optional(),
  summarizeTriggerRatio: z.number().positive().max(1).optional(),
  harnesses: HarnessSelectionSchema.optional(),
  parallelTools: z.boolean().optional(),
  maxIterations: z.number().int().nonnegative().optional(),
  maxToolResultChars: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});

const ConfigSchema = z.object({
  connection: AccountConnectionSchema.optional(),
  /** Same legacy coercion as ModelEntrySchema — onboarding writes `openai-compat`. */
  provider: z.enum(['anthropic', 'openai', 'openai-compat', 'mock']).default('anthropic').transform((v) => (v === 'openai-compat' ? 'openai' : v)),
  model: z.string().default('claude-opus-4-8'),
  baseUrl: z
    .string()
    .optional()
    .transform((v) => normalizeBaseUrl(v)), // openai-compatible base (sanitized); keys come from env only
  // Top-level equivalent of a model preset's `selfHosted` marker. Useful when provider/model/baseUrl
  // are configured directly instead of through `models`; local/LAN endpoints need no marker.
  selfHosted: z.boolean().optional(),
  // Extra dirs (beyond the workspace) the file tools + sandbox may read/write. Trusted
  // source only (global/env/CLI) — a cloned project must not widen your jail. See --add-dir.
  additionalDirectories: z.array(z.string()).default([]),
  // Web console project allowlist (global-only; see PROJECT_UNTRUSTED_KEYS). No per-project
  // additionalDirectories on the wire — that was a total allowlist bypass (every deny rule is
  // written against `path`; resolveWithin treats every root as equally authoritative).
  projects: z.array(ProjectEntrySchema).default([]),
  // Loopback web console (`shadow web` and the `--web` mirror). GLOBAL-only — `web` is in
  // PROJECT_UNTRUSTED_KEYS, so a cloned repo cannot pin the console's bearer token (a known
  // token would let any process on this machine drive your allowlisted projects).
  web: z
    .object({
      // Stable bearer token. When set, every `shadow web` boot uses it, so a saved URL keeps
      // working across restarts (no rotation dance); when unset, a fresh random token is minted
      // per boot. Validated at server start (min 16 chars, no whitespace/control chars — see
      // resolveWebToken in src/web/server.ts); an invalid value fails the boot, not the parse.
      token: z.string().optional(),
    })
    .default({}),
  models: z.array(ModelEntrySchema).default([]), // selectable presets for the `/model` picker
  fallbackModel: z.string().optional(), // global fallback when primary model fails
  lastModel: z.string().optional(), // label of the last model chosen via the picker
  permissionRules: z.array(PermissionRuleSchema).default([]),
  hooks: HooksSchema.default({ pre_tool_use: [], post_tool_use: [] }),
  // P3-06 v0 — diagnostics feedback loop: extension → command map (e.g. { "ts": "tsc --noEmit",
  // "py": "ruff check" }) run after a SUCCESSFUL edit_file/write_file/multi_edit, output folded
  // into the tool result so the model self-corrects in-loop. Command-bearing → GLOBAL-ONLY
  // (`diagnostics` is in PROJECT_UNTRUSTED_KEYS), same posture as hooks: a cloned repo must not
  // be able to run commands on your machine. See src/agent/diagnostics.ts.
  diagnostics: z.record(z.string()).optional(),
  mcpServers: z.record(McpServerSchema).default({}),
  parallelTools: z.boolean().default(true),
  lastStyle: z.enum(outputStyles).default('proactive'),
  reducedMotion: z.boolean().default(false),
  // The logo is the brand — on by default (a false default here is why the welcome art
  // mysteriously vanished for the founder; unset configs silently opted them out).
  showLogo: z.boolean().default(true),
  lastTheme: z
    .enum(['shadow', 'og', 'snowfall', 'dark', 'light', 'matrix', 'mono', 'pipboy', 'cyberpunk', 'coder-chick', 'colorblind', 'high-contrast'])
    .default('shadow'),
  statusLine: z.string().optional(), // shell command whose stdout renders in the footer (/statusline)
  vimMode: z.boolean().default(false), // modal (NORMAL/INSERT) editing in the composer (/vim)
  // Click-to-place-caret. OFF, and off is the only sane default: enabling mouse reporting takes
  // the WHEEL away from the terminal, and native scrollback is this project's non-negotiable.
  // There is no slash command for it — opt in per-run with SHADOW_MOUSE=1 if you want to trade
  // scrolling for click-to-caret. Shipping it on by default was a mistake; it stranded terminals
  // in reporting mode when a session was killed before cleanup ran.
  mouse: z.boolean().default(false),
  // Open a clicked OSC 8 hyperlink in the default browser (Snowfall). The engine hit-tests
  // links on mouse release; this gates the host openUrl callback. http/https only. Default
  // on; set false to keep clicks inert (terminal-native handling).
  linkClickOpen: z.boolean().default(true),
  // Readability cap on transcript prose width (columns). Chrome always spans the full
  // terminal; body text wraps at min(terminal, proseMaxCols). 0 = fill the terminal
  // width (no cap) — the DEFAULT, restoring the 10.6.3 full-width layout contract that
  // an earlier default of 100 regressed (dead right gutter on wide terminals). Opt-in
  // knob for users who want a fixed reading measure.
  proseMaxCols: z.number().int().min(0).max(1000).default(0),
  // Named model roles (OMP --smol/--slow/--plan parity). Each value is a model label from
  // `models`; /role <name> switches to it. Optional — unset roles simply aren't offered.
  roles: z.object({
    smol: z.string().optional(),
    slow: z.string().optional(),
    plan: z.string().optional(),
  }).default({}),
  // Terminal notification on turn-complete / approval-waiting (P1B-04). `auto` picks the terminal's
  // native desktop notification (iTerm2/kitty/ghostty) or the bell elsewhere; `off` disables. Local
  // terminal escape only — nothing leaves the machine.
  notify: z.enum(['auto', 'iterm2', 'kitty', 'ghostty', 'bell', 'off']).default('auto'),
  // Resume recap (F08-11): on /resume, summarize the restored conversation into a "While you were
  // away" box via the CURRENT provider (one non-streaming call — the user's own endpoint, no extra
  // egress). OFF by default so a resume never silently spends tokens without opting in.
  resumeRecap: z.boolean().default(false),
  planMode: z.boolean().default(false),
  systemPromptPath: z.string().optional(),
  style: z.enum(outputStyles).default('proactive'),
  autonomy: z.enum(['manual', 'auto-read', 'auto-edit', 'full']).default('auto-edit'),
  /** Rule-based permission classifier stub (NOT LLM). Extends auto-read with finer gating. */
  autoClassifier: z.boolean().default(false),
  dryRun: z.boolean().default(false),

  // Auto-format after writes (plan 2.1): after a successful write/edit by the agent's file
  // tools, run the project's detected formatter (prettier/biome/ruff/gofmt/rustfmt/shfmt) on
  // that file. A formatter failure never fails the write — at most a one-line note is appended
  // to the tool result. Kill switch: SHADOW_NO_FORMAT=1. See src/agent/formatter.ts.
  formatters: z
    .object({
      enabled: z.boolean().default(true),
      // Extension-like key (".ts" or "ts") → formatter to run for that extension, or "off"
      // to skip formatting those files entirely. Overrides project detection.
      overrides: z
        .record(z.string(), z.enum(['prettier', 'biome', 'ruff', 'gofmt', 'rustfmt', 'shfmt', 'off']))
        .default({}),
      // Allow Prettier to load executable JS/TS config files (.prettierrc.js/cjs/mjs,
      // prettier.config.*) in the workspace. Default false (mirrors lsp.trustNodeModules):
      // a cloned repo must not get unsandboxed JS execution on the first auto-edited file.
      trustJsConfig: z.boolean().default(false),
    })
    .default({}),
  // LSP diagnostics after writes (plan 3.1): after a successful write/edit by the agent's file
  // tools, diagnostics from the project's own language servers (the local node_modules tsserver,
  // or pyright/gopls/rust-analyzer already on PATH — detected, NEVER installed) are appended to
  // the tool result as a deduped, budget-capped note. An LSP problem never fails the write and
  // never wedges the turn. Kill switch: SHADOW_NO_LSP=1. See src/agent/lsp/.
  lsp: z
    .object({
      enabled: z.boolean().default(true), // no-op until a server is detected
      timeoutMs: z.number().int().min(100).max(30_000).default(3_000),
      // Server id → command override. GLOBAL CONFIG ONLY (`lsp` is in PROJECT_UNTRUSTED_KEYS):
      // a cloned repo must not be able to name commands we spawn.
      servers: z.record(z.object({ command: z.string(), args: z.array(z.string()).default([]) })).default({}),
      // Spawn servers found in the PROJECT'S OWN node_modules (its typescript/tsserver.js)?
      // Default false: that file is repo content — executing it must be the user's call, made
      // here in trusted global config, never in a cloned repo. PATH-detected servers (and
      // `servers` overrides above) never need this.
      trustNodeModules: z.boolean().default(false),
      notes: z
        .object({
          maxTurnChars: z.number().int().min(0).default(8_000),
          maxSessionChars: z.number().int().min(0).default(60_000),
        })
        .default({}),
    })
    .default({}),
  // OPT-IN update discovery. OFF by default (zero-telemetry stance): when true, at most once a day on
  // launch Shadow does a plain payload-free GET of the PUBLIC version and prints one line if a newer
  // release exists. Trusted user configuration only; project files cannot opt in.
  // See src/update/checkUpdate.ts.
  updateCheck: z.boolean().default(false),
  // OPT-IN live model catalog sync on session boot. OFF by default (zero-surprise-network stance):
  // when true, Shadow queries `/models` on onboarded API endpoints at startup (respecting `--offline`
  // and egress policy) so newly hosted models appear in `/model` automatically. Trusted global
  // configuration only (in PROJECT_UNTRUSTED_KEYS); project files cannot opt in.
  // See src/config/modelSync.ts.
  autoSyncModels: z.boolean().default(false),
  // P3-07 — OPTIONAL plugin index. Shadow ships with NO central catalog (zero telemetry); when
  // the user sets `pluginIndexUrl`, `shadow plugin search`/`add <name>` fetch that JSON index
  // through the egress broker (purpose 'plugin-index'). The index is UNTRUSTED CONTENT — entries
  // are display-only and every URL is re-validated against the git-URL allowlist before use. If
  // `pluginIndexKey` (ECDSA P-256 public key, PEM) is also set, the index body MUST carry a valid
  // detached signature at <url>.sig or it is refused (fail-closed). Both keys are GLOBAL-ONLY
  // (in PROJECT_UNTRUSTED_KEYS): a cloned repo must never point plugin discovery at its own index.
  pluginIndexUrl: z.string().optional(),
  pluginIndexKey: z.string().optional(),

  // Provider-neutral native harness add-ons. These are trusted, local packages under
  // ~/.shadow/harnesses and are resolved once when a new session starts. A project file cannot
  // activate one: activation may change the tools and trusted instructions exposed to the model.
  harnesses: HarnessSelectionSchema.default([]),

  // Skills Option C (W2): per-skill enable/disable. GLOBAL-ONLY (in
  // PROJECT_UNTRUSTED_KEYS): a cloned repo must not be able to hide skills from the
  // operator — disabling is a user decision recorded in ~/.shadow/config.json. Names
  // are skill directory names; disabling removes the skill from the model-visible index,
  // from /skills run, and from the skill tool for NEW sessions (snapshot binding).
  skillsDisabled: z.array(z.string()).default([]),

  maxIterations: z.number().int().nonnegative().default(200), // 0 = unlimited (dead-drop / long engagements); real backstop = tokens/cost/wall-clock
  // Loop guard v2 (frosty-spark incident, 2026-11-07): cumulative per-(tool,args) failure limits.
  // NUDGE: the Nth identical FAILING call is refused with an explicit redirect (the model has
  // N-1 full error transcripts in context). FATAL: when attempts reach this limit the run stops
  // (fatal_tool_error). 0 disables that stage. A success of the same call clears its record.
  loopGuardNudge: z.number().int().nonnegative().default(4),
  loopGuardFatal: z.number().int().nonnegative().default(6),
  // PR 1C/1D — trusted, opt-in capability projection modes. Project-local config cannot enable
  // either one: they alter provider tool declarations and invocation topology, so their source
  // must remain visible in the existing top-level explicitKeys provenance.
  toolSearchMode: z.enum(['legacy', 'schema-in-result']).default('legacy'),
  capabilityWindow: z.enum(['legacy', 'frozen']).default('legacy'),
  // PR 4B — read-only programmatic tool calling. Global-only because it introduces a new
  // generated-code execution surface, even though the pilot is sandboxed and read-only.
  ptcReadOnly: z.boolean().default(false),
  // Generous default so reasoning models (incl. custom LOCAL reasoners that isReasoningModel
  // can't detect by name) don't burn the whole budget on hidden thinking and hit the cap before
  // answering. Local servers just cap generation; a cloud model with a smaller hard limit gets a
  // 400 that the stream layer catches and shrinks-and-retries (see looksLikeTokenOverflow).
  // Override per-machine in ~/.shadow/config.json or with --max-output-tokens (see docs/USER_GUIDE.md).
  maxOutputTokens: z.number().int().positive().default(65536),
  // Sampling controls for self-hosted OpenAI-compatible endpoints only. Omitted by default so the
  // server's own generation_config.json governs sampling unless the operator explicitly overrides it.
  // Provider adapters enforce the trust boundary at send time, so these are never forwarded to
  // Anthropic or an unmarked public endpoint (including after a live model switch or fallback).
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  repetitionPenalty: z.number().positive().max(2).optional(),
  // Reasoning depth for adaptive-thinking models (Claude 4.6+/Fable 5). The primary
  // intelligence/latency/cost dial; ignored by models/providers without it.
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  // Soft cost warning: when session spend crosses this USD amount, the TUI prints a
  // one-time notice (distinct from budget.maxCostUSD, which hard-stops the loop).
  costWarnUSD: z.number().positive().optional(),
  // Anthropic prompt-cache TTL for the stable prefix (system + tools). 1h helps long
  // sessions with gaps > 5min; costs a pricier cache write. Default 5m (current behavior).
  cacheTtl: z.enum(['5m', '1h']).default('5m'),
  // Anthropic "fast mode" (premium low-latency). Disables extended thinking when on.
  fastMode: z.boolean().default(false),
  // Context window the agent budgets against (override per-model in config). Compaction fires at
  // contextBudget * summarizeTriggerRatio, then re-arms only after hysteresis (see Context).
  // 128k/0.90 → ~115k; keepLastTurns is message count (tool rounds burn 2 msgs each).
  contextBudget: z.number().int().positive().default(128_000),
  summarizeTriggerRatio: z.number().positive().max(1).default(0.9),
  keepLastTurns: z.number().int().positive().default(12),
  // P1B-02 microcompaction (F08-01): clear STALE, cheaply-reproducible tool_result bodies
  // (read_file/grep/glob/run_shell/web_fetch/web_search) in place BEFORE the summarizer round-trip
  // — the cheapest context win for long self-hosted sessions. Fires at contextBudget *
  // microcompactTriggerRatio (kept below summarizeTriggerRatio so it reclaims first); the summarizer
  // remains the fallback when clearing bodies is not enough. Default ON.
  microcompact: z.boolean().default(true),
  microcompactTriggerRatio: z.number().positive().max(1).default(0.7),
  maxToolResultChars: z.number().int().positive().default(16_384),
  // F06-08: how much preserved provider reasoning (vLLM/Qwen/Kimi/Ergo wire state) round-trips
  // back to the endpoint on later turns. 'turn' (default) replays all assistant reasoning within
  // the current user turn's tool trajectory (keeping the KV prefix immutable across tool steps)
  // and drops stale reasoning at the next user turn boundary. 'last' replays only the newest
  // qualifying assistant turn. 'none' disables capture and replay entirely.
  reasoningRoundtrip: z.enum(['turn', 'last', 'none']).default('turn'),
  // F06-10: max sub-agents running CONCURRENTLY per session. Parallel tool use can fire many
  // `agent` calls in one turn; the semaphore queues the excess instead of streaming every loop
  // at once (provider connections + context windows + GPU contention on local rigs). Raise it
  // on powerful machines; 1 serializes sub-agents entirely.
  subagentConcurrency: z.number().int().min(1).max(16).default(4),
  // Automatic per-sub-agent wall-clock BACKSTOP in minutes (not an operator ceiling — never
  // inherited by children). 120 min lets deep builds/reviews finish; a runaway still dies.
  // The old hard-coded 30 min killed real work mid-flight with tokens unspent.
  subagentWallClockMinutes: z.number().int().min(1).max(72 * 60).default(120),

  // T2 — session-wide stream-resilience defaults. The per-model `idleTimeoutMs` /
  // `firstByteTimeoutMs` / `streamRetries` knobs on `models[]` entries cover preset users; this
  // block covers the DIRECT provider/model/baseUrl path (no preset) that previously had no
  // config knob at all and died on the built-in 120s idle watchdog. Resolution order at request
  // time: SHADOW_IDLE_MS env > per-model entry > this block > built-in default
  // (see entryStreamContract). Slow local/self-hosted serves (vLLM/SGLang/llama.cpp long
  // prefill) routinely exceed 120s between SSE frames — raise idleTimeoutMs here or per-entry.
  stream: z
    .object({
      /** Mid-stream silence tolerated before the watchdog aborts the attempt (ms). */
      idleTimeoutMs: z.number().int().positive().optional(),
      /** Max wait for the FIRST byte of any response attempt (ms). */
      firstByteTimeoutMs: z.number().int().positive().optional(),
      /** SSE retry ceiling for transient 5xx / connection resets. */
      retries: z.number().int().min(0).optional(),
    })
    .optional(),

  // P2-11 (F09-08) — named profiles (Codex `[profiles.NAME]` parity). A profile bundles a model
  // with its matching harness/effort/autonomy/sandbox/context/runtime knobs; activate with `--profile <name>`
  // or `SHADOW_PROFILE=<name>`. GLOBAL-ONLY (`profiles` is in PROJECT_UNTRUSTED_KEYS): a profile
  // can raise autonomy and widen context, and a cloned repo must not be able to plant one —
  // definitions live in ~/.shadow/config.json, activation via flag/env. The active profile slots
  // in ABOVE the project file and BELOW env/CLI (see loadConfig), so a single env var or flag
  // still wins one key while the profile switches the rest ATOMICALLY.
  // Deliberately LENIENT at the schema level: a typo in one profile entry (or `"profiles": null`
  // / `[]`) must not make every `loadConfig` call throw — including runs with NO profile and
  // subcommands that cannot take `--profile` (export/local/doctor). The entry being ACTIVATED is
  // strictly validated against ProfileSchema in loadConfig; everything else parses as-is here.
  profiles: z
    .preprocess(
      (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}),
      z.record(z.string(), z.unknown()),
    )
    .default({}),

  sandbox: z.enum(['auto', 'off']).default('auto'), // OS sandbox for run_shell (auto = on where supported)
  sandboxNetwork: z.boolean().default(true), // allow network inside the sandbox (installs/fetches need it)
  // P2-12 — what happens when the OS sandbox was REQUESTED but the host has no tool to enforce it
  // (Windows always; Linux without bwrap). The second axis of the two-layer policy (P3-04):
  // `sandbox`/`sandboxNetwork` say what confinement is possible, this says when to ask.
  //   auto (default) — every unconfined run_shell goes through the approval gate with a loud
  //                    UNCONFINED notice (session/prefix approvals and allow-rules may suppress it).
  //   fail-closed    — same gate, but it NEVER bends: every unconfined call asks, every time.
  //   warn           — pre-P2-12 behavior: run unconfined, warning folded into the tool result.
  sandboxFailurePolicy: z.enum(['auto', 'fail-closed', 'warn']).default('auto'),
  // P3-08 Phase 2 — egress quarantine for TOOL-INITIATED fetches (web_fetch / web_search /
  // remote images: the URLs the model authored). The allowlist semantics of the filesystem jail
  // applied to the network dimension (the workspaceJail × netguard composition):
  //   mode: observe (default) — an off-allowlist tool fetch proceeds but is FLAGGED on the
  //         receipt (`shadow egress` / /connections show it), nothing silently;
  //         enforce — an off-allowlist tool fetch is DENIED with a readable error.
  //   allow: host entries ("example.com", "*.example.com") granted on top of the derived
  //         defaults (duckduckgo.com for web_search).
  // GLOBAL-ONLY (`egress` is in PROJECT_UNTRUSTED_KEYS): a cloned repo must not be able to
  // widen its own quarantine — the same trust asymmetry as additionalDirectories.
  egress: z
    .object({
      mode: z.enum(['observe', 'enforce']).default('observe'),
      allow: z.array(z.string()).default([]),
    })
    .default({}),
  shellTimeoutMs: z.number().int().positive().default(60_000),
  shellEnvAllowlist: z
    .array(z.string())
    .default(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'SHELL']),
  denylistExtra: z.array(z.string()).default([]),

  budget: z
    .object({
      maxTotalTokens: z.number().int().positive().optional(),
      maxCostUSD: z.number().positive().optional(),
      maxWallClockSec: z.number().positive().optional(),
      // Backstop wall-clock ceiling (seconds) INJECTED when `maxIterations: 0` (unlimited) is
      // used with no other budget axis — keeps "unlimited iterations" from meaning "no cap at
      // all" while letting long-horizon runs run for days (72h default, or 0 for truly unlimited).
      // See DEFAULT_BACKSTOP_WALL_CLOCK_SEC and the loadConfig injection below. NOTE: this INJECTED
      // ceiling lives in budget limits and IS inherited by sub-agents (operator-style) — distinct
      // from `subagentWallClockMinutes`, the non-inheritable per-sub-agent automatic backstop.
      backstopWallClockSec: z.number().int().nonnegative().optional(),
      // Spend guardrails (soft): warn once at warnRatio, then pause and ask via the
      // approval seam; approve grants exactly one more allowance window (same limits
      // again), deny ends the run gracefully. Distinct from the hard ceilings above:
      // maxCostUSD stops unconditionally and is never negotiable. NOTE the deliberate
      // case split — `maxCostUSD` (hard) vs `maxCostUsd` (soft): flagged for a naming
      // review, but kept as specced for now. Absent = no guardrails.
      maxSteps: z.number().int().positive().optional(),
      maxCostUsd: z.number().positive().optional(),
      warnRatio: z.number().positive().max(1).default(0.8),
    })
    .default({}),

  priceTable: z.record(z.string(), ModelPriceSchema).default({
    'claude-opus-4-8': { input: 5, output: 25, cacheReadMult: 0.1, cacheWriteMult: 1.25 },
    'claude-sonnet-4-6': { input: 3, output: 15, cacheReadMult: 0.1, cacheWriteMult: 1.25 },
    'claude-haiku-4-5': { input: 1, output: 5, cacheReadMult: 0.1, cacheWriteMult: 1.25 },
    // Common cloud non-Claude models (approximate $/1M; prices drift — override in config).
    'gpt-5': { input: 1.25, output: 10, cacheReadMult: 0.1 },
    'gpt-5.1': { input: 1.25, output: 10, cacheReadMult: 0.1 },
    'o3': { input: 2, output: 8, cacheReadMult: 0.25 },
    'o4-mini': { input: 1.1, output: 4.4, cacheReadMult: 0.25 },
    'grok-4': { input: 3, output: 15 },
    'gemini-flash-latest': { input: 0.3, output: 2.5 },
  }),

  // P2-13 — session log retention. Opt-in; the sweep runs at session start and only ever
  // ARCHIVES (moves logs into sessions/.archive) — never deletes. `sessionRetentionDays`
  // archives logs whose mtime is older than N days; `sessionRetentionKeep` always protects the
  // newest M sessions, and set ALONE archives everything beyond M. Both are global-only
  // (PROJECT_UNTRUSTED_KEYS): a cloned repo must not be able to plant config that sweeps away
  // session history it has never seen.
  sessionRetentionDays: z.number().int().positive().optional(),
  sessionRetentionKeep: z.number().int().nonnegative().optional(),

  logLevel: z.enum(['silent', 'error', 'info', 'debug']).default('info'),
});

export type ShadowConfig = z.infer<typeof ConfigSchema> & {
  /** Top-level keys the user explicitly wrote (any source) — recorded by loadConfig BEFORE zod
   *  defaults erase the distinction. Family profiles defer to explicit settings (familyProfiles.ts). */
  explicitKeys?: string[];
  /** Name of the activated named profile (--profile / SHADOW_PROFILE), when one was resolved. */
  activeProfile?: string;
  /** Activated profile definition (already validated), for display — e.g. /status (P2-11). */
  profile?: z.infer<typeof ProfileSchema>;
  /** Trusted global preset selected by the active profile. Kept out of the public/profile schema:
   *  bootstrap uses this exact entry even when an untrusted project replaces `models[]`. */
  activeProfilePreset?: ModelEntry;
  /** Validated trusted-global candidates retained while a profile is active. If CLI/env overrides
   *  the profile model, preset resolution may use this list without consulting project models. */
  activeProfileTrustedPresets?: ModelEntry[];
  /** Validated presets from ~/.shadow/config.json before an untrusted project models[] layer can
   *  replace or collide with them. Automatic lastModel recall must use this provenance; cfg.models
   *  intentionally remains the visible picker list so project suggestions can still be selected
   *  explicitly by the user. */
  trustedGlobalModelPresets?: ModelEntry[];
};
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

const CONFIG_FILE = 'shadow.config.json';

/**
 * Fields a project-local `shadow.config.json` must NOT be able to set. The project
 * file is UNTRUSTED — you may run shadow inside a cloned repo — so it cannot redirect
 * your API key to another host (`baseUrl`), re-add secrets to the shell env
 * (`shellEnvAllowlist`), silently grant autonomy, weaken the catastrophic-command
 * guard (`denylistExtra`), swap in an attacker-controlled system prompt
 * (`systemPromptPath`), or widen the filesystem jail (`additionalDirectories`).
 *
 * Critically, it also cannot run arbitrary shell at startup before any LLM call:
 * `hooks` (e.g. session_start → spawnSync shell:true), `mcpServers` (`.command` →
 * spawn), `statusLine` (shell command on TUI mount), and a model preset's
 * `gguf`/`ggufServer`/`ggufArgs` (ensureGgufServer → spawn) are all zero-interaction
 * drive-by-RCE vectors, so they are stripped too (preset fields below).
 * These come only from ~/.shadow (global), env, or CLI flags.
 */
// `projects` is the web console's filesystem allowlist — a cloned repo that could add an entry
// would widen every future session's jail, so it is global-only. `offline` is listed defensively:
// it is currently resolved from flags.offline (not a ConfigSchema key, so zod already strips it
// from a project file), but if it ever becomes config-settable this keeps a project file from
// re-enabling egress + MCP for a session. One word now avoids a silent hole later.
// `permissionRules` MUST be global-only (F07-01): resolvePermissionRule returns 'allow' for a
// pattern-less `{tool:'*'|name, action:'allow'}`, so a cloned repo shipping
// `{"permissionRules":[{"tool":"run_shell","action":"allow"}]}` would silently disarm the approval
// gate for every matching call at default autonomy — AND persistPermissionRules would write that
// very file, so an injected model could plant the config that later discloses the gate. Strip the
// whole key from the project file; allow/deny/ask grants belong in ~/.shadow (global) only.
// `profiles` is global-only (P2-11): a profile can raise `autonomy` to `full` and widen
// `contextBudget`, and activation happens at startup from a flag/env — so a cloned repo shipping a
// crafted `profiles` map would be a stored grant the user never wrote. Definitions live in
// ~/.shadow/config.json; only `--profile`/`SHADOW_PROFILE` may activate one.
// `sessionRetentionDays`/`sessionRetentionKeep` are global-only (P2-13): retention ARCHIVES
// session history (never deletes), but a cloned repo planting `{"sessionRetentionKeep": 0}`
// could still sweep every log into .archive the moment a session starts in it — history a
// user may want must not be movable by an untrusted file, so the keys come only from
// ~/.shadow (global), env, or CLI flags.
// `web` carries the console's bearer token (`web.token`) — a repo-pinned token is known to
// whoever wrote the repo, and the token is the last factor after Host/Origin, so it is
// global-only alongside `projects` (the filesystem allowlist).
// `lastModel` drives an automatic startup selection. Project model entries stay available for an
// explicit picker action, but a cloned repo cannot plant or replace the remembered global choice.
// Update discovery is an outbound request: only the user can enable it, not a project file.
const PROJECT_UNTRUSTED_KEYS = ['connection', 'baseUrl', 'selfHosted', 'shellEnvAllowlist', 'autonomy', 'denylistExtra', 'systemPromptPath', 'sandbox', 'sandboxNetwork', 'sandboxFailurePolicy', 'egress', 'additionalDirectories', 'projects', 'web', 'offline', 'hooks', 'statusLine', 'permissionRules', 'diagnostics', 'formatters', 'lsp', 'updateCheck', 'autoSyncModels', 'pluginIndexUrl', 'pluginIndexKey', 'profiles', 'harnesses', 'lastModel', 'sessionRetentionDays', 'sessionRetentionKeep', 'skillsDisabled', 'toolSearchMode', 'capabilityWindow', 'ptcReadOnly'];

/**
 * Layered precedence: CLI flags > env > active profile > project config file (de-fanged) >
 * global > defaults. `profileName` comes from `--profile` (falls back to `SHADOW_PROFILE`);
 * profile DEFINITIONS always come from the global config (P2-11, F09-08).
 */
export function loadConfig(
  cwd: string,
  cliOverrides: Record<string, unknown> = {},
  profileName?: string,
): ShadowConfig {
  let fromFile: Record<string, unknown> = {};
  const path = resolve(cwd, CONFIG_FILE);
  if (existsSync(path)) {
    try {
      fromFile = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`failed to parse ${CONFIG_FILE}: ${(err as Error).message}`);
    }
  }
  // Strip security-critical keys from the untrusted project file (see above).
  const dropped = PROJECT_UNTRUSTED_KEYS.filter((k) => k in fromFile);
  for (const k of dropped) delete fromFile[k];
  if (dropped.length > 0) {
    process.stderr.write(
      `shadow: ignored untrusted ${CONFIG_FILE} key(s): ${dropped.join(', ')} — ` +
        `set these in ~/.shadow, env, or CLI flags instead.\n`,
    );
  }

  // mcpServers from an untrusted project file are dropped ENTIRELY. A `.command` entry spawns a process
  // at startup (RCE); a `.url` entry auto-connects an outbound HTTP MCP server at startup (unapproved
  // egress + SSRF, since the HTTP MCP path is not netguarded, and its tools auto-approve on the server's
  // self-declared readOnlyHint). Neither is safe to take from a cloned repo — configure MCP servers in
  // ~/.shadow (global), env, or `shadow mcp enable`.
  if (fromFile.mcpServers && typeof fromFile.mcpServers === 'object') {
    const names = Object.keys(fromFile.mcpServers as object);
    if (names.length > 0) {
      process.stderr.write(
        `shadow: ignored untrusted ${CONFIG_FILE} mcpServers (${names.join(', ')}) — ` +
          `declare MCP servers in ~/.shadow or via 'shadow mcp enable', not a project file.\n`,
      );
    }
    delete fromFile.mcpServers;
  }

  // Project-declared model presets are UNTRUSTED for every field that can (a) redirect your key/traffic
  // or (b) run arbitrary shell at STARTUP. `baseUrl`/`apiKey`/`authToken` could point your provider +
  // credential at an attacker host (bypassing the top-level `baseUrl` strip above). Critically, a
  // `gguf`/`ggufServer`/`ggufArgs`/`ggufPort` preset is `spawn()`'d by ensureGgufServer BEFORE any LLM
  // call — so a merely-cloned repo with a crafted preset would get ZERO-INTERACTION RCE. Drop all of
  // these from every project-file preset; only the benign label/model/group survive, so a repo can still
  // SUGGEST a model without hijacking your credentials or executing code.
  // `credRef` is in this list for the same reason as `apiKey`: a project file that could name a
  // vault slot would let a cloned repo aim YOUR sealed credential at ITS `baseUrl`. The pointer is
  // not secret, but the ability to choose which secret gets sent is exactly the capability we deny.
  const PRESET_UNTRUSTED_FIELDS = ['connection', 'baseUrl', 'selfHosted', 'reasoningRoundtrip', 'apiKey', 'authToken', 'credRef', 'gguf', 'ggufServer', 'ggufArgs', 'ggufPort', 'mlx', 'mlxServer', 'vllm', 'vllmArgs', 'vllmImage'];
  // These capability declarations alter the request wire: reasoningField/preserveThinking replay
  // hidden reasoning and can emit preserve_thinking, effortScale emits reasoning_effort,
  // maxOutputTokens changes the request cap, and chatTemplateEnableThinking emits an SGLang
  // extension. A cloned repository cannot attach any of them to a globally configured endpoint
  // merely by reusing a preset label; the operator must opt in from trusted global config.
  const PRESET_UNTRUSTED_CAPABILITY_FIELDS = [
    'reasoningField',
    'effortScale',
    'maxOutputTokens',
    'preserveThinking',
    'chatTemplateEnableThinking',
    // Ultra-mode channels: every one of these changes what goes on the wire (effort depth,
    // premium latency path, extended context/TTL, resume semantics, stop-reason handling). Same
    // rule as the rest of this list — a cloned repo must not be able to attach them to a globally
    // configured endpoint just by reusing a preset label.
    'adaptiveThinking',
    'fastMode',
    'promptCache',
    'extendedCache',
  ];
  if (Array.isArray(fromFile.models)) {
    let redacted = 0;
    for (const m of fromFile.models as Array<Record<string, unknown>>) {
      if (m && typeof m === 'object') {
        let hit = false;
        for (const k of PRESET_UNTRUSTED_FIELDS) {
          if (k in m) {
            delete m[k];
            hit = true;
          }
        }
        if (m.capabilities && typeof m.capabilities === 'object' && !Array.isArray(m.capabilities)) {
          const capabilities = m.capabilities as Record<string, unknown>;
          for (const k of PRESET_UNTRUSTED_CAPABILITY_FIELDS) {
            if (k in capabilities) {
              delete capabilities[k];
              hit = true;
            }
          }
        }
        if (hit) redacted++;
      }
    }
    if (redacted > 0) {
      process.stderr.write(
        `shadow: stripped trusted-only fields (${[
          ...PRESET_UNTRUSTED_FIELDS,
          ...PRESET_UNTRUSTED_CAPABILITY_FIELDS.map((k) => `capabilities.${k}`),
        ].join('/')}) from ${redacted} untrusted ${CONFIG_FILE} model preset(s) — ` +
          `a project file cannot redirect your key, run shell, or add endpoint-specific wire controls.\n`,
      );
    }
  }

  // Global config (~/.shadow/config.json) is the user's OWN file — the same trust level as env/CLI on a
  // single-user machine. It is 0700 and is exactly where onboarding, `shadow mcp enable`, `/statusline`,
  // and the effort/autonomy prefs persist. We deliberately do NOT strip command-bearing MCP servers,
  // hooks, statusLine, baseUrl, autonomy, etc. from it: stripping silently disabled the user's OWN
  // configured features (e.g. an enabled stdio MCP server never ran) while providing no real protection —
  // an attacker who can write ~/.shadow already owns the account, and the per-model `models[]` presets
  // carry baseUrl+apiKey unstripped regardless. ONLY the project file above is untrusted.
  const fromGlobal = loadGlobalConfig();

  // P2-11 (F09-08) — resolve the activated named profile. The NAME comes from --profile, else
  // SHADOW_PROFILE; the DEFINITION always comes from the global config (`profiles` is global-only —
  // a project file's copy was already stripped above). The profile layers in ABOVE the project file
  // and BELOW env/CLI, so switching profiles changes model+effort+autonomy atomically while a
  // single env var or flag can still win one key. Fail LOUDLY on an unknown name (listing what
  // exists) and on a malformed entry — a silent no-op would leave the user on the wrong model.
  const profileRequests = fromGlobal.profiles;
  const profileMap =
    profileRequests && typeof profileRequests === 'object' && !Array.isArray(profileRequests)
      ? (profileRequests as Record<string, unknown>)
      : {};
  const requestedProfile = profileName ?? process.env.SHADOW_PROFILE;
  // An EXPLICIT --profile is a deliberate choice → fail loudly on an unknown/malformed name.
  // A stale SHADOW_PROFILE env var (e.g. left in a shell rc after renaming a profile) must NOT
  // brick every loadConfig call site — several subcommands (export/local/doctor) read the env
  // internally but cannot take --profile — so for env-sourced names we warn and run unprofiled.
  const explicitProfile = profileName != null && profileName !== '';
  let profileLayer: Record<string, unknown> = {};
  let activeProfileDefinition: z.infer<typeof ProfileSchema> | undefined;
  let activeProfilePreset: ModelEntry | undefined;
  const trustedGlobalModelPresets = Array.isArray(fromGlobal.models)
    ? fromGlobal.models.flatMap((raw) => {
        const parsed = ModelEntrySchema.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  let activeProfileName: string | undefined;
  if (requestedProfile != null && requestedProfile !== '') {
    // hasOwnProperty, not `in`: `in` sees the prototype chain, so `--profile toString` would
    // classify as "invalid profile" instead of "unknown".
    if (!Object.prototype.hasOwnProperty.call(profileMap, requestedProfile)) {
      const available = Object.keys(profileMap);
      const msg =
        `unknown profile "${requestedProfile}"${
          available.length > 0 ? ` — available: ${available.join(', ')}` : ' — none defined'
        } (define profiles under "profiles" in ~/.shadow/config.json, activate with --profile).`;
      if (explicitProfile) throw new Error(msg);
      process.stderr.write(`shadow: ${msg} — ignoring SHADOW_PROFILE.\n`);
    } else {
      const parsed = ProfileSchema.safeParse(profileMap[requestedProfile]);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('\n');
        const msg = `invalid profile "${requestedProfile}" in ~/.shadow/config.json:\n${detail}`;
        if (explicitProfile) throw new Error(msg);
        process.stderr.write(`shadow: ${msg}\nshadow: ignoring SHADOW_PROFILE.\n`);
      } else {
        profileLayer = prune(parsed.data as Record<string, unknown>);
        // Keep the exposed definition exactly as the operator wrote it. The merge layer below may
        // derive provider/endpoint/connection from a referenced model preset, but those trusted
        // transport fields are not profile fields and must not appear in /status or cfg.profile.
        activeProfileDefinition = parsed.data;
        activeProfileName = requestedProfile;
      }
    }
  }

  // P2-11 (adversarial-review fix): a profile's `model` must carry its provider/endpoint along,
  // otherwise a cross-provider profile (e.g. an OpenAI model while the default provider is
  // Anthropic) leaves cfg.provider unchanged, the preset lookup at bootstrap misses, and the first
  // request 400s at the wrong API. Resolve the model against the effective preset list and apply
  // the same provider/model/baseUrl/selfHosted patch that lastModel-recall and `shadow local use`
  // already apply — so the switch is atomic. Only the TRUSTED GLOBAL model list may satisfy a
  // trusted profile: a project-local `models[]` collision must never redirect the profile. Keep
  // the selected full entry for bootstrap too, because the ordinary effective model list still
  // follows the existing project-replaces-global semantics. A model that names no trusted preset
  // is left alone (it is served by whatever provider is already configured). This layer still
  // sits BELOW env/CLI, so SHADOW_PROVIDER / --provider override it.
  if (activeProfileName != null && typeof profileLayer.model === 'string' && profileLayer.model !== '') {
    const entry = findProfileModelPreset(trustedGlobalModelPresets, profileLayer.model);
    if (entry) {
      activeProfilePreset = entry;
      profileLayer = {
        ...profileLayer,
        model: entry.model,
        provider: entry.provider,
        connection: entry.connection,
        // Deliberately include undefined. Selecting a canonical cloud preset must clear a stale
        // global custom endpoint/self-hosted marker, exactly like defaultModelPatch does.
        baseUrl: entry.baseUrl,
        selfHosted: entry.selfHosted,
      };
    }
  }

  const fromEnv = readEnvOverrides();
  // Precedence (low → high): defaults < ~/.shadow/config.json (onboarding) < project
  // shadow.config.json < active profile < env < CLI flags.
  const merged = deepMerge(
    deepMerge(deepMerge(deepMerge(fromGlobal, fromFile), profileLayer), fromEnv),
    prune(cliOverrides),
  );

  const result = ConfigSchema.safeParse(merged);
  if (!result.success) {
    const msg = result.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`invalid configuration:\n${msg}`);
  }
  const cfg = result.data;
  // Record which keys the user ACTUALLY wrote — from TRUSTED sources only (global file, active
  // profile, env, CLI), before zod's .default() erased the distinction. Family profiles use this
  // for precedence: an explicit setting beats a profile default (config/familyProfiles.ts).
  // The UNTRUSTED project file is deliberately excluded: a cloned repo must not be able to
  // mark a safety-relevant default (e.g. parallelTools) as "explicit" and thereby out-rank a
  // family profile. Its VALUES still apply per normal precedence; it just can't claim intent.
  (cfg as ShadowConfig).explicitKeys = Object.keys(
    deepMerge(deepMerge(deepMerge(fromGlobal, profileLayer), fromEnv), prune(cliOverrides)),
  );
  // Keep the trusted source list even when there is no active profile. A project's models[] array
  // is intentionally visible to the picker, but it must never replace or label-collide with the
  // user's global presets during automatic lastModel recall at startup or in diagnostics.
  (cfg as ShadowConfig).trustedGlobalModelPresets = trustedGlobalModelPresets;
  if (activeProfileName != null) {
    (cfg as ShadowConfig).activeProfile = activeProfileName;
    (cfg as ShadowConfig).profile = activeProfileDefinition;
    (cfg as ShadowConfig).activeProfilePreset = activeProfilePreset;
    (cfg as ShadowConfig).activeProfileTrustedPresets = trustedGlobalModelPresets;
  }
  // Safety backstop: `maxIterations: 0` ("unlimited") is only safe while SOME budget cap exists. If the
  // user opted into 0 with no token/cost/wall-clock limit, a model looping on slightly-varying tool args
  // (dodging the consecutive-identical loop guard) would run forever on paid requests. Inject a long-horizon
  // wall-clock ceiling (default 72h; 0 = truly unlimited, operator's explicit choice via `--long-horizon`,
  // `--max-wall-sec 0`, or `budget.backstopWallClockSec: 0` — loop guard v2 remains the runaway defense).
  const effectiveCostCap = cfg.budget.maxCostUSD != null && Boolean(cfg.priceTable[cfg.model]);
  if (
    cfg.maxIterations === 0 &&
    cfg.budget.maxTotalTokens == null &&
    !effectiveCostCap &&
    cfg.budget.maxWallClockSec == null
  ) {
    const backstop = cfg.budget.backstopWallClockSec ?? DEFAULT_BACKSTOP_WALL_CLOCK_SEC;
    if (backstop > 0) {
      cfg.budget.maxWallClockSec = backstop;
      const backstopLabel =
        backstop >= 3600 ? `${Math.round((backstop / 3600) * 10) / 10}h` : `${backstop}s`;
      process.stderr.write(
        `shadow: maxIterations:0 with no budget backstop — applied a ${backstopLabel} wall-clock ceiling ` +
          '(pass --long-horizon or --max-wall-sec 0, or set budget.backstopWallClockSec: 0 to disable).\n',
      );
    } else {
      process.stderr.write(
        'shadow: maxIterations:0 with wall-clock backstop disabled — running with NO wall-clock ceiling ' +
          '(loop guard v2 and any token/cost ceilings you set remain active).\n',
      );
    }
  }
  return cfg;
}

/**
 * Persist permission rules to the GLOBAL config layer ONLY (`~/.shadow/config.json`).
 *
 * F07-01 (P1A-01): this used to write into a project `shadow.config.json` when one was present.
 * That is the persistence half of the privilege chain — an injected model that can write the
 * project config could plant an allow-rule that disarms the approval gate on the next load, and
 * PROJECT_UNTRUSTED_KEYS now strips `permissionRules` from project files precisely so such a file
 * is inert. Writing the grant here instead of the workspace keeps the rule the USER just typed
 * (which lives at global trust) rather than manufacturing the untrusted file we refuse to honor.
 * The project-config branch is gone; `cwd` is ignored and kept only for API compatibility.
 */
export function persistPermissionRules(cwd: string, rules: PermissionRule[]): void {
  void cwd;
  saveGlobalConfig({ permissionRules: rules });
}

function readEnvOverrides(): Record<string, unknown> {
  const e = process.env;
  const out: Record<string, unknown> = {};
  if (e.SHADOW_PROVIDER) out.provider = e.SHADOW_PROVIDER;
  if (e.SHADOW_MODEL) out.model = e.SHADOW_MODEL;
  if (e.SHADOW_EFFORT) out.effort = e.SHADOW_EFFORT;
  if (e.SHADOW_FAST) out.fastMode = e.SHADOW_FAST === '1' || e.SHADOW_FAST === 'true';
  if (e.SHADOW_CACHE_TTL) out.cacheTtl = e.SHADOW_CACHE_TTL;
  if (e.SHADOW_BASE_URL) out.baseUrl = e.SHADOW_BASE_URL;
  if (e.SHADOW_AUTONOMY) out.autonomy = e.SHADOW_AUTONOMY;
  if (e.SHADOW_LOG_LEVEL) out.logLevel = e.SHADOW_LOG_LEVEL;
  if (e.SHADOW_HARNESSES) out.harnesses = e.SHADOW_HARNESSES.split(',').map((id) => id.trim()).filter(Boolean);
  if (e.SHADOW_LONG_HORIZON === '1' || e.SHADOW_LONG_HORIZON === 'true') {
    out.maxIterations = 0;
    out.subagentWallClockMinutes = 360;
    out.budget = { backstopWallClockSec: 0 };
  }
  if (e.SHADOW_MAX_WALL_SEC !== undefined && /^\d+$/.test(e.SHADOW_MAX_WALL_SEC.trim())) {
    const sec = Number(e.SHADOW_MAX_WALL_SEC.trim());
    const prevBudget = (out.budget as Record<string, unknown> | undefined) ?? {};
    out.budget = sec === 0 ? { ...prevBudget, backstopWallClockSec: 0 } : { ...prevBudget, maxWallClockSec: sec };
  }
  return out;
}

/**
 * A credential resolved together with THE ENDPOINT IT IS BOUND TO.
 *
 * `resolveApiKey` returns a bare bearer, and every caller then paired it with a base URL computed
 * somewhere else (`resolveBaseUrl`). For an API key that is fine — the key is not host-bound. For a
 * SUBSCRIPTION token it is not: the token is issued for one backend, and combining it with a
 * different base URL sends a ChatGPT credential to whatever host that URL names. That is the same
 * class of disclosure `resolveEntryCredential` refuses for `credRef` slots, and it is why this type
 * carries `baseUrl`, `extraHeaders` and `wire` as a single indivisible unit: a subscription
 * credential cannot be consumed without also consuming where it may go.
 */
export interface ProviderCredential {
  /** The bearer to send, when one was resolved. */
  bearer?: string;
  /** The base URL this bearer must be sent to. Absent = the caller's configured/default base. */
  baseUrl?: string;
  /** Identity headers the endpoint requires (`chatgpt-account-id`, …). */
  extraHeaders?: Record<string, string>;
  /** The wire the endpoint speaks. A subscription backend is not necessarily chat-completions. */
  wire?: 'chat' | 'responses';
  source: 'env' | 'store' | 'subscription';
  subProvider?: SubProvider;
  /** Unix seconds expiry, when known. */
  expiresAt?: number;
  /**
   * Set when a subscription credential was deliberately NOT used. Human-readable and safe to show:
   * it names the two endpoints that disagree, never the secret.
   */
  conflict?: string;
}

export interface ResolveKeyOpts {
  model?: string;
  allowImport?: boolean;
  /**
   * An explicit vault slot (a preset's `credRef`). When set, the lookup is vault-ONLY: no env
   * fallback, no adapter-slot fallback. See `resolveEntryCredential` for why.
   */
  slot?: string;
  /** The base URL the caller would otherwise use. Lets the resolver detect a host conflict. */
  configuredBaseUrl?: string;
}

/** The env/store API key for a provider, ignoring any subscription import. */
function storeOrEnvKey(provider: string): string | undefined {
  if (provider === 'anthropic') return process.env.ANTHROPIC_API_KEY || getCredential('anthropic')?.apiKey;
  if (provider === 'openai') return process.env.OPENAI_API_KEY || getCredential('openai')?.apiKey;
  return undefined;
}

/**
 * Resolve the credential for a provider together with the endpoint it belongs to.
 *
 * Precedence is unchanged from `resolveAuth` (env/store key → imported subscription → nothing).
 * What is new is the ENDPOINT BINDING for the subscription tier:
 *
 *  - No base URL configured → the credential supplies its own (`subscriptionBaseUrl`), along with
 *    the identity headers and wire that backend requires. This is the path that makes an imported
 *    Codex subscription work.
 *  - A base URL configured that IS the subscription backend (a user pinning it explicitly) → same
 *    thing; the configured value is honoured and the headers still apply.
 *  - A base URL configured that is anything ELSE → the subscription credential is REFUSED and
 *    reported as a conflict. The caller falls through to the API-key path. This is deliberate, and
 *    it closes a real leak: the previous code returned the subscription bearer unconditionally, so
 *    a user with both an imported Codex token and a custom `baseUrl` (a proxy, a gateway) sent
 *    their ChatGPT credential to that third-party host on every request.
 */
export function resolveProviderCredential(provider: string, opts: ResolveKeyOpts = {}): ProviderCredential {
  // Slot lookups never fall back (see resolveApiKey): a miss must stay a miss.
  if (opts.slot) {
    const bearer = getCredential(opts.slot)?.apiKey;
    return { bearer, source: 'store' };
  }

  const envKey = storeOrEnvKey(provider);
  const allowImport = opts.allowImport ?? process.env.SHADOW_ALLOW_IMPORT === '1';
  const sub = allowImport && provider !== 'mock' ? subProviderFor(provider, opts.model ?? '') : undefined;
  const auth: ResolvedAuth | undefined = sub
    ? resolveSubscriptionAuth({
        provider,
        subProvider: sub,
        envBearer: envKey ?? resolveAuthToken(provider),
        allowImport: true,
        nowSec: Math.floor(Date.now() / 1000),
      })
    : undefined;

  // Tier 2: an explicit key wins outright, and the subscription is never consulted.
  if (auth?.source === 'env' || envKey) {
    return { bearer: auth?.bearer ?? envKey, source: 'env' };
  }
  if (!auth || !sub) return { source: 'env' };

  const spec = SPECS[sub];
  const wanted = normalizeBaseUrl(opts.configuredBaseUrl);
  if (auth.baseUrl && wanted && wanted.replace(/\/+$/, '') !== auth.baseUrl.replace(/\/+$/, '')) {
    return {
      source: 'env',
      conflict:
        `an imported ${sub} subscription credential was NOT used: it is valid only at ` +
        `${auth.baseUrl}, but baseUrl is set to ${wanted}. Sending it elsewhere would disclose ` +
        `the token, so Shadow kept it local. Clear baseUrl (or unset it for this model) to use the subscription.`,
    };
  }
  return {
    bearer: auth.bearer,
    baseUrl: auth.baseUrl,
    extraHeaders: auth.extraHeaders,
    wire: spec.subscriptionWire,
    expiresAt: auth.expiresAt,
    source: 'subscription',
    subProvider: sub,
  };
}

/** API key: env first, then store; with allowImport, subscription/OAuth import may supply a bearer. */
export function resolveApiKey(provider: string, opts: ResolveKeyOpts = {}): string | undefined {
  // Delegates so the bearer can never be obtained WITHOUT the endpoint-binding check that guards
  // the subscription tier. A caller that needs the binding itself (to send the headers and the wire
  // that go with the token) uses `resolveProviderCredential`; a caller that only needs a bearer —
  // a presence check, a sub-agent — gets one that is known not to be bound somewhere else.
  return resolveProviderCredential(provider, opts).bearer;
}

/** Bearer token: env (ANTHROPIC_AUTH_TOKEN), then the credentials store. */
export function resolveAuthToken(provider: string, slot?: string): string | undefined {
  if (slot) return getCredential(slot)?.authToken; // vault-only, same no-fallback rule as above
  if (provider === 'anthropic') {
    return process.env.ANTHROPIC_AUTH_TOKEN || getCredential('anthropic')?.authToken;
  }
  return undefined;
}

/** Where a resolved model credential came from — useful for `/provider` and doctor output. */
export type CredSource = 'credRef' | 'inline' | 'provider' | 'connection';

export type EntryCredential =
  | { ok: true; apiKey?: string; authToken?: string; source: CredSource }
  | { ok: false; reason: 'locked' | 'missing'; slot: string };

/**
 * Resolve the credential for one model preset. This is the single place the precedence lives,
 * replacing four copies of `entry?.apiKey ?? resolveApiKey(...)`.
 *
 * Order:
 *  1. `credRef` → the vault slot, and NOTHING else. If the vault is locked or the slot is empty
 *     this FAILS rather than falling through — a fall-through would send the generic adapter key
 *     (or `OPENAI_API_KEY`) to the preset's own `baseUrl`, i.e. disclose your OpenAI key to
 *     api.z.ai or a LAN box. A visible failure is strictly better than a silent leak.
 *  2. Inline `apiKey`/`authToken` on the entry — the legacy, pre-migration path. Still honoured
 *     so an unmigrated config keeps working.
 *  3. The provider-level resolution (env, then adapter slot) for presets that carry no key.
 */
export function resolveEntryCredential(
  entry: { provider?: string; apiKey?: string; authToken?: string; credRef?: string; connection?: AccountConnection } | undefined,
  opts: { vaultIsLocked?: boolean } = {},
): EntryCredential {
  if (entry?.connection) return { ok: true, source: 'connection' };
  const provider = entry?.provider ?? 'openai';
  if (entry?.credRef) {
    const slot = entry.credRef;
    if (getCredential(slot)?.noAuth === true) return { ok: true, source: 'credRef' };
    const apiKey = resolveApiKey(provider, { slot });
    const authToken = resolveAuthToken(provider, slot);
    if (apiKey || authToken) return { ok: true, apiKey, authToken, source: 'credRef' };
    return { ok: false, reason: opts.vaultIsLocked ? 'locked' : 'missing', slot };
  }
  if (entry?.apiKey || entry?.authToken) {
    return { ok: true, apiKey: entry.apiKey, authToken: entry.authToken, source: 'inline' };
  }
  return {
    ok: true,
    apiKey: resolveApiKey(provider),
    authToken: resolveAuthToken(provider),
    source: 'provider',
  };
}

/** Base URL precedence: explicit (flag/config/global) > env > credentials store. */
export function resolveBaseUrl(provider: string, configured?: string, connection?: AccountConnection): string | undefined {
  if (connection) return connection.kind === 'chatgpt' ? 'https://api.openai.com/v1' : undefined;
  // Normalize so a poisoned value (e.g. bracket-wrapped from the onboarding hint) is
  // ignored rather than returned first and breaking every request.
  const clean = normalizeBaseUrl(configured);
  if (clean) return clean;
  if (provider === 'anthropic')
    return normalizeBaseUrl(process.env.ANTHROPIC_BASE_URL) ?? normalizeBaseUrl(getCredential('anthropic')?.baseUrl);
  if (provider === 'openai')
    return normalizeBaseUrl(process.env.OPENAI_BASE_URL) ?? normalizeBaseUrl(getCredential('openai')?.baseUrl);
  return undefined;
}

function prune(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * Resolve a trusted profile's `model` against the trusted GLOBAL model-preset list. A project
 * `models[]` array remains useful for ordinary project model suggestions, but it cannot satisfy a
 * global profile label: otherwise a cloned repo could shadow that label and redirect the profile.
 * Return the fully validated entry so bootstrap receives its credentials/capabilities too.
 */
function findProfileModelPreset(globalModels: readonly ModelEntry[], target: string): ModelEntry | undefined {
  const want = target.trim().toLowerCase();
  if (!want) return undefined;
  for (const entry of globalModels) {
    if (entry.model.trim().toLowerCase() === want || entry.label.trim().toLowerCase() === want) return entry;
  }
  return undefined;
}

function deepMerge(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    // Prototype-pollution guard: JSON.parse keeps "__proto__" as an OWN enumerable key, and
    // `out["__proto__"] = v` would invoke the setter and pollute the merged object's prototype —
    // which zod then reads back, letting `{"nested": {"__proto__": {...}}}` in an untrusted
    // project file smuggle keys past the PROJECT_UNTRUSTED_KEYS strip. Never merge these keys.
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === 'object' &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

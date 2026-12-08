<p align="center">
  <img src="docs/assets/banner.png" alt="Shadow — the security-first terminal agent. Zero telemetry. Full control. Your machine." width="100%">
</p>

<p align="center">
  <a href="https://github.com/Blackfrost-AI/Shadow_CLI/releases"><img src="https://img.shields.io/badge/release-v13.1.0-7fb4d8?style=flat-square" alt="Release v13.1.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.19.0-3c873a?style=flat-square" alt="Node ≥ 22.19.0">
  <img src="https://img.shields.io/badge/telemetry-zero-2ea043?style=flat-square" alt="Zero telemetry">
  <img src="https://img.shields.io/badge/providers-any-8b949e?style=flat-square" alt="Provider-neutral">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT license"></a>
</p>

# Shadow CLI

Current build: **`v13.1.0`** — long-horizon coding (`--long-horizon`, `--max-wall-sec 0`, 72h default backstop, 2h foreground shell/consultation ceilings, mid-session OAuth refresh), operator-tunable cybersecurity engagement auth & scope (`/ops scope`, `/ops auth`, authorized `http_probe`, offline `auditor`, OSV lockfile batch scanning, `bin_recon` hashes/entropy/strings, ELF/PE `patch_bytes`), Ghostty OSC 8 clickable links + inline image transcoding + `Ctrl+V` clipboard screenshots, security/sandbox/offline hardening, and 100% pure `pi-tui` Shadow consolidation (retiring legacy Ink/React and `describe_media`, −26k net lines). Local-first and zero-telemetry throughout; the only network paths are brokered, receipted, and policy-gated.

Shadow is a local-first, provider-neutral security, coding, and ML engineering agent. Its built-in
Security foundation covers investigation, hardening, incident response, defensive automation, secure
coding, and the systems work those tasks require. It connects a model you choose to tools that read,
edit, search, and run commands in your workspace. Permissions, budgets, session history, and
connection receipts stay under your control. Shadow requires no Shadow account and includes no
telemetry service.

**Built for security, coding, and ML engineers who want zero telemetry and full control.** Every
model call goes to the endpoint *you* configure; every network request is brokered, receipted, and
can be switched off entirely with `--offline`. Nothing phones home.

## What's new in v13.1.0

- **Long-horizon coding & 6-hour clock fix.** Raised the `maxIterations: 0` default wall-clock backstop from 6h to **72h**; added `--long-horizon` / `SHADOW_LONG_HORIZON=1` (unlimited iterations, no wall-clock stop, 6h sub-agent headroom) and `--max-wall-sec 0` / `SHADOW_MAX_WALL_SEC=0`; raised foreground `run_shell` and consultation ceilings to 2h; added mid-session OAuth token refresh for long imported Codex runs; and surfaced clear wall-clock/budget ceiling diagnostics.
- **Operator-tunable cybersecurity engagement auth & `http_probe`.** Added `/ops scope` (`local-app`, `lab`, `web-engagement`, `offline-audit` presets, targets, exclusions, network/local toggles) and `/ops auth` (0600 masked target auth headers never echoed into transcripts). Added the deferred `http_probe` tool (raw headers, `Set-Cookie` flag audit, CSP/HSTS/CORS security headers, manual redirects, DNS-pinned `shadowFetch`, automatic in-scope auth attachment, and zero-friction loopback probing for locally built apps even under `--offline`). Fixed offline `auditor` dispatch.
- **Cyber toolbelt upgrades.** Added OSV lockfile batch scanning (`package-lock.json`, `requirements.txt`, `go.mod`, `Cargo.lock`) via `api.osv.dev/v1/querybatch`, `bin_recon` `hashes`/`entropy`/`strings` (ASCII + UTF-16LE + packing detection), and Mach-O + ELF + PE support in `patch_bytes`.
- **Ghostty links, inline images, clipboard screenshots & TUI polish.** Fixed OSC 8 clickable hyperlinks across Ghostty/Kitty/WezTerm/Alacritty/Warp/Zed and hard-wrapped lines; auto-linked bare URLs in markdown; wired JPEG/WebP/TIFF→PNG transcoding for inline images with reliable OS viewer fallback; added `/image` and `Ctrl+V` clipboard screenshot paste; retired the overlapping legacy vision plugin (`describe_media`) in favor of native multimodal API vision; and framed `ActivityPanel` + fixed `/activity <id>`, picker clicks, dialogs, and work browser polish.
- **Security, sandbox & offline hardening.** Made `formatters` global-only and blocked untrusted Prettier JS/TS configs; masked secret files in all `bwrap` sandbox modes and expanded macOS Seatbelt realpaths; armed the offline wall before `resolveAutoModel`; kept local `--base-url` fallback isolated from cloud providers; sandboxed `semgrep`; fixed multi-line private-key detection in `secrets_scan`; and quarantined `osv`/`ops-enrich`/`http-probe` under `egress.mode='enforce'`.
- **Pure `pi-tui` Shadow consolidation.** Consolidated to a single `main` branch, removed the legacy Ink/React renderer (`ink`, `react`, `@types/react`, `ink-testing-library` and 40 dead source files / 60 legacy test files, −26k net lines), and renamed internal layout symbols to Shadow.

## What's new in v13.0.1

- **`/goal` and plan-mode deadlock fix.** Plan mode now allows `write_file`, `edit_file`, and
  `multi_edit` strictly inside `<workspace>/plans/*.md` (while keeping path traversal, config edits,
  and all non-plan writes blocked) and automatically parses `# Title` and `- [ ]` / `## Tasks` into
  `PlanModeState` and mission tasks. `plan_write` tolerates common model parameter aliases
  (`content`/`plan`/`markdown`/`text`, `steps`, object tasks, >24 tasks, missing `title`, long
  titles), falls back cleanly to in-memory recording if disk writes fail, and `exit_plan_mode`
  accepts inline plan fields while rendering the real plan title, path, summary, and tasks in the
  approval dialog instead of `exit_plan_mode {}`. `/plan` and `/goal` are now `liveSafe` mid-turn
  on both Pi and Ink renderers, `/goal clear` exits active plan mode, and `/plan off`, `Shift+Tab`,
  `/goal clear`, and `/clear` persist `planMode: false`.

## What's new in v13.0.0

- **1M self-hosted context auto-scaling & server-governed sampling.** Removed the forced
  `temperature: 1.0` default so self-hosted servers' own `generation_config.json` governs sampling
  unless explicitly overridden (`temperature`, `topP`, `presencePenalty`, `repetitionPenalty`).
  Remote and local `selfHosted: true` endpoints now probe `/models`, `/props`, and `/v1/models`
  with auth headers and auto-scale context budgets up to 1M tokens when unpinned.
- **KV prefix caching & turn-scoped reasoning replay.** Enabled `promptCaching` on OpenAI Chat
  Completions and Responses adapters, moved volatile system suffixes to the trailing message,
  cached monotonic deferred tool schemas, defaulted `reasoningRoundtrip` to `'turn'` with
  wire-observed self-hosted reasoning capture/replay for aliased models, and added hysteresis-batched
  `microcompact()` with per-turn `call_0` pairing.
- **In-stream repetition loop breaker & transport hardening.** Added an O(1) `StreamLoopBreaker`
  that aborts runaway JSON escape sequences, periodic block loops, and `<think>` hesitation loops
  in-flight instead of burning 128K output tokens, plus string-aware tool-JSON repair (never
  corrupts Python `True`/`False`/`None` inside code strings), keepalive dead-stream detection, and
  `{ provider, baseUrl, selfHosted }`-isolated fallback routing.
- **Live sub-agent reviewers & race-free completion.** Fixed premature `failed` artifact finalization
  on steer-promoted background sub-agents, raised `max_iterations` salvage headroom to `8192` tokens
  (`effort: 'low'`), added live `iter N/M` progress in the sub-agent panel, explicit terminal stop
  directives in `<task-notification>` payloads, and Loop Guard v3 hardening.
- **Zero session `.jsonl` bloat & fast tool ergonomics.** Switched in-place microcompaction writes
  to patched delta snapshots with no-op deduplication, decoupled `WorkCenter` from JSONL full
  rewrites, added `headTailClamp()` (head + error tail + log path) and strict foreground kill on
  `Esc`/`Ctrl+C` in `run_shell`, windowed reads up to 100 MB in `read_file`, prefix/suffix-stripped
  large-file diffs, `snake_case`-safe Markdown, and indentation-preserving fuzzy patches.
- **Shadow TUI (`pi-tui@1.8.0`) & fast minified binaries.** Upgraded to `@earendil-works/pi-tui`
  `1.8.0` with inline permission diffs, Kitty CSI-u & mouse wheel across all overlays, parallel live
  tool HUD, 2s cached ops HUD, OSC progress/program status, lazy React/Ink loading, minified
  standalone binaries (`0.11s` cold start), and pure Shadow branding (compact `SHADOW` fallback
  banner and true-black `/theme shadow` default).

Recent releases also landed **mid-turn `<task-notification>` delivery & Loop Guard v3** (`v12.1.1`),
**uniform CLI/TUI slash commands** (`v12.1.0`), and the **v12 security ops graph & toolbelt**
(`ops_graph`, `ops_writeback`, `ops_dispatch`, `ops_enrich`, `secrets_scan`, `osv_query`,
`sast_scan`, `bin_recon`). See the [changelog](CHANGELOG.md) for the full history.

## The terminal

Shadow's default terminal is a full-screen conversation with search, prompt navigation, inline
permission diffs, a compact session footer, and a pinned composer. Start this checkout with
`npm start` after building. New installations start on `/theme shadow` (true black, colorblind-safe
accents); saved themes remain active. `SHADOW_TUI=ink npm start` retains the compatibility renderer.
The [terminal contract](docs/TERMINAL_RENDERERS.md) lists commands, keys, and migration decisions.

Shadow names conversations from their opening prompt and shows the active name in the terminal
title. Find names through `/resume`, or use `/rename Website launch` to choose one. `/new` keeps the
previous named conversation available to resume.

## What Shadow does

- Runs coding tasks interactively in the terminal or through `--task`.
- Connects to ChatGPT/Claude subscriptions, API providers, and self-hosted model endpoints.
- Supports workspace edits, shell commands, tool approvals, plan mode, and bounded agent runs.
- Keeps sessions, checkpoints, memory, and context compaction for ongoing work.
- Loads trusted local harness add-ons for new sessions without choosing or restricting your endpoint.
- Uses `/learn` to prepare evidence-linked local skill candidates for explicit operator review and activation.
- Extends the runtime with MCP servers, skills, and data-only plugins.
- Offers a local web companion through `shadow web` and an ACP editor bridge through `shadow acp`.
- Provides live `/work`, durable `/jobs`, retained worktree artifacts, scoped `/review`,
  profile-based `/consult`, and bounded `/team` workflows — see the
  [collaboration guide](docs/COLLABORATION.md).

## Install

The public installers download standalone binaries and verify their signed checksums (ECDSA P-256,
pinned public key) before anything is placed on your PATH.

Shadow's website and installers are at [blackfrostai.com/shadow](https://blackfrostai.com/shadow).
The latest signed binary release is [v13.1.0](https://github.com/Blackfrost-AI/Shadow_CLI/releases/tag/v13.1.0).
Existing standalone installations can upgrade with `shadow update`.

macOS / Linux:

```sh
curl -fsSL https://blackfrostai.com/shadow/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://blackfrostai.com/shadow/install.ps1 | iex
```

For development or a source installation, use Node **22.19.0 or newer** and npm:

```sh
npm ci
npm run build
node dist/index.js --help
```

Standalone-binary development uses Bun **1.4.2**: `npm run build:binary`. Set `BUN` to a
compatible executable if it is not on your PATH. Run tests with Node (`npm test`), never Bun.

## Start a session

```sh
shadow onboard
shadow
```

`shadow onboard` opens local browser setup: connect an endpoint, discover and select models, then
verify and save into the encrypted vault. First-run interactive sessions open the same flow. Use
`shadow onboard --terminal` (also `--cli`) for terminal-only setup, including **Subscription account**
for ChatGPT / official Claude Code sign-in and **Local file** for GGUF / MLX. `shadow onboard --no-open`
prints a local URL without launching a browser; on SSH, forward its loopback port. Subscription setup
runs in the terminal. Subscription connections keep their selected account and never automatically
fall back to API billing. Environment variables and CLI flags can override other saved configuration;
the [user guide](docs/USER_GUIDE.md) explains the available settings and credential paths.

```sh
shadow --task "Explain the code in this workspace"
shadow web
shadow doctor
shadow doctor --privacy
```

To exercise the source checkout without a model endpoint:

```sh
node dist/index.js --provider mock --model mock-1 --task "Hello"
```

## Permissions and privacy

The default autonomy level is `auto-edit`. Use `--autonomy manual` for explicit tool approvals.
`--autonomy full` grants broader filesystem and shell access; `--yolo` also waives the destructive
command denylist. Choose these modes with their actual authority in mind.

Provider requests send conversation data and authentication to your configured endpoint. Optional
web tools, MCP servers, plugin operations, and updates have their own network behavior. Use
`shadow doctor --privacy`, `shadow egress`, and `--offline` to inspect or restrict it.
Claude subscription requests run through your installed official Claude Code engine, which owns
its credentials and network connections. Shadow disables its nonessential traffic; those child-process
sockets are outside Shadow's fetch receipt. See the [subscription guide](docs/USER_GUIDE.md#subscription-accounts).

The [threat model](docs/security/THREAT_MODEL.md) describes the workspace jail, sandbox, approvals,
credential storage, egress policy, and their limits. OS sandbox support differs by platform.

## Documentation

- [User guide](docs/USER_GUIDE.md): workflows, configuration, keys, and commands.
- [Terminal renderers](docs/TERMINAL_RENDERERS.md): Shadow fullscreen layout, command/key matrix, and Ink migration paths.
- [Self-hosting](docs/SELF_HOSTING.md): local endpoints and the web companion.
- [Model compatibility](docs/COMPAT_MATRIX.md): recorded provider and model checks.
- [Collaboration](docs/COLLABORATION.md): bounded multi-agent work.
- [Threat model](docs/security/THREAT_MODEL.md): trust boundaries and defenses.
- [Vision](docs/VISION.md): connect a vision endpoint.
- [Testing](docs/TESTING.md): test runner and verification details.
- [Release assessment](docs/RELEASE_ASSESSMENT_2026-09-27.md): cleanup record, blockers, and makeover plan.
- [Documentation index](docs/README.md): current guides, security material, and historical records.
- [Changelog](CHANGELOG.md): prior release history and unreleased cleanup.

## Development

```sh
npm run typecheck
npm run typecheck:all
npm run lint
npm test
npm run build
npm run check:release-gate
```

Run tests with `npm test`. The suite relies on Node honoring its isolated test homes; running
`bun test` can operate on real credential files. Bun is used separately to compile standalone
binaries with `npm run build:binary`.

The private working repository and public source mirror have separate histories. Follow the
internal release procedure before publishing; the assessment records the current remote problem
and the checks needed to establish a reliable release process.

## License

[MIT](LICENSE).
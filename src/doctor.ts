import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { platform } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { providerDiagnostic } from './doctor/provider.js';
import { vaultExists } from './auth/vault.js';
import { DEV_UNRESTRICTED } from './buildProfile.js';
import { GLOBAL_DIR } from './state/globalStore.js';
import { sandboxConfinement } from './safety/sandbox.js';
import { SessionLog } from './state/session.js';
import { planRetention, formatBytes, ARCHIVE_DIRNAME } from './state/retention.js';
import { buildLayoutPanel, formatLayoutPanel, type LayoutRow } from './config/configInit.js';

export type DoctorSeverity = 'error' | 'warn' | 'info';

export interface DoctorCheck {
  id: string;
  ok: boolean;
  severity: DoctorSeverity;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
  /** ~/.shadow layout panel (present since the blank-config report). */
  layout?: LayoutRow[];
}

/** Matches package.json engines; standalone binaries use their bundled Bun runtime. */
export function runtimeSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 19);
}

/** Run environment diagnostics (Claude `/doctor` parity baseline). */
export function runDoctor(cwd: string): DoctorReport {
  const checks: DoctorCheck[] = [];

  checks.push({
    id: 'node',
    ok: Boolean(process.versions.bun) || runtimeSupported(process.versions.node),
    severity: 'error',
    detail: process.versions.bun
      ? `Bundled Bun ${process.versions.bun} — no separate Node installation needed`
      : `Node ${process.versions.node} (require ≥22.19.0)`,
  });

  let rgOk = false;
  try {
    execFileSync('rg', ['--version'], { stdio: 'ignore' });
    rgOk = true;
  } catch {
    /* fallback grep in tools */
  }
  checks.push({
    id: 'rg',
    ok: rgOk,
    severity: 'warn',
    detail: rgOk ? 'ripgrep available' : 'ripgrep not in PATH — grep tool uses slower Node fallback',
  });

  const plat = platform();
  if (plat === 'darwin') {
    const present = existsSync('/usr/bin/sandbox-exec');
    checks.push({
      id: 'sandbox-tool',
      ok: present,
      severity: 'info',
      detail: present ? 'sandbox-exec present (ready when guardrails on)' : 'sandbox-exec missing — OS sandbox unavailable',
    });
  } else if (plat === 'linux') {
    let present = false;
    try {
      execFileSync('bwrap', ['--version'], { stdio: 'ignore' });
      present = true;
    } catch {
      /* no bwrap */
    }
    checks.push({
      id: 'sandbox-tool',
      ok: present,
      severity: 'info',
      detail: present ? 'bubblewrap present (ready when guardrails on)' : 'bwrap not installed — OS sandbox unavailable on Linux',
    });
  } else {
    let wsl = false;
    try {
      execFileSync('wsl.exe', ['--status'], { stdio: 'ignore' });
      wsl = true;
    } catch {
      /* no WSL2 reachable */
    }
    checks.push({
      id: 'sandbox-tool',
      ok: false,
      severity: 'warn',
      detail: wsl
        ? 'Windows: no native OS sandbox — run inside WSL2 with bubblewrap for confined run_shell/sample_run'
        : 'Windows: no OS sandbox — run_shell, MCP children and sample_run run UNCONFINED',
    });
  }

  if (existsSync(GLOBAL_DIR)) {
    const mode = statSync(GLOBAL_DIR).mode & 0o777;
    checks.push({
      id: 'global-dir',
      ok: mode <= 0o700,
      severity: 'error',
      detail:
        mode <= 0o700
          ? `~/.shadow permissions ok (0${mode.toString(8)})`
          : `~/.shadow too permissive (0${mode.toString(8)}); want ≤0700`,
    });
  } else {
    checks.push({
      id: 'global-dir',
      ok: true,
      severity: 'info',
      detail: '~/.shadow not created yet (appears after first onboard)',
    });
  }

  const credsPath = join(GLOBAL_DIR, 'credentials.json');
  if (existsSync(credsPath)) {
    const mode = statSync(credsPath).mode & 0o777;
    checks.push({
      id: 'credentials',
      ok: mode <= 0o600,
      severity: 'error',
      detail:
        mode <= 0o600
          ? `credentials.json permissions ok (0${mode.toString(8)})`
          : `credentials.json too permissive (0${mode.toString(8)}); want ≤0600`,
    });
  } else {
    checks.push({
      id: 'credentials',
      ok: true,
      severity: 'info',
      detail: vaultExists()
        ? 'encrypted credential vault present'
        : 'no stored credentials — keyless model servers do not need them',
    });
  }

  let cfg;
  try {
    cfg = loadConfig(cwd);
  } catch (e) {
    checks.push({
      id: 'config',
      ok: false,
      severity: 'error',
      detail: `config invalid: ${(e as Error).message}`,
    });
    return finalize(checks);
  }

  const provider = providerDiagnostic(cfg);
  checks.push({
    id: 'provider',
    ok: provider.ok,
    severity: provider.ok ? 'info' : 'warn',
    detail: provider.detail,
  });

  const mcpNames = Object.keys(cfg.mcpServers ?? {});
  checks.push({
    id: 'mcp',
    ok: true,
    severity: 'info',
    detail: mcpNames.length ? `MCP: ${mcpNames.join(', ')}` : 'no MCP servers configured (optional)',
  });

  const guardrailsOn = process.env.SHADOW_GUARDRAILS === 'on';
  const yoloActive = process.argv.includes('--yolo') || process.argv.includes('--nuke') || process.argv.includes('--dangerously-skip-permissions');
  checks.push({
    id: 'guardrails',
    ok: true,
    severity: 'info',
    detail: yoloActive
      ? ' --yolo active: jail + OS sandbox + most guards OFF (full unrestricted). --yolo is the sandbox-off flag.'
      : guardrailsOn
        ? 'SHADOW_GUARDRAILS=on — jail + OS sandbox enabled for this run'
        : DEV_UNRESTRICTED
          ? 'dev default: jail + OS sandbox OFF (buildProfile DEV_UNRESTRICTED=true). Use SHADOW_GUARDRAILS=on to test hardened mode'
          : 'buildProfile DEV_UNRESTRICTED=false — guardrails enabled by default',
  });

  // P2-12 — the persistent confinement state: what run_shell will ACTUALLY run under this
  // session's config, and what the failure policy does about a missing sandbox tool.
  const confinement = sandboxConfinement(cfg.sandbox);
  checks.push({
    id: 'sandbox-policy',
    ok: confinement !== 'unconfined',
    severity: confinement === 'unconfined' ? 'warn' : 'info',
    detail:
      confinement === 'off'
        ? `run_shell confinement: OFF by config/flag (sandbox: 'off') — no OS sandbox applied`
        : confinement === 'confined'
          ? `run_shell confinement: ON (sandbox: auto, host tool present) · failure policy ${cfg.sandboxFailurePolicy}`
          : `run_shell confinement: UNAVAILABLE — sandbox requested but no host tool; failure policy '${cfg.sandboxFailurePolicy}' ` +
            (cfg.sandboxFailurePolicy === 'warn'
              ? '(runs unconfined with a warning only)'
              : '(unconfined run_shell stops at the approval gate)'),
  });

  // P2-13 — session-log retention: DRY-RUN, so the user sees exactly what a sweep would move
  // BEFORE any pruning happens. Opt-in (no keys set → retention is off and nothing is touched);
  // the real sweep runs at session start and only ever ARCHIVES to sessions/.archive — never
  // deletes — so this check is informational (ok: true) rather than a pass/fail gate.
  {
    const days = cfg.sessionRetentionDays;
    const keep = cfg.sessionRetentionKeep;
    const configured = days != null || keep != null;
    let detail: string;
    if (!configured) {
      detail = 'session retention off — logs kept forever (set sessionRetentionDays / sessionRetentionKeep in ~/.shadow/config.json to enable)';
    } else {
      const rules = [
        days != null ? `older than ${days}d` : null,
        keep != null ? `keep newest ${keep}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      let plan: ReturnType<typeof planRetention> = [];
      try {
        plan = planRetention(cwd, cfg);
      } catch {
        /* a sessions dir that cannot be read just reports zero candidates */
      }
      const bytes = plan.reduce((a, c) => a + c.size, 0);
      const total = (() => {
        try {
          return SessionLog.list(cwd).length;
        } catch {
          return 0;
        }
      })();
      detail = plan.length
        ? `session retention (${rules}): ${plan.length} of ${total} log(s), ${formatBytes(bytes)}, would ARCHIVE to sessions/${ARCHIVE_DIRNAME}/ on next session start (never deleted)`
        : `session retention (${rules}): nothing to archive right now (${total} log(s) on disk)`;
    }
    checks.push({ id: 'retention', ok: true, severity: 'info', detail });
  }

  return finalize(checks, buildLayoutPanel(GLOBAL_DIR));
}

function finalize(checks: DoctorCheck[], layout?: LayoutRow[]): DoctorReport {
  const ok = checks.filter((c) => c.severity === 'error').every((c) => c.ok);
  return { ok, checks, layout };
}

export function formatDoctorReport(report: DoctorReport, version: string): string {
  const lines = [`shadow doctor ${version}`, ''];
  for (const c of report.checks) {
    const mark = c.ok ? '✓' : c.severity === 'warn' ? '⚠' : '✗';
    const label = c.ok ? 'ok' : c.severity === 'warn' ? 'warn' : 'fail';
    lines.push(`  ${mark} [${label}] ${c.id}: ${c.detail}`);
  }
  lines.push('');
  lines.push(report.ok ? 'All critical checks passed.' : 'One or more critical checks failed.');
  if (report.layout && report.layout.length > 0) {
    lines.push('');
    lines.push(formatLayoutPanel(GLOBAL_DIR, report.layout));
  }
  return lines.join('\n');
}

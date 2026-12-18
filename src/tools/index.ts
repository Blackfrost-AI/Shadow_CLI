import type { ToolRegistry } from './registry.js';
import { readFile } from './readFile.js';
import { viewImage } from './viewImage.js';
import { writeFile } from './writeFile.js';
import { editFile } from './editFile.js';
import { multiEdit } from './multiEdit.js';
import { applyPatch } from './applyPatch.js';
import { grep } from './grep.js';
import { glob } from './glob.js';
import { makeRunShell } from './runShell.js';
import { BgRegistry, makeBashOutput, makeKillShell } from './bgShell.js';
import { webFetch } from './webFetch.js';
import { webSearch } from './webSearch.js';
import { makeWorktreeCreateTool, makeWorktreeRemoveTool, makeWorktreeListTool } from './worktree.js';
import { binRecon } from './binRecon.js';
import { patchBytes } from './patchBytes.js';
import { sampleRun } from './sampleRun.js';
import { targetSnapshot } from './targetSnapshot.js';
import { engagementOps } from './engagementOps.js';
import { inferRecon } from './inferRecon.js';
import { inferCapacity } from './inferCapacity.js';
import { secretsScan } from './secretsScan.js';
import { osvQuery } from './osvQuery.js';
import { sastScan } from './sastScan.js';
import { httpProbe } from './httpProbe.js';
import { makeWatcherTool } from './watcherTool.js';
import type { WatcherRegistry } from '../agent/watcher.js';

export {
  makeEnterPlanModeTool,
  makePlanWriteTool,
  makeExitPlanModeTool,
  type PlanData,
} from './planModeTools.js';
export { makeAskUserQuestionTool } from './askUser.js';
export { makeMissionUpdateTool, type MissionUpdateData } from './missionTools.js';
export { makeSkillTool } from './skillTool.js';
export { makeSkillManageTool } from './skillManage.js';
export { makeRepositoryContextTool } from './repositoryContext.js';
export { makeScheduleWakeupTool } from './scheduleWakeup.js';
export { makeWatcherTool } from './watcherTool.js';
export { makeAgentTool, type AgentToolDeps } from './agentTool.js';
export { makeToolSearch } from './toolSearch.js';
export { makeDeferredInvokeTool, deferredInvokeInputSchema } from './deferredInvoke.js';
export { makeRunCodeTool } from './runCode.js';

export { readFile } from './readFile.js';
export { viewImage } from './viewImage.js';
export { writeFile } from './writeFile.js';
export { editFile } from './editFile.js';
export { multiEdit } from './multiEdit.js';
export { applyPatch } from './applyPatch.js';
export { grep } from './grep.js';
export { glob } from './glob.js';
export { makeRunShell, runShell } from './runShell.js';
export { BgRegistry, makeBashOutput, makeKillShell } from './bgShell.js';
export { webFetch } from './webFetch.js';
export { webSearch } from './webSearch.js';
export { makeWorktreeCreateTool, makeWorktreeRemoveTool, makeWorktreeListTool } from './worktree.js';

/**
 * Register the built-in tool layer: read_file, write_file, edit_file, grep, glob
 * and run_shell, plus the network tools web_fetch + web_search (unless
 * `opts.network === false`). `opts.denylist` is threaded into run_shell so the
 * catastrophic-command guard can be plugged in at registration time, and
 * `opts.shellEnvAllowlist` / `opts.shellTimeoutMs` carry the config controls.
 */
export function registerBuiltinTools(
  registry: ToolRegistry,
  opts: {
    denylist?: (cmd: string) => string | null;
    network?: boolean;
    shellEnvAllowlist?: readonly string[];
    shellTimeoutMs?: number;
    sandbox?: 'auto' | 'off';
    sandboxNetwork?: boolean;
    /** Background-shell registry; pass one to enable run_in_background + bash_output/kill_shell. */
    bg?: BgRegistry;
    /** Detached watcher registry; pass one to enable the `watcher` tool (survives the session). */
    watchers?: WatcherRegistry;
    /** Register native multimodal `view_image`. Default true; set false when active model explicitly declares `capabilities.vision: false`. */
    vision?: boolean;
  } = {},
): void {
  const bg = opts.bg ?? new BgRegistry();
  registry.register(readFile);
  if (opts.vision !== false) registry.register(viewImage);
  registry.register(writeFile);
  registry.register(editFile);
  registry.register(multiEdit);
  registry.register(applyPatch);
  registry.register(grep);
  registry.register(glob);
  registry.register(
    makeRunShell({
      denylist: opts.denylist,
      envAllowlist: opts.shellEnvAllowlist,
      defaultTimeoutMs: opts.shellTimeoutMs,
      sandbox: opts.sandbox,
      allowNetwork: opts.sandboxNetwork,
      bg,
    }),
  );
  registry.register(makeBashOutput(bg));
  registry.register(makeKillShell(bg));
  if (opts.network !== false) {
    registry.register(webFetch);
    registry.register(webSearch);
    registry.register(osvQuery);
  }
  // Worktree tools for agent isolation parity (always available; used by agent and direct)
  registry.register(makeWorktreeCreateTool());
  registry.register(makeWorktreeRemoveTool());
  registry.register(makeWorktreeListTool());
  // Phase 1 redteam toolbelt (facts-only; receipts in the SQL evidence ledger)
  registry.register(binRecon);
  registry.register(patchBytes);
  registry.register(sampleRun);
  registry.register(targetSnapshot);
  // Phase 2 targeting doctrine (F3EAD engagement state machine)
  registry.register(engagementOps);
  // Self-hosted inference toolbelt: read-only recon + capacity arithmetic. Deferred, so they cost
  // nothing in the default schema and are found via tool_search. Neither loads or runs a model.
  registry.register(inferRecon);
  registry.register(inferCapacity);
  // Security research toolbelt: masked secret sweep (read), local-first SAST scan,
  // and authorized HTTP/TLS probing (enforces operator /ops scope + offline wall; loopback works offline).
  // osv_query is registered under opts.network above so --offline never exposes it.
  registry.register(secretsScan);
  registry.register(sastScan);
  registry.register(httpProbe);
  // Detached watchers: registered only when the caller supplies a registry, because the registry is
  // workspace-scoped and this function has no workspace root of its own.
  if (opts.watchers) registry.register(makeWatcherTool(opts.watchers));
}

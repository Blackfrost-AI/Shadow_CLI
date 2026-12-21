import { createAgentSession, type AgentSession } from '../agent/bootstrap.js';
import { configuredContextWindow, detectServerContextWindow, ensureLocalServer, isLocalServedEntry } from '../gguf.js';
import { redactString } from '../util/redact.js';
import { stripAnsi } from '../util/lc.js';
import type { ShadowConfig } from '../config.js';
import type { Flags } from '../cli/flags.js';
import { defaultModelPatch } from '../config/modelPresets.js';
import { resolveJail } from './projects.js';
import { SessionStartupError, type AgentBuilder, type WebSession } from './registry.js';
import { readLatestWorkCenterSnapshot, recordWorkCenterSnapshot } from '../state/workCenterPersistence.js';
import { recordSessionHarnessBinding } from '../state/sessionHarnessBinding.js';
import {
  assertBlackboxHostHandle,
  assertBlackboxHostReadiness,
  BLACKBOX_HOST_TOOL,
  makeBlackboxHostRuntime,
  type BlackboxHostFactory,
  type BlackboxHostHandle,
} from './blackboxHost.js';

/**
 * The real `AgentBuilder` for browser sessions — the ONLY web file that imports bootstrap.ts.
 * Built lazily on the first prompt (see the registry), so `shadow web` boots instantly and a
 * locked vault or misconfigured provider fails THIS session, not the server.
 *
 * Three things the boot snapshot buys (§8 Q3): the mcpServers + model presets are captured at
 * server start, never re-read from disk at build time, so a `POST /api/mcp` between boot and the
 * first prompt cannot inject a spawn command into this build. The allowlist (resolveJail) is the
 * one thing read FRESH every build — a revocation must take effect immediately (no TOCTOU) — and
 * credentials resolve live inside createAgentSession, so one vault unlock in the UI unblocks every
 * pending session.
 */
export function makeAgentBuilder(deps: {
  bootConfig: ShadowConfig;
  installDir: string;
  /** Explicit opt-in. Absent means a visible unavailable blackbox_v1 tool, never legacy fallback. */
  blackboxHostFactory?: BlackboxHostFactory;
}): AgentBuilder {
  return async (session: WebSession) => {
    // FRESH allowlist re-read: throws if the project was removed since create(). Returns the
    // frozen, realpath-pinned jail that must reach buildLoopDeps (never session.displayPath).
    const jail = resolveJail(session.displayPath);

    const selector = session.model();
    // ACP exposes stable preset labels, while the older web create API may still provide a raw
    // model id. Resolve against the boot snapshot only: a config edit after server start must not
    // smuggle a new endpoint or credential into a lazily-built session. Passing lastPicked keeps
    // duplicate wire ids on different endpoints unambiguous all the way through bootstrap.
    const selectedEntry = selector
      ? deps.bootConfig.models.find((entry) => entry.label === selector)
        ?? deps.bootConfig.models.find((entry) => entry.model === selector)
      : undefined;
    const cfg: ShadowConfig = selectedEntry
      ? { ...deps.bootConfig, ...defaultModelPatch(selectedEntry) }
      : { ...deps.bootConfig, model: selector || deps.bootConfig.model };
    // WP-06: ACP session/new may supply extra MCP servers (validated by the ACP adapter). They
    // merge into the boot snapshot for THIS session only — a later POST /api/mcp still cannot
    // reach an already-built session.
    if (session.extraMcpServers && Object.keys(session.extraMcpServers).length > 0) {
      cfg.mcpServers = { ...cfg.mcpServers, ...(session.extraMcpServers as ShadowConfig['mcpServers']) };
    }

    // Route startup notices onto THIS session's bus (the stream redacts at the wire).
    const notice = (s: string): void => {
      const msg = stripAnsi(s).trim();
      if (msg) session.bus.emit({ type: 'finding', title: 'startup', body: msg, severity: 'info' });
    };
    // fail THROWS (never process.exit) so the server, the config UI and every other session keep
    // serving. The `(m) => never` annotation is written on the variable because TS only narrows
    // past a never-returning call when the type is spelled out.
    const fail: (message: string) => never = (message) => {
      throw new SessionStartupError(redactString(stripAnsi(message).trim()));
    };

    // Web sessions never widen the jail: unrestricted stays false and no resolveUnrestricted /
    // fs-root push is on this path (trap #6). All Flags are optional; the security-relevant ones
    // are pinned off explicitly.
    const webFlags: Flags = { yolo: false, noSandbox: false, offline: false };

    let agent: AgentSession | undefined;
    let blackboxHost: BlackboxHostHandle | undefined;
    let mcp: Array<{ stop(): void }> = [];
    try {
      const created = await createAgentSession({
        cfg,
        flags: webFlags,
        installDir: deps.installDir,
        cwd: jail.workspaceRoot,
        workspaceRoot: jail.workspaceRoot,
        additionalRoots: [...jail.additionalRoots, ...(session.additionalDirectories ?? [])],
        activeStyle: cfg.style,
        unrestricted: false,
        write: notice,
        fail,
        sessionId: session.id,
        lastPicked: selectedEntry,
        resumeSessionPath: session.resumeSessionPath,
        // The separate versioned host tool is planned even when unavailable. If a harness requires
        // it, the composed assertion below still rejects an absent/unready real host factory.
        deferredHarnessTools: deps.blackboxHostFactory ? [BLACKBOX_HOST_TOOL] : [],
        // Non-interactive local-model launch: no brew/TTY prompt behind a browser. A throw
        // propagates out as a startup failure and the unified cleanup below owns partial resources.
        launchLocalServer: async (entry, offline) => {
          if (!isLocalServedEntry(entry)) return null;
          const r = await ensureLocalServer(entry!, notice, { offline });
          return {
            provider: 'openai',
            baseUrl: r.baseUrl,
            apiKey: entry!.apiKey ?? 'sk-local',
            ctxWindow:
              (await detectServerContextWindow(r.baseUrl)) ?? configuredContextWindow(entry!) ?? 32_768,
          };
        },
      });
      agent = created;

      // A harness subtraction means no host resources are created for a hidden capability. Otherwise
      // register the explicit versioned tool, with an unavailable result when no factory was supplied.
      if (!agent.registry.isDenied(BLACKBOX_HOST_TOOL)) {
        if (deps.blackboxHostFactory) {
          if (session.origin !== 'web' && session.origin !== 'acp') {
            throw new Error('blackbox-v1 host factory requires a web or ACP session origin');
          }
          blackboxHost = await deps.blackboxHostFactory({
            sessionId: session.id,
            origin: session.origin,
            workspaceRoot: jail.workspaceRoot,
            additionalRoots: [...jail.additionalRoots, ...(session.additionalDirectories ?? [])],
            config: cfg,
            ...(session.abort?.signal ? { signal: session.abort.signal } : {}),
          });
          assertBlackboxHostHandle(blackboxHost);
        }
        const runtime = makeBlackboxHostRuntime(blackboxHost);
        blackboxHost = runtime.handle;
        agent.registry.register(runtime.tool);
      }

      // Registry presence alone is not host readiness. A harness that requires blackbox_v1 must not
      // accept the always-present unavailable stub; a configured handle must also remain ready live.
      const readyAgent = agent;
      const assertAgentReady = readyAgent.assertHarnessRuntimeReady;
      readyAgent.assertHarnessRuntimeReady = (): void => {
        assertAgentReady();
        assertBlackboxHostReadiness(
          readyAgent.harness.tools.required.includes(BLACKBOX_HOST_TOOL),
          blackboxHost,
        );
      };

      recordSessionHarnessBinding(agent.sessionLog.path, agent.harnessState);

      // connectMcp's FIRST production consumer. Uses the snapshot config, so the servers are the boot
      // set — never whatever a later POST /api/mcp wrote. Connection is inside the cleanup boundary.
      mcp = await agent.connectMcp();
      // Web intentionally exposes only the shared session tools plus its configured connectors and
      // the explicit versioned host boundary. Prove the package before accepting the first turn.
      agent.assertHarnessRuntimeReady();

      // Live task list on the wire (index.ts:todoList.onUpdate parity for the TUI). Without this
      // the browser todo dock never fills: the tool runs, "List updated" lands, but no `todo` event
      // ever reaches /events. No explicit detach needed — the todoList dies with the agent and the
      // bus dies with the session, so the listener's references drop with them on close().
      agent.todoList.onUpdate((items) => session.bus.emit({ type: 'todo', items }));
      // Live mission state (index.ts:mission.onUpdate parity for the TUI). The desktop renders the
      // pinned mission block from these events; without the listener `/goal` state exists only in
      // the loop's system prompt and never reaches the browser.
      agent.mission.onUpdate((mission) => session.bus.emit({ type: 'mission', mission }));
      session.bus.emit({ type: 'mission', mission: agent.mission.snapshot() });
      if (session.resumeSessionPath) session.workCenter?.restore(readLatestWorkCenterSnapshot(session.resumeSessionPath));
      session.workCenter?.syncTodos(agent.todoList.snapshot());
      if (session.workCenter) agent.bg.attachWorkCenter(session.workCenter);

      // Durable web transcript: the same bus→recordEvent contract the TUI/REPL wire at boot
      // (index.ts, tui.tsx). recordEvent drops per-token deltas (SKIP_EVENT_TYPES) and chains
      // snapshots, so the log stays compact; the in-memory SSE ring remains the browser's replay
      // source — this is the on-disk record, wired once per built session. Detached on close()
      // (registry) so a closed session writes nothing more.
      const detachEvents = session.bus.on((e) => {
        try {
          agent!.sessionLog.recordEvent(e);
        } catch {
          /* a logging failure must never break the bus */
        }
      });
      let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
      let latestSnapshot = session.workCenter?.snapshot();
      const detachWork = session.workCenter?.onUpdate((snapshot) => {
        latestSnapshot = snapshot;
        if (snapshotTimer) return;
        snapshotTimer = setTimeout(() => {
          snapshotTimer = undefined;
          if (latestSnapshot) recordWorkCenterSnapshot(agent!.sessionLog, latestSnapshot);
        }, 250);
      }) ?? (() => {});
      session.detachLog = () => {
        detachEvents();
        detachWork();
        if (snapshotTimer) clearTimeout(snapshotTimer);
      };
      if (session.resumeSessionPath && latestSnapshot) {
        recordWorkCenterSnapshot(agent.sessionLog, latestSnapshot);
      }

      return { agent, mcp, jail, ...(blackboxHost ? { blackboxHost } : {}) };
    } catch (error) {
      session.detachLog?.();
      session.detachLog = undefined;
      // The registry cannot dispose a handle that never reached its build result. This unified path
      // covers factory/readiness/MCP/setup failure; a factory that itself rejects must clean up any
      // partial acquisitions before rejecting.
      for (const client of mcp) {
        try { client.stop(); } catch { /* best-effort */ }
      }
      if (blackboxHost) {
        try { await blackboxHost.close(); } catch { /* best-effort */ }
      }
      if (agent) {
        try { agent.bg.killAll(); } catch { /* best-effort */ }
        try { agent.wakeup.clear(); } catch { /* best-effort */ }
        try { agent.sessionLog.close(); } catch { /* best-effort */ }
      }
      if (error instanceof SessionStartupError) throw error;
      throw new SessionStartupError(redactString(stripAnsi(
        error instanceof Error ? error.message : String(error),
      ).trim()));
    }
  };
}

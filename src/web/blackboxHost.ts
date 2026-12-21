import { z } from 'zod';
import type { ShadowConfig } from '../config.js';
import { fail, type Tool, type ToolContext, type ToolResult } from '../tools/types.js';

/**
 * Web/ACP's explicitly versioned hardened-host boundary. This is deliberately NOT the legacy
 * `conductor` tool: versionless and legacy-v1 calls keep their existing host behavior, and an
 * explicit blackbox-v1 call can never be reinterpreted as legacy work.
 */
export const BLACKBOX_HOST_TOOL = 'blackbox_v1' as const;

/**
 * Model-visible data only. The host handle injects the authenticated run capability, comparator
 * matrix, identities, and provider pool; none of that authority is accepted from model JSON.
 * Keeping bearer capabilities out of this envelope also keeps them out of approval rawInput and
 * display previews, which are rendered before Tool.run() is entered.
 */
export const blackboxHostInputSchema = z.object({
  version: z.literal('blackbox-v1'),
  task: z.string().min(1).max(64_000),
}).strict();
export type BlackboxHostInput = z.infer<typeof blackboxHostInputSchema>;

/** Handlers receive the real loop ToolContext, never a parallel approval/jail/budget path. */
export type BlackboxHostHandler = (
  input: BlackboxHostInput,
  ctx: ToolContext,
) => Promise<ToolResult>;

/** Startup-only session binding. Turn authority arrives later through ToolContext. */
export interface BlackboxHostFactoryContext {
  readonly sessionId: string;
  readonly origin: 'web' | 'acp';
  readonly workspaceRoot: string;
  readonly additionalRoots: readonly string[];
  readonly config: Readonly<ShadowConfig>;
  readonly signal?: AbortSignal;
}

/**
 * A configured host handle. Factories must clean up partially acquired resources if creation
 * rejects; once returned, the session registry solely owns close(). assertReady() is called at
 * lazy-build readiness and again before every invocation so revocation/missing dependencies fail
 * closed instead of leaving a permanently ready stub. Implementations must bind each run to this
 * session and inject host-selected capability/comparator authority themselves.
 */
export interface BlackboxHostHandle {
  readonly handler: BlackboxHostHandler;
  assertReady(): void;
  close(): void | Promise<void>;
}

export type BlackboxHostFactory = (
  context: BlackboxHostFactoryContext,
) => Promise<BlackboxHostHandle>;

/** A required harness capability may not be satisfied by the unavailable stub. */
export function assertBlackboxHostReadiness(
  required: boolean,
  handle: BlackboxHostHandle | undefined,
): void {
  if (required && !handle) {
    throw new Error('required tool blackbox_v1 has no configured hardened host factory');
  }
  if (handle) assertBlackboxHostHandle(handle);
}

/** Runtime validation remains necessary at the injection boundary; TypeScript types are erased. */
export function assertBlackboxHostHandle(handle: BlackboxHostHandle): void {
  if (!handle || typeof handle.handler !== 'function' ||
      typeof handle.assertReady !== 'function' || typeof handle.close !== 'function') {
    throw new Error('invalid blackbox-v1 host handle: handler, assertReady, and close are required');
  }
  handle.assertReady();
}

function hostFail(code: string, message: string, started: number): ToolResult {
  return fail(BLACKBOX_HOST_TOOL, 'network', Date.now() - started, code, message, false);
}

/**
 * Build the model-facing tool around an optional configured handle. With no handle, a valid
 * blackbox-v1 envelope returns blackbox_unavailable; there is no legacy handler to invoke.
 * The outer AgentLoop applies WebApprovalGate/AcpPermissionGate, re-resolved jail roots, the turn
 * budget, and abort signal before calling this run method.
 */
export function makeBlackboxHostTool(handle?: BlackboxHostHandle): Tool<unknown, unknown> {
  return {
    name: BLACKBOX_HOST_TOOL,
    description: 'Run an explicitly versioned blackbox-v1 task through the configured hardened host. The host injects run authority; never falls back to the legacy conductor.',
    risk: 'network',
    deferred: true,
    inputSchema: blackboxHostInputSchema,
    searchAliases: ['blackbox', 'blackbox-v1', 'hardened conductor', 'security research'],
    async run(rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
      const started = Date.now();
      const parsed = blackboxHostInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return hostFail('invalid_input', 'Expected exactly {version:"blackbox-v1", task:string}; host authority fields are not model input.', started);
      }
      if (ctx.dryRun) return hostFail('dry_run_denied', 'blackbox-v1 dry-run is inert; no host handler was invoked.', started);
      if (ctx.signal.aborted) return hostFail('cancelled', 'The blackbox-v1 turn was cancelled.', started);
      if (!handle) {
        return hostFail(
          'blackbox_unavailable',
          'blackbox-v1 is unavailable in this web/ACP host; no legacy conductor was substituted.',
          started,
        );
      }
      try {
        // Readiness is live, not a one-time startup claim. Exception text stays host-side because
        // it can contain target material; the model receives only a stable failure code.
        assertBlackboxHostHandle(handle);
        const result = await handle.handler(parsed.data, ctx);
        if (!result || typeof result.ok !== 'boolean' || typeof result.summary !== 'string' || !result.meta) {
          throw new Error('invalid blackbox-v1 handler result');
        }
        return {
          ...result,
          meta: { ...result.meta, tool: BLACKBOX_HOST_TOOL, risk: 'network' },
        };
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
        const messages: Readonly<Record<string, string>> = {
          blackbox_unavailable: 'blackbox-v1 host dependencies are unavailable; legacy-v1 was not substituted.',
          capability_denied: 'The host-issued blackbox-v1 capability was rejected.',
          comparator_denied: 'The host-selected comparator matrix is not approved for this run.',
          binding_denied: 'Blackbox-v1 host dependencies are not bound to this session, jail, and turn.',
          blackbox_cancelled: 'blackbox-v1 was cancelled.',
        };
        if (typeof code === 'string' && messages[code]) return hostFail(code, messages[code], started);
        return hostFail(
          'blackbox_failed',
          'blackbox-v1 failed closed; inspect host-side run evidence for details.',
          started,
        );
      }
    },
  };
}

export interface BlackboxHostRuntime {
  readonly tool: Tool<unknown, unknown>;
  readonly handle: BlackboxHostHandle | undefined;
}

/**
 * Add close-as-drain semantics around an injected handle. AgentLoop's abort race does not await a
 * tool that ignores its signal, so registry teardown uses this managed handle to prevent new work,
 * await already-admitted handlers, and only then release the factory's resources.
 */
export function makeBlackboxHostRuntime(handle?: BlackboxHostHandle): BlackboxHostRuntime {
  if (!handle) return { tool: makeBlackboxHostTool(), handle: undefined };
  const active = new Set<Promise<ToolResult>>();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  const managed: BlackboxHostHandle = {
    handler: (input, ctx) => {
      if (closing) return Promise.reject(new Error('blackbox-v1 host is closing'));
      const pending = handle.handler(input, ctx);
      active.add(pending);
      void pending.then(
        () => active.delete(pending),
        () => active.delete(pending),
      );
      return pending;
    },
    assertReady: () => {
      if (closing) throw new Error('blackbox-v1 host is closing');
      handle.assertReady();
    },
    close: () => {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        await Promise.allSettled([...active]);
        await handle.close();
      })();
      return closePromise;
    },
  };
  return { tool: makeBlackboxHostTool(managed), handle: managed };
}

export type BlackboxHostToolContext = ToolContext;

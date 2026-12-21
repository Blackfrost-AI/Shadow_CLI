import { z } from 'zod';
import { conductorSchema, type ConductorInput, type ConductorResult } from './conductor.js';
import { negotiateVersion } from '../security/blackbox/versioning.js';
import { LEGACY_VERSION, BLACKBOX_VERSION, runCapabilitySchema } from '../security/blackbox/contract.js';
import type { Tool, ToolContext, ToolResult } from '../tools/types.js';
import { fail } from '../tools/types.js';

/**
 * Raw-input version boundary for /conductor and the model-facing conductor tool.
 * Negotiation deliberately happens before conductorSchema.parse(): the legacy
 * schema must never erase or reinterpret a requested hardened version.
 */
export const blackboxDispatchInputSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  capability: runCapabilitySchema,
  task: z.string().min(1).max(64_000),
  // Empty is valid only for an authenticated observation-only policy; the host
  // rejects it when the policy defines required comparators.
  comparatorIds: z.array(z.string().min(1).max(200)).max(100),
}).strict();
export type BlackboxDispatchInput = z.infer<typeof blackboxDispatchInputSchema>;

export interface ConductorDispatcherDeps {
  legacy: Tool<ConductorInput, ConductorResult>;
  /** Absent means hardened mode is unavailable, never that legacy may be substituted. */
  blackbox?: (input: BlackboxDispatchInput, ctx: ToolContext) => Promise<ToolResult>;
}

export const conductorDispatchInputSchema = z.object({}).passthrough();

export function makeConductorDispatcher(deps: ConductorDispatcherDeps): Tool<unknown, unknown> {
  return {
    name: 'conductor',
    description: 'Versioned conductor. Versionless calls use legacy-v1; blackbox-v1 requires an explicit host-issued capability and never falls back to legacy on error.',
    // The dispatcher can invoke providers, target HTTP, and durable evidence writes.
    // Keep the most restrictive applicable classification rather than advertising read-only.
    risk: 'write', deferred: true, inputSchema: conductorDispatchInputSchema,
    searchAliases: ['fugu', 'orchestrate', 'blackbox', 'security research', 'auth bug hunting'],
    async run(rawInput, ctx): Promise<ToolResult> {
      const started = Date.now();
      if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
        return fail('conductor', 'read', Date.now() - started, 'invalid_input', 'Conductor input must be an object.', false);
      }
      const record = rawInput as Record<string, unknown>;
      // Direct native calls can distinguish an absent property from a present
      // property whose value is undefined. Only the former is versionless legacy.
      if (Object.prototype.hasOwnProperty.call(record, 'version') && record.version === undefined) {
        return fail('conductor', 'read', Date.now() - started, 'ambiguous_version',
          'Conductor version must be a non-empty string when present.', false);
      }
      const negotiated = negotiateVersion(record.version);
      if (!negotiated.ok) {
        const publicReason = negotiated.code === 'unknown_version'
          ? 'Unsupported conductor version.'
          : 'Conductor version is ambiguous; use legacy-v1 or blackbox-v1 exactly.';
        return fail('conductor', 'read', Date.now() - started, negotiated.code, publicReason, false);
      }
      if (negotiated.version === LEGACY_VERSION) {
        // Version is a dispatch envelope field, not part of the legacy domain
        // schema. Remove it before parsing so explicit legacy-v1 behaves like
        // the original versionless call without weakening unknown-version checks.
        const { version: _version, ...legacyRaw } = record;
        let input: ConductorInput;
        try {
          input = conductorSchema.parse(legacyRaw);
        } catch {
          return fail('conductor', 'read', Date.now() - started, 'invalid_legacy_input',
            'The legacy conductor input is invalid.', false);
        }
        // Preserve the legacy tool's own runtime result/error semantics; only
        // schema validation belongs to this dispatcher.
        return deps.legacy.run(input, ctx);
      }
      if (ctx.dryRun) {
        // Hardened dry-run is static host preflight only. Do not invoke a
        // runtime handler, resolve providers, create jobs, or open sockets.
        return fail('conductor', 'read', Date.now() - started, 'dry_run_denied',
          'blackbox-v1 dry-run requires the host static preflight API.', false);
      }
      if (!deps.blackbox) {
        return fail('conductor', 'read', Date.now() - started, 'blackbox_unavailable',
          'blackbox-v1 is unavailable in this host; legacy-v1 was not substituted.', false);
      }
      try {
        const input = blackboxDispatchInputSchema.parse(record);
        return await deps.blackbox(input, ctx);
      } catch {
        // A hardened failure is returned as hardened failure. Never echo
        // adapter exception text: it can contain target URLs, credentials, or
        // response material. Never invoke deps.legacy as a fallback either.
        return fail('conductor', 'read', Date.now() - started, 'blackbox_failed',
          'blackbox-v1 failed closed; inspect the host-side run evidence for details.', false);
      }
    },
  };
}

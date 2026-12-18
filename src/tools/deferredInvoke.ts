import { z } from 'zod';
import { ok, type Tool } from './types.js';

export const deferredInvokeInputSchema = z.object({
  name: z.string().min(1).describe('Canonical name of a discovered deferred tool.'),
  input: z.record(z.unknown()).describe('Arguments matching that tool’s discovered schema.'),
});

/**
 * Narrow provider-visible envelope for schema-in-result mode. AgentLoop recognizes this tool and
 * routes the target through the direct model-call admission path. The fallback is intentionally
 * fail-closed for any non-loop caller; it never executes a target itself.
 */
export function makeDeferredInvokeTool(): Tool<z.infer<typeof deferredInvokeInputSchema>> {
  return {
    name: 'deferred_invoke',
    description:
      'Invoke a tool discovered by tool_search in schema-in-result mode. The host applies the ' +
      'same validation, permission, approval, hooks, sandbox, cancellation, redaction, and audit ' +
      'path as a direct call.',
    risk: 'read',
    inputSchema: deferredInvokeInputSchema,
    async run() {
      return ok('deferred_invoke', 'read', 0, 'Deferred invocation host bridge is unavailable.');
    },
  };
}

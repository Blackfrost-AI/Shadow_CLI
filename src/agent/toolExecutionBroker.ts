import type { ToolCall } from '../provider/provider.js';
import type { ToolResult } from '../tools/types.js';

/** Narrow host-owned execution bridge used by deferred and programmatic tools.
 * Implementations MUST route through the ordinary AgentLoop admission path; callers never receive
 * a raw Tool.run function. */
export interface ToolExecutionBroker {
  execute(call: ToolCall): Promise<ToolResult>;
}

export function brokerFromLoop(loop: { runToolCall(call: ToolCall): Promise<ToolResult> }): ToolExecutionBroker {
  return {
    execute: (call) => loop.runToolCall(call),
  };
}

export const READ_ONLY_PROGRAM_TOOLS = new Set(['read_file', 'grep', 'glob', 'repository_context']);

export function programCallAllowed(call: ToolCall): boolean {
  return READ_ONLY_PROGRAM_TOOLS.has(call.name);
}

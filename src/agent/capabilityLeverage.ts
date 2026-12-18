import { createHash } from 'node:crypto';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ToolCall } from '../provider/provider.js';
import type { Tool, ToolResult } from '../tools/types.js';

export interface CapabilityLeverageRecord {
  kind: 'skill' | 'tool';
  capabilityId: string;
  action: 'discovery' | 'load' | 'invocation' | 'reuse';
  outcome: 'completed' | 'failed';
  version?: string;
  contentHash?: string;
  invocationWallMs?: number;
  /** Measured schema or loaded-content bytes; never presented as tokens or monetary cost. */
  holdingBytes?: number;
  jobId?: string;
  attemptId?: string;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function schemaMetadata(tool: Tool | undefined): { contentHash?: string; holdingBytes?: number } {
  if (!tool) return {};
  const schema = zodToJsonSchema(tool.inputSchema, { target: 'jsonSchema7', $refStrategy: 'none' });
  const serialized = JSON.stringify({ name: tool.name, description: tool.description, parameters: schema });
  return { contentHash: digest(serialized), holdingBytes: Buffer.byteLength(serialized) };
}

function baseRecord(call: ToolCall, result: ToolResult, attemptId?: string): CapabilityLeverageRecord {
  return {
    kind: call.name === 'skill' ? 'skill' : 'tool',
    capabilityId: call.name,
    action: call.name === 'skill' ? 'load' : 'invocation',
    outcome: result.ok ? 'completed' : 'failed',
    invocationWallMs: Math.max(0, result.meta.durationMs),
    attemptId,
  };
}

/**
 * Project a completed tool call into metadata-only local evidence. Raw arguments, results,
 * search queries, skill bodies, and filesystem paths are used only to compute a local hash/size
 * and are never copied into the returned records.
 */
export function capabilityRecordsForToolResult(
  call: ToolCall,
  result: ToolResult,
  tool?: Tool,
  attemptId?: string,
): CapabilityLeverageRecord[] {
  const first = { ...baseRecord(call, result, attemptId), ...schemaMetadata(tool) };
  const data = result.data as Record<string, unknown> | undefined;
  if (call.name === 'skill' && result.ok && data && typeof data.body === 'string') {
    first.capabilityId = typeof data.name === 'string' ? data.name.slice(0, 128) : call.name;
    first.contentHash = digest(data.body);
    first.holdingBytes = Buffer.byteLength(data.body);
  }
  const records = [first];
  if (call.name === 'tool_search' && result.ok && data && Array.isArray(data.schemas)) {
    for (const value of data.schemas.slice(0, 16)) {
      if (!value || typeof value !== 'object') continue;
      const discovered = value as Record<string, unknown>;
      if (typeof discovered.name !== 'string') continue;
      const serialized = JSON.stringify(discovered.parameters ?? {});
      records.push({
        kind: 'tool', capabilityId: discovered.name.slice(0, 128), action: 'discovery',
        outcome: 'completed', contentHash: digest(serialized), holdingBytes: Buffer.byteLength(serialized), attemptId,
      });
    }
  }
  return records;
}

/** Explicit evidence of completed independent reuse. Repeated calls never call this implicitly. */
export function capabilityReuseRecord(input: {
  kind: 'skill' | 'tool'; capabilityId: string; contentHash?: string; version?: string;
  originAcceptedJobId: string; reusedByAcceptedJobId: string;
}): CapabilityLeverageRecord {
  if (!input.originAcceptedJobId || !input.reusedByAcceptedJobId ||
      input.originAcceptedJobId === input.reusedByAcceptedJobId) {
    throw new Error('Independent reuse requires two distinct accepted jobs');
  }
  return {
    kind: input.kind, capabilityId: input.capabilityId, action: 'reuse', outcome: 'completed',
    contentHash: input.contentHash, version: input.version, jobId: input.reusedByAcceptedJobId,
  };
}

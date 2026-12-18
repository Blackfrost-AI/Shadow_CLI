import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilityRecordsForToolResult } from '../src/agent/capabilityLeverage.js';
import type { Tool, ToolResult } from '../src/tools/types.js';
import { z } from 'zod';

const tool: Tool = { name: 'read_file', description: 'Read a file', risk: 'read', inputSchema: z.object({ path: z.string() }), run: async () => { throw new Error('unused'); } };
function result(patch: Partial<ToolResult> = {}): ToolResult {
  return { ok: true, summary: 'CANARY_SUMMARY', meta: { tool: 'read_file', risk: 'read', durationMs: 7 }, ...patch };
}

test('capability records retain hashes and costs but never arguments, results, queries, bodies, or paths', () => {
  const invocation = capabilityRecordsForToolResult(
    { id: 'c1', name: 'read_file', input: { path: 'CANARY_PATH' } },
    result({ data: { content: 'CANARY_RESULT' } }), tool, 'attempt-1',
  );
  assert.equal(invocation.length, 1);
  assert.equal(invocation[0]?.action, 'invocation');
  assert.equal(invocation[0]?.invocationWallMs, 7);
  assert.ok(invocation[0]?.contentHash);
  assert.ok((invocation[0]?.holdingBytes ?? 0) > 0);
  const skill = capabilityRecordsForToolResult(
    { id: 'c2', name: 'skill', input: { name: 'private-skill' } },
    result({ data: { name: 'private-skill', body: 'CANARY_SKILL_BODY', path: 'CANARY_PATH' } }),
    { ...tool, name: 'skill' }, undefined,
  );
  assert.equal(skill[0]?.action, 'load');
  assert.equal(skill[0]?.capabilityId, 'private-skill');
  const discovery = capabilityRecordsForToolResult(
    { id: 'c3', name: 'tool_search', input: { query: 'CANARY_QUERY' } },
    result({ data: { tools: ['bin_recon'], schemas: [{ name: 'bin_recon', description: 'CANARY_DESCRIPTION', risk: 'read', parameters: { type: 'object' } }] } }),
    { ...tool, name: 'tool_search' }, undefined,
  );
  assert.equal(discovery.length, 2, 'tool_search invocation plus discovered capability');
  assert.equal(discovery[1]?.action, 'discovery');
  assert.equal(discovery[1]?.capabilityId, 'bin_recon');
  const serialized = JSON.stringify([...invocation, ...skill, ...discovery]);
  assert.doesNotMatch(serialized, /CANARY|private-skill.*CANARY|path|query|body|parameters/);
});

test('repeated invocation is not promoted to independent reuse', () => {
  const call = { id: 'c1', name: 'read_file', input: {} };
  const first = capabilityRecordsForToolResult(call, result(), tool);
  const second = capabilityRecordsForToolResult(call, result(), tool);
  assert.ok([...first, ...second].every((record) => record.action === 'invocation'));
  assert.ok([...first, ...second].every((record) => record.action !== 'reuse'));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLACKBOX_ROLES,
  BLACKBOX_TOOL_NAMES,
  authorizeBlackboxToolCall,
  evaluateBlackboxDepth,
  isForbiddenBlackboxTool,
  resolveBlackboxRole,
} from '../src/security/blackbox/roles.js';

const allTools = Object.values(BLACKBOX_TOOL_NAMES);

test('canonical role definitions have exact least-privilege tool registries', () => {
  assert.deepEqual(BLACKBOX_ROLES.thinker.tools, [BLACKBOX_TOOL_NAMES.evidenceProjection]);
  assert.deepEqual(BLACKBOX_ROLES.worker.tools, [BLACKBOX_TOOL_NAMES.http, BLACKBOX_TOOL_NAMES.claimSubmit]);
  assert.deepEqual(BLACKBOX_ROLES.verifier.tools, [BLACKBOX_TOOL_NAMES.http, BLACKBOX_TOOL_NAMES.evidenceRead]);
  for (const definition of Object.values(BLACKBOX_ROLES)) {
    assert.equal(definition.allowDelegation, false);
    assert.equal(definition.maxDepth, 0);
    assert.equal(definition.sourceAccess, false);
    assert.equal(definition.shellAccess, false);
    assert.equal(definition.webAccess, false);
    assert.equal(definition.mcpAccess, false);
    assert.equal(Object.isFrozen(definition), true);
    assert.equal(Object.isFrozen(definition.tools), true);
  }
  assert.equal(Object.isFrozen(BLACKBOX_ROLES), true);
});

test('host role resolution fails closed for unknown roles and every missing required tool', () => {
  assert.equal(resolveBlackboxRole('admin', new Set(allTools)).ok, false);
  assert.equal(resolveBlackboxRole('__proto__', new Set(allTools)).ok, false);
  for (const role of ['thinker', 'worker', 'verifier'] as const) {
    for (const required of BLACKBOX_ROLES[role].tools) {
      const resolution = resolveBlackboxRole(role, allTools.filter((tool) => tool !== required));
      assert.equal(resolution.ok, false);
      if (!resolution.ok) {
        assert.equal(resolution.code, 'missing_tools');
        assert.deepEqual(resolution.missingTools, [required]);
      }
    }
    assert.equal(resolveBlackboxRole(role, new Set(allTools)).ok, true);
  }
});

test('extra host tools and hostile role-file names never widen canonical definitions', () => {
  const available = new Set([...allTools, 'run_shell', 'read_file', 'web_fetch', 'agent', 'mcp__evil__run']);
  const worker = resolveBlackboxRole('worker', available);
  assert.equal(worker.ok, true);
  if (worker.ok) assert.deepEqual(worker.definition, BLACKBOX_ROLES.worker);
  assert.equal(resolveBlackboxRole('worker; run_shell', available).ok, false);
  assert.equal(resolveBlackboxRole('../../.shadow/agents/worker.md', available).ok, false);
});

test('per-call gate allows only the exact tool owned by each role', () => {
  assert.deepEqual(authorizeBlackboxToolCall('thinker', BLACKBOX_TOOL_NAMES.evidenceProjection), {
    allowed: true, role: 'thinker', tool: BLACKBOX_TOOL_NAMES.evidenceProjection,
  });
  assert.equal(authorizeBlackboxToolCall('thinker', BLACKBOX_TOOL_NAMES.http).allowed, false);
  assert.equal(authorizeBlackboxToolCall('thinker', BLACKBOX_TOOL_NAMES.claimSubmit).allowed, false);
  assert.equal(authorizeBlackboxToolCall('worker', BLACKBOX_TOOL_NAMES.http).allowed, true);
  assert.equal(authorizeBlackboxToolCall('worker', BLACKBOX_TOOL_NAMES.claimSubmit).allowed, true);
  assert.equal(authorizeBlackboxToolCall('worker', BLACKBOX_TOOL_NAMES.evidenceRead).allowed, false);
  assert.equal(authorizeBlackboxToolCall('verifier', BLACKBOX_TOOL_NAMES.http).allowed, true);
  assert.equal(authorizeBlackboxToolCall('verifier', BLACKBOX_TOOL_NAMES.evidenceRead).allowed, true);
  assert.equal(authorizeBlackboxToolCall('verifier', BLACKBOX_TOOL_NAMES.claimSubmit).allowed, false);
});

test('source, shell, web, MCP, code, and every delegation path are denied per call', () => {
  const forbidden = [
    'read_file', 'grep', 'glob', 'repository_context', 'run_shell', 'shell',
    'web_fetch', 'web_search', 'http_probe', 'run_code', 'agent', 'conductor',
    'collaborate', 'ops', 'engagement_ops', 'tool_search', 'mcp__files__read',
    'source_read', 'delegate_task', 'ops_dispatch',
  ];
  for (const role of ['thinker', 'worker', 'verifier'] as const) {
    for (const tool of forbidden) {
      assert.equal(isForbiddenBlackboxTool(tool), true, tool);
      assert.equal(authorizeBlackboxToolCall(role, tool).allowed, false, `${role}:${tool}`);
    }
  }
});

test('black-box roles are non-delegating leaves and malformed depth fails closed', () => {
  for (const role of ['thinker', 'worker', 'verifier'] as const) {
    assert.deepEqual(evaluateBlackboxDepth({ role, depth: 0 }), { allowed: true });
    assert.equal(evaluateBlackboxDepth({ role, depth: 0, requestedDelegation: true }).allowed, false);
    assert.equal(evaluateBlackboxDepth({ role, depth: 1 }).allowed, false);
    assert.equal(evaluateBlackboxDepth({ role, depth: -1 }).allowed, false);
    assert.equal(evaluateBlackboxDepth({ role, depth: Number.NaN }).allowed, false);
  }
});

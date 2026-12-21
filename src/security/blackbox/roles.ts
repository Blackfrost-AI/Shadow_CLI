import type { roleSchema } from './contract.js';
import type { z } from 'zod';

export type BlackboxRole = z.infer<typeof roleSchema>;

/** Canonical tool names.  Host adapters must register these exact names. */
export const BLACKBOX_TOOL_NAMES = Object.freeze({
  http: 'blackbox_http',
  claimSubmit: 'blackbox_claim_submit',
  evidenceRead: 'blackbox_evidence_read',
  evidenceProjection: 'blackbox_evidence_projection',
} as const);

export type BlackboxToolName = (typeof BLACKBOX_TOOL_NAMES)[keyof typeof BLACKBOX_TOOL_NAMES];

export interface BlackboxRoleDefinition {
  readonly role: BlackboxRole;
  readonly tools: readonly BlackboxToolName[];
  readonly allowDelegation: false;
  readonly maxDepth: 0;
  readonly sourceAccess: false;
  readonly shellAccess: false;
  readonly webAccess: false;
  readonly mcpAccess: false;
}

function defineRole(
  role: BlackboxRole,
  tools: readonly BlackboxToolName[],
): BlackboxRoleDefinition {
  return Object.freeze({
    role,
    tools: Object.freeze([...tools]),
    allowDelegation: false,
    maxDepth: 0,
    sourceAccess: false,
    shellAccess: false,
    webAccess: false,
    mcpAccess: false,
  });
}

/**
 * Host-owned canonical definitions.  No workspace, markdown, model response,
 * or caller-provided role object participates in constructing these values.
 */
export const BLACKBOX_ROLES: Readonly<Record<BlackboxRole, BlackboxRoleDefinition>> = Object.freeze({
  thinker: defineRole('thinker', [BLACKBOX_TOOL_NAMES.evidenceProjection]),
  worker: defineRole('worker', [BLACKBOX_TOOL_NAMES.http, BLACKBOX_TOOL_NAMES.claimSubmit]),
  verifier: defineRole('verifier', [BLACKBOX_TOOL_NAMES.http, BLACKBOX_TOOL_NAMES.evidenceRead]),
});

export const BLACKBOX_ROLE_DEFINITIONS = BLACKBOX_ROLES;

const ROLE_NAMES: readonly string[] = ['thinker', 'worker', 'verifier'];
const FORBIDDEN_EXACT_TOOLS: readonly string[] = [
  'read_file', 'grep', 'glob', 'repository_context', 'run_shell', 'shell',
  'web_fetch', 'web_search', 'http_probe', 'run_code', 'agent', 'conductor',
  'collaborate', 'ops', 'engagement_ops', 'tool_search', 'skill', 'skill_manage',
];

export function isBlackboxRole(value: unknown): value is BlackboxRole {
  return typeof value === 'string' && ROLE_NAMES.includes(value);
}

/** Unknown tools, including MCP-shaped names, are never implicitly allowed. */
export function isForbiddenBlackboxTool(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return FORBIDDEN_EXACT_TOOLS.includes(normalized)
    || normalized.includes('mcp')
    || normalized.startsWith('web_')
    || normalized.startsWith('source_')
    || normalized.includes('delegat')
    || normalized.includes('dispatch');
}

export type RoleResolution =
  | { readonly ok: true; readonly definition: BlackboxRoleDefinition }
  | {
      readonly ok: false;
      readonly code: 'invalid_role' | 'missing_tools';
      readonly missingTools: readonly BlackboxToolName[];
    };

/**
 * Resolve only a canonical host role and fail closed if any required host tool
 * is absent.  Extra available tools never widen the returned exact allowlist.
 */
export function resolveBlackboxRole(
  role: unknown,
  availableTools: ReadonlySet<string> | readonly string[],
): RoleResolution {
  if (!isBlackboxRole(role)) return { ok: false, code: 'invalid_role', missingTools: [] };
  const available = availableTools instanceof Set ? availableTools : new Set(availableTools);
  const definition = BLACKBOX_ROLES[role];
  const missingTools = definition.tools.filter((tool) => !available.has(tool));
  if (missingTools.length > 0) return { ok: false, code: 'missing_tools', missingTools };
  return { ok: true, definition };
}

export type RoleToolDecision =
  | { readonly allowed: true; readonly role: BlackboxRole; readonly tool: BlackboxToolName }
  | { readonly allowed: false; readonly code: 'invalid_role' | 'tool_denied' | 'delegation_denied'; readonly reason: string };

/** Per-call gate; registry subtraction is not a substitute for this check. */
export function authorizeBlackboxToolCall(role: unknown, toolName: string): RoleToolDecision {
  if (!isBlackboxRole(role)) {
    return { allowed: false, code: 'invalid_role', reason: 'Unknown canonical black-box role.' };
  }
  if (isForbiddenBlackboxTool(toolName) || toolName === 'agent' || toolName === 'conductor') {
    return { allowed: false, code: 'delegation_denied', reason: 'Source, shell, web, MCP, and delegation tools are forbidden.' };
  }
  const definition = BLACKBOX_ROLES[role];
  const allowed = definition.tools.find((tool) => tool === toolName);
  if (!allowed) {
    return { allowed: false, code: 'tool_denied', reason: 'The tool is outside this role’s exact allowlist.' };
  }
  return { allowed: true, role, tool: allowed };
}

export interface BlackboxDepthInput {
  readonly role: unknown;
  readonly depth: number;
  readonly requestedDelegation?: boolean;
}

export type BlackboxDepthDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: 'invalid_role' | 'invalid_depth' | 'delegation_denied' };

/** Black-box roles are leaves: even depth zero cannot delegate to another job. */
export function evaluateBlackboxDepth(input: BlackboxDepthInput): BlackboxDepthDecision {
  if (!isBlackboxRole(input.role)) return { allowed: false, code: 'invalid_role' };
  if (!Number.isSafeInteger(input.depth) || input.depth < 0) return { allowed: false, code: 'invalid_depth' };
  if (input.requestedDelegation === true || input.depth > BLACKBOX_ROLES[input.role].maxDepth) {
    return { allowed: false, code: 'delegation_denied' };
  }
  return { allowed: true };
}

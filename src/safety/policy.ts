/**
 * WP-03 — Policy engine v2.
 *
 * Extends the v1 `PermissionRule` (tool + one operative-field regex) with the ordered decision
 * algebra the frontier harnesses converged on:
 *
 *   - decisions: allow | ask | deny
 *   - tiers:     default(1) < extension/plugin(2) < workspace(3) < user(4) < admin(5)
 *   - matchers:  commandPrefix, commandRegex, pathGlob, urlDomain, mcpName, plus the legacy
 *                operative-field `pattern`
 *   - scoping:   `modes` (autonomy levels the rule applies to) and `subagent` (a subagent type;
 *                a rule without `subagent` applies to the main agent only unless the caller passes
 *                a subagent context)
 *   - `deny` on a tool with no narrowing matcher hides that tool from the model's tool schema
 *     (see `policyHiddenTools`), so the model is never offered an action it cannot take.
 *
 * Precedence: rules at the HIGHEST matching tier decide; within one tier the most restrictive
 * action wins (deny > ask > allow). A legacy rule (no `tier`) behaves exactly as v1 (user tier,
 * deny > ask > allow), so existing configs do not change meaning.
 */
import type { ToolCall } from '../provider/provider.js';
import { globToRegExp } from '../tools/glob.js';

/** Glob match with the repo's path-aware glob semantics; a bad pattern never matches. */
function matchesGlob(glob: string, value: string): boolean {
  try {
    return globToRegExp(glob).test(value);
  } catch {
    return false;
  }
}

export type PolicyAction = 'allow' | 'ask' | 'deny';
export type PolicyTier = 1 | 2 | 3 | 4 | 5;

export const POLICY_TIER_NAMES: Record<number, string> = {
  1: 'default',
  2: 'extension',
  3: 'workspace',
  4: 'user',
  5: 'admin',
};

export interface PolicyRule {
  tool: string;
  action: PolicyAction;
  pattern?: string;
  /** run_shell / bg_shell: matches when `command` starts with this literal string. */
  commandPrefix?: string;
  /** run_shell / bg_shell: matches when `command` matches this regex. */
  commandRegex?: string;
  /** File tools: matches when the operative path matches this glob (`*`, `**`, `?`). */
  pathGlob?: string;
  /** Network tools: matches when the URL's host equals or is a subdomain of this domain. */
  urlDomain?: string;
  /** MCP tool names are `mcp__<server>__<tool>`; this matches the <server> segment. */
  mcpName?: string;
  /** Only applies at these autonomy levels (empty/undefined = every level). */
  modes?: string[];
  /** Only applies to subagent type (a bare rule is main-agent-only). */
  subagent?: string;
  /** Human message shown when the rule denies. */
  denyMessage?: string;
  tier?: PolicyTier;
}

const TIER_WEIGHT: Record<PolicyAction, number> = { allow: 1, ask: 2, deny: 3 };

export interface PolicyContext {
  autonomy: string;
  subagent?: string;
}

function operativeField(call: ToolCall): string | null {
  const input = call.input as Record<string, unknown> | undefined;
  if (!input || typeof input !== 'object') return null;
  if (call.name === 'run_shell' || call.name === 'bg_shell') {
    return typeof input.command === 'string' ? input.command : null;
  }
  if (typeof input.path === 'string') return input.path;
  if (typeof input.url === 'string') return input.url;
  if (typeof input.pattern === 'string') return input.pattern;
  return null;
}

function urlHost(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function mcpServerOf(call: ToolCall): string | null {
  const m = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(call.name);
  return m ? m[1]! : null;
}

/** Does a single rule match this call under the given context? */
export function policyRuleMatches(rule: PolicyRule, call: ToolCall, ctx: PolicyContext): boolean {
  if (rule.tool !== '*' && rule.tool !== call.name) {
    if (!matchesGlob(rule.tool, call.name)) return false;
  }
  if (rule.modes && rule.modes.length > 0 && !rule.modes.includes(ctx.autonomy)) return false;
  if (rule.subagent !== undefined && rule.subagent !== ctx.subagent) return false;

  const field = operativeField(call);
  const input = (call.input ?? {}) as Record<string, unknown>;
  if (rule.commandPrefix !== undefined) {
    if (call.name !== 'run_shell' && call.name !== 'bg_shell') return false;
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (!cmd.startsWith(rule.commandPrefix)) return false;
  }
  if (rule.commandRegex !== undefined) {
    if (call.name !== 'run_shell' && call.name !== 'bg_shell') return false;
    const cmd = typeof input.command === 'string' ? input.command : '';
    try {
      if (!new RegExp(rule.commandRegex, 'i').test(cmd)) return false;
    } catch {
      // Uncompilable regex: fail closed for restricting actions (deny/ask) by matching,
      // and permissive for allow by not matching.
      if (rule.action === 'allow') return false;
    }
  }
  if (rule.pathGlob !== undefined) {
    if (field === null) return false;
    if (!matchesGlob(rule.pathGlob, field)) return false;
  }
  if (rule.urlDomain !== undefined) {
    if (typeof input.url !== 'string') return false;
    const host = urlHost(input.url);
    if (!host) return false;
    const want = rule.urlDomain.replace(/^\*\./, '').toLowerCase();
    if (host !== want && !host.endsWith(`.${want}`)) return false;
  }
  if (rule.mcpName !== undefined) {
    if (mcpServerOf(call) !== rule.mcpName) return false;
  }
  if (rule.pattern !== undefined && rule.pattern !== '') {
    if (field === null) {
      if (rule.action === 'allow') return false;
    } else {
      try {
        const body = rule.action === 'allow' && !/^\^/.test(rule.pattern) ? `^(?:${rule.pattern})$` : rule.pattern;
        if (!new RegExp(body, 'i').test(field)) return false;
      } catch {
        if (rule.action === 'allow') return false;
      }
    }
  }
  return true;
}

export interface PolicyDecision {
  action: PolicyAction;
  rule: PolicyRule;
  reason: string;
}

/**
 * Evaluate a rule set. Highest matching tier wins; within a tier deny > ask > allow.
 * Returns null when no rule matches.
 */
export function evaluatePolicy(
  rules: PolicyRule[],
  call: ToolCall,
  ctx: PolicyContext,
): PolicyDecision | null {
  let best: PolicyDecision | null = null;
  let bestTier = -1;
  for (const rule of rules) {
    if (!policyRuleMatches(rule, call, ctx)) continue;
    const tier = rule.tier ?? 4;
    if (tier > bestTier) {
      bestTier = tier;
      best = { action: rule.action, rule, reason: rule.denyMessage ?? `${rule.action} by ${POLICY_TIER_NAMES[tier] ?? 'user'} policy for ${call.name}` };
      continue;
    }
    if (tier === bestTier && best && TIER_WEIGHT[rule.action] > TIER_WEIGHT[best.action]) {
      best = { action: rule.action, rule, reason: rule.denyMessage ?? `${rule.action} by ${POLICY_TIER_NAMES[tier] ?? 'user'} policy for ${call.name}` };
    }
  }
  return best;
}

/**
 * Tools hidden from the model's schema because a `deny` rule matches them with no narrowing
 * matcher (no pattern, commandPrefix, commandRegex, pathGlob, urlDomain, mcpName) and for the
 * current autonomy/subagent context.
 */
export function policyHiddenTools(rules: PolicyRule[], ctx: PolicyContext): Set<string> {
  const hidden = new Set<string>();
  for (const rule of rules) {
    if (rule.action !== 'deny') continue;
    if (rule.pattern || rule.commandPrefix || rule.commandRegex || rule.pathGlob || rule.urlDomain || rule.mcpName) continue;
    if (rule.modes && rule.modes.length > 0 && !rule.modes.includes(ctx.autonomy)) continue;
    if (rule.subagent !== undefined && rule.subagent !== ctx.subagent) continue;
    if (rule.tool !== '*') hidden.add(rule.tool);
  }
  return hidden;
}

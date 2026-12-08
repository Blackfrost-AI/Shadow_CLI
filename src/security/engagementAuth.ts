/**
 * Operator-tunable engagement authorization & scope (Phase 5).
 *
 * Design principle: different models reason unevenly about security boundaries — some overstep
 * onto out-of-scope hosts while others flat-out refuse to test even the local app they just
 * built. Authorization therefore belongs to the OPERATOR via the harness, and enforcement is
 * MECHANICAL in the tools (`http_probe`, ops dispatch, egress), not preachy prompt lectures.
 *
 * Persisted in `<workspace>/.shadow/security/engagement-auth.json` (0600, operator-only via
 * `/ops scope` and `/ops auth`). Every configured target auth header value is registered with
 * `registerSecret()` so raw cookies/tokens never leak into logs, findings, or transcripts.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isCloudMetadataAddress, isLocalHost } from '../safety/offline.js';
import { isBlockedIp } from '../safety/netguard.js';
import { resolveWithin } from '../safety/workspaceJail.js';
import { registerSecret } from '../util/redact.js';

export const ENGAGEMENT_AUTH_REL_PATH = '.shadow/security/engagement-auth.json';

export const ENGAGEMENT_PRESETS = ['local-app', 'lab', 'web-engagement', 'offline-audit', 'custom'] as const;
export type EngagementPreset = (typeof ENGAGEMENT_PRESETS)[number];

const EngagementAuthSchema = z.object({
  version: z.literal(1),
  preset: z.enum(ENGAGEMENT_PRESETS),
  targets: z.array(z.string().min(1).max(512)).max(200),
  exclude: z.array(z.string().min(1).max(512)).max(200).default([]),
  allowNetwork: z.boolean(),
  allowLocalTargets: z.boolean(),
  headers: z.record(z.string().min(1).max(128), z.string().max(8192)).default({}),
  notes: z.string().max(1000).optional(),
  updatedAt: z.string(),
});

export type OperatorEngagementAuth = z.infer<typeof EngagementAuthSchema>;

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV4_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}\/(?:[0-9]|[12][0-9]|3[0-2])$/;
const IPV6_CIDR = /^[0-9a-fA-F:]+\/(?:[0-9]|[1-9][0-9]|1[01][0-9]|12[0-8])$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9-]{2,63}$/;
const WILDCARD_HOST = /^\*\.(?=.{1,251}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9-]{2,63}$/;
const HOST_PORT = /^([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function validIpv4(s: string): boolean {
  return IPV4.test(s) && s.split('.').every((o) => Number(o) <= 255);
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) | Number(o), 0) >>> 0;
}

function inIpv4Cidr(ip: string, cidr: string): boolean {
  const [net, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  if (!net || !validIpv4(net) || !validIpv4(ip)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(net) & mask);
}

function stripBrackets(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '');
}

/** True for loopback hostnames/addresses (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackTarget(host: string): boolean {
  const h = stripBrackets(host);
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  if (validIpv4(h) && h.startsWith('127.')) return true;
  return false;
}

/** True when a hostname/IP is ALWAYS forbidden (cloud instance metadata endpoints). */
export function isForbiddenMetadataHost(host: string): boolean {
  const h = stripBrackets(host);
  if (
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === '169.254.169.254' ||
    h === '169.254.170.2' ||
    h === 'fd00:ec2::254' ||
    h === '::ffff:169.254.169.254'
  ) {
    return true;
  }
  return isIP(h) !== 0 && isCloudMetadataAddress(h);
}

/** Validate and normalize one operator scope target or exclusion entry. Returns null if invalid. */
export function normalizeScopeRule(raw: string): string | null {
  const t = raw.trim();
  if (!t || t.length > 512 || /[\r\n\0]/.test(t)) return null;

  // Absolute filesystem path (no traversal)
  if (t.startsWith('/')) {
    if (!isAbsolute(t) || t.includes('..')) return null;
    return t.replace(/\/+$/, '') || '/';
  }

  // Full http(s) URL / origin / path prefix
  if (/^https?:\/\//i.test(t)) {
    try {
      const u = new URL(t);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (isForbiddenMetadataHost(u.hostname)) return null;
      const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
      return `${u.protocol}//${u.host.toLowerCase()}${path}`;
    } catch {
      return null;
    }
  }

  // Wildcard subdomain (*.staging.example.com)
  if (WILDCARD_HOST.test(t)) {
    const base = t.slice(2).toLowerCase();
    if (isForbiddenMetadataHost(base)) return null;
    return `*.${base}`;
  }

  // CIDR ranges
  if (IPV4_CIDR.test(t)) {
    const [ip] = t.split('/');
    if (!ip || !validIpv4(ip) || isForbiddenMetadataHost(ip)) return null;
    return t;
  }
  if (IPV6_CIDR.test(t) && t.includes(':')) {
    return t.toLowerCase();
  }

  // host:port or [::1]:port
  const hp = HOST_PORT.exec(t);
  if (hp) {
    const rawHost = hp[1]!;
    const port = Number(hp[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const bare = stripBrackets(rawHost);
    if (isForbiddenMetadataHost(bare)) return null;
    if (bare === 'localhost' || validIpv4(bare) || HOSTNAME.test(bare) || isIP(bare) === 6) {
      return isIP(bare) === 6 ? `[${bare}]:${port}` : `${bare}:${port}`;
    }
    return null;
  }

  const lower = stripBrackets(t);
  if (isForbiddenMetadataHost(lower)) return null;
  if (lower === 'localhost' || validIpv4(lower) || HOSTNAME.test(lower) || isIP(lower) === 6) {
    return lower;
  }
  return null;
}

/** Validate an HTTP header name/value pair before persisting. */
export function validateAuthHeader(name: string, value: string): { ok: true; name: string; value: string } | { ok: false; reason: string } {
  const n = name.trim();
  if (!n || n.length > 128 || !HEADER_NAME.test(n)) {
    return { ok: false, reason: `Invalid HTTP header name: ${name}` };
  }
  if (/[\r\n\0]/.test(value)) {
    return { ok: false, reason: 'Header value cannot contain newlines or NUL bytes.' };
  }
  if (value.length > 8192) {
    return { ok: false, reason: 'Header value exceeds 8 KiB limit.' };
  }
  return { ok: true, name: n, value };
}

/** Build one of the operator-selectable engagement presets. */
export function buildPresetAuth(
  preset: Exclude<EngagementPreset, 'custom'>,
  workspaceRoot: string,
  now = new Date(),
): OperatorEngagementAuth {
  const ws = workspaceRoot.replace(/\/+$/, '') || '/';
  const base = { version: 1 as const, preset, exclude: [] as string[], headers: {} as Record<string, string>, updatedAt: now.toISOString() };
  switch (preset) {
    case 'local-app':
      return {
        ...base,
        targets: [ws, 'localhost', '127.0.0.1', '::1'],
        allowNetwork: true,
        allowLocalTargets: true,
        notes: 'Operator-owned local application and workspace security testing.',
      };
    case 'lab':
      return {
        ...base,
        targets: [ws, 'localhost', '127.0.0.1', '::1'],
        allowNetwork: true,
        allowLocalTargets: true,
        notes: 'Operator-authorized lab/CTF/private-network engagement. Add lab hosts/CIDRs with /ops scope add.',
      };
    case 'web-engagement':
      return {
        ...base,
        targets: [ws],
        allowNetwork: true,
        allowLocalTargets: false,
        notes: 'Operator-authorized web/API engagement. Add target origins/hosts with /ops scope add and optional credentials with /ops auth set.',
      };
    case 'offline-audit':
      return {
        ...base,
        targets: [ws],
        allowNetwork: false,
        allowLocalTargets: false,
        notes: 'Air-gapped local code, secrets, SAST, and binary security audit.',
      };
  }
}

function defaultPort(protocol: string): string {
  return protocol === 'https:' ? '443' : '80';
}

/** Pure rule matcher: returns true when `url` is covered by a normalized scope rule. */
export function matchesTargetRule(url: URL, rule: string): boolean {
  const r = rule.trim();
  if (!r || r.startsWith('/')) return false;
  const urlHost = stripBrackets(url.hostname);
  const urlPort = url.port || defaultPort(url.protocol);

  // Full URL / origin / path prefix rule
  if (/^https?:\/\//i.test(r)) {
    try {
      const target = new URL(r);
      if (target.protocol !== url.protocol) return false;
      if (stripBrackets(target.hostname) !== urlHost) return false;
      if ((target.port || defaultPort(target.protocol)) !== urlPort) return false;
      const prefix = target.pathname === '/' ? '' : target.pathname.replace(/\/+$/, '');
      if (!prefix) return true;
      const actual = url.pathname.replace(/\/+$/, '') || '/';
      return actual === prefix || actual.startsWith(`${prefix}/`);
    } catch {
      return false;
    }
  }

  // Wildcard subdomain rule (*.example.com)
  if (r.startsWith('*.')) {
    const suffix = r.slice(1).toLowerCase(); // ".example.com"
    return urlHost.length > suffix.length && urlHost.endsWith(suffix);
  }

  // IPv4 CIDR rule
  if (IPV4_CIDR.test(r)) {
    return validIpv4(urlHost) && inIpv4Cidr(urlHost, r);
  }

  // host:port or [ipv6]:port rule
  const hp = HOST_PORT.exec(r);
  if (hp) {
    const ruleHost = stripBrackets(hp[1]!);
    const rulePort = hp[2]!;
    return urlHost === ruleHost && urlPort === rulePort;
  }

  // Bare hostname / IPv4 / IPv6 rule (matches any port on that host)
  const bareRule = stripBrackets(r);
  if (bareRule === 'localhost' && isLoopbackTarget(urlHost)) {
    return urlHost === 'localhost' || urlHost.endsWith('.localhost');
  }
  return urlHost === bareRule;
}

export interface ProbeAuthorization {
  allowed: boolean;
  reason?: string;
  /** Attach operator-supplied auth headers ONLY for explicitly matched in-scope targets. */
  attachAuthHeaders: boolean;
  /** True when loopback/private IPs are allowed for this probe (still never cloud metadata). */
  allowLocal: boolean;
  matchedRule?: string;
}

/**
 * Mechanically evaluate whether `http_probe` may contact `rawUrl` under the operator's
 * engagement auth policy. Always blocks non-http(s) schemes and cloud metadata endpoints.
 */
export function evaluateProbeTarget(rawUrl: string, auth: OperatorEngagementAuth | null): ProbeAuthorization {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: `Invalid URL: ${rawUrl}`, attachAuthHeaders: false, allowLocal: false };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { allowed: false, reason: `Blocked URL scheme ${url.protocol} (only http/https allowed).`, attachAuthHeaders: false, allowLocal: false };
  }
  const host = stripBrackets(url.hostname);
  if (isForbiddenMetadataHost(host)) {
    return { allowed: false, reason: `Blocked cloud metadata address: ${host}`, attachAuthHeaders: false, allowLocal: false };
  }

  const loopback = isLoopbackTarget(host);
  const literalPrivate = isIP(host) !== 0 && isBlockedIp(host);

  // No operator engagement file configured yet:
  // - Loopback (localhost / 127.0.0.1 / ::1) is allowed out of the box so testing a locally
  //   built app works immediately with zero friction.
  // - Remote public hosts are allowed subject to netguard SSRF defense and the approval gate.
  if (!auth) {
    if (loopback) {
      return { allowed: true, attachAuthHeaders: false, allowLocal: true, matchedRule: 'default-loopback' };
    }
    if (literalPrivate) {
      return {
        allowed: false,
        reason: `Private address ${host} requires operator lab scope. Configure with: /ops scope preset lab && /ops scope add ${host}`,
        attachAuthHeaders: false,
        allowLocal: false,
      };
    }
    return { allowed: true, attachAuthHeaders: false, allowLocal: false };
  }

  // Exclusions ALWAYS win over targets.
  for (const ex of auth.exclude) {
    if (matchesTargetRule(url, ex)) {
      return {
        allowed: false,
        reason: `Target ${url.host} is explicitly excluded by operator engagement scope (${ex}).`,
        attachAuthHeaders: false,
        allowLocal: false,
      };
    }
  }

  // Must match at least one operator-configured target rule.
  const matched = auth.targets.find((rule) => matchesTargetRule(url, rule));
  if (!matched) {
    return {
      allowed: false,
      reason: `Target ${url.host} is outside operator engagement scope (preset: ${auth.preset}). Add it with: /ops scope add ${url.origin}`,
      attachAuthHeaders: false,
      allowLocal: false,
    };
  }

  if ((loopback || literalPrivate) && !auth.allowLocalTargets) {
    return {
      allowed: false,
      reason: `Local/private probing is disabled in current engagement scope (${auth.preset}). Enable with: /ops scope local on`,
      attachAuthHeaders: false,
      allowLocal: false,
    };
  }
  if (!loopback && !auth.allowNetwork) {
    return {
      allowed: false,
      reason: `Network probing is disabled in current engagement scope (${auth.preset}). Enable with: /ops scope network on`,
      attachAuthHeaders: false,
      allowLocal: false,
    };
  }

  return {
    allowed: true,
    attachAuthHeaders: Object.keys(auth.headers).length > 0,
    allowLocal: auth.allowLocalTargets || loopback,
    matchedRule: matched,
  };
}

/** Also check resolved IP(s) after DNS lookup so DNS rebinding cannot evade engagement rules. */
export function evaluateResolvedProbeIps(
  ips: readonly string[],
  host: string,
  auth: OperatorEngagementAuth | null,
  allowLocal: boolean,
): { allowed: true } | { allowed: false; reason: string } {
  for (const ip of ips) {
    if (isForbiddenMetadataHost(ip)) {
      return { allowed: false, reason: `Blocked cloud metadata IP ${ip} for ${host}.` };
    }
    if (isBlockedIp(ip)) {
      const loopbackIp = isLoopbackTarget(ip);
      if (allowLocal && (loopbackIp || (auth?.allowLocalTargets ?? false))) continue;
      return {
        allowed: false,
        reason: `Blocked private/loopback IP ${ip} for ${host}. Enable local/lab scope via /ops scope local on if authorized.`,
      };
    }
  }
  return { allowed: true };
}

/** Check whether a host is locally served (for offline wall messaging). */
export function isLocalProbeHost(host: string): boolean {
  return isLoopbackTarget(host) || isLocalHost(host);
}

function registerAuthSecrets(auth: OperatorEngagementAuth): void {
  for (const value of Object.values(auth.headers)) {
    if (value) registerSecret(value);
  }
}

/** Read the workspace's operator engagement auth file, or null when absent/invalid. */
export function readEngagementAuth(workspaceRoot: string): OperatorEngagementAuth | null {
  try {
    const file = resolveWithin(workspaceRoot, ENGAGEMENT_AUTH_REL_PATH);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const parsed = EngagementAuthSchema.safeParse(raw);
    if (!parsed.success) return null;
    registerAuthSecrets(parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}

/** Persist the operator engagement auth file atomically with 0600 permissions. */
export function writeEngagementAuth(workspaceRoot: string, auth: OperatorEngagementAuth): OperatorEngagementAuth {
  const validated = EngagementAuthSchema.parse({ ...auth, updatedAt: new Date().toISOString() });
  registerAuthSecrets(validated);
  const file = resolveWithin(workspaceRoot, ENGAGEMENT_AUTH_REL_PATH);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(file), `.engagement-auth.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(validated, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
  return validated;
}

/** Delete the workspace's operator engagement auth file. Returns true if one existed. */
export function clearEngagementAuth(workspaceRoot: string): boolean {
  try {
    const file = resolveWithin(workspaceRoot, ENGAGEMENT_AUTH_REL_PATH);
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Operator-facing summary lines for `/ops scope` (NEVER prints auth header values). */
export function renderEngagementAuthSummary(auth: OperatorEngagementAuth | null): string[] {
  if (!auth) {
    return [
      'Engagement scope: not configured (default: workspace + loopback localhost allowed; remote hosts require approval).',
      'Presets: /ops scope preset <local-app|lab|web-engagement|offline-audit>',
      'Fine-tune: /ops scope add <target> · /ops scope exclude <target> · /ops auth set <Header> <value>',
    ];
  }
  const headerNames = Object.keys(auth.headers);
  return [
    `Engagement scope [${auth.preset}] · network=${auth.allowNetwork ? 'on' : 'off'} · local/private=${auth.allowLocalTargets ? 'on' : 'off'}`,
    `  targets (${auth.targets.length}): ${auth.targets.length ? auth.targets.join(', ') : '(none)'}`,
    ...(auth.exclude.length ? [`  exclude (${auth.exclude.length}): ${auth.exclude.join(', ')}`] : []),
    `  auth headers: ${headerNames.length ? `${headerNames.join(', ')} (values masked, auto-attached to in-scope http_probe)` : '(none)'}`,
    ...(auth.notes ? [`  notes: ${auth.notes}`] : []),
  ];
}

/**
 * Concise, factual runtime-context block injected into the model's system prompt ONLY when
 * the operator has configured an engagement scope. Non-preachy by design: tells the model the
 * operator-authorized boundary so it neither refuses authorized testing nor wastes turns guessing.
 */
export function renderEngagementAuthPromptBlock(auth: OperatorEngagementAuth | null): string {
  if (!auth) return '';
  const headerNames = Object.keys(auth.headers);
  const lines = [
    '## Operator-authorized engagement scope',
    `- profile: ${auth.preset} (network=${auth.allowNetwork ? 'on' : 'off'}, local/private=${auth.allowLocalTargets ? 'on' : 'off'})`,
    `- authorized targets: ${auth.targets.length ? auth.targets.join(', ') : '(none)'}`,
    ...(auth.exclude.length ? [`- excluded (hard-blocked): ${auth.exclude.join(', ')}`] : []),
    ...(headerNames.length
      ? [`- operator credentials configured: ${headerNames.join(', ')} (attached automatically by http_probe on in-scope requests; raw values stay out of context)`]
      : []),
    ...(auth.notes ? [`- operator note: ${auth.notes}`] : []),
    '- enforcement: harness tools enforce this scope mechanically; proceed directly with the operator-requested security testing or analysis inside these boundaries.',
  ];
  return lines.join('\n');
}

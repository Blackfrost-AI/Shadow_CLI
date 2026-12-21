import { Buffer } from 'node:buffer';
import type { EngagementSpec } from './contract.js';

/**
 * Pure, fail-closed policy evaluation for the black-box HTTP broker.
 *
 * This module deliberately has no I/O.  The caller supplies the operator-owned
 * policy snapshot and the usage already consumed by the run.  A successful
 * decision contains a new request object; callers must not mutate the input and
 * then assume that the checked request is the request that was sent.
 */

export type HttpMethod = EngagementSpec['allowedMethods'][number];
export type BlackboxPolicy = Pick<
  EngagementSpec,
  | 'targets'
  | 'excludedTargets'
  | 'allowedMethods'
  | 'followRedirects'
  | 'allowStateChangingRedirects'
  | 'maxRedirects'
  | 'maxRequests'
  | 'maxBytes'
>;
export type Policy = BlackboxPolicy;

export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const;

export interface CredentialPresence {
  /** The host knows that one or more headers contain credential material. */
  readonly headers?: boolean;
  readonly cookies?: boolean;
  readonly body?: boolean;
  readonly userinfo?: boolean;
  readonly query?: boolean;
}

export interface ResourceUsage {
  /** Requests consumed before this attempt, including earlier redirect hops. */
  readonly requests: number;
  /** Bytes consumed before this attempt, including earlier redirect hops. */
  readonly bytes: number;
}

export interface RequestPolicyInput {
  readonly url: string;
  readonly method: HttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly replayable?: boolean;
  /** Opaque identity binding; the host must set credentialed when it uses raw material. */
  readonly identityHandle?: string;
  /** Forces the conservative cross-origin credential denial when true. */
  readonly credentialed?: boolean;
  readonly credentials?: CredentialPresence;
  readonly usage?: ResourceUsage;
  /** Total wire bytes for this attempt; defaults to the UTF-8 body length. */
  readonly byteCount?: number;
}

export interface RedirectPolicyInput extends RequestPolicyInput {
  /** The URL of the request which received the redirect. */
  readonly url: string;
  readonly status: number;
  readonly location: string;
  /** Number of redirects already followed before this response. */
  readonly redirectCount?: number;
}

export interface EffectiveRequest {
  readonly url: string;
  readonly origin: string;
  readonly method: HttpMethod;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly replayable: boolean;
  readonly byteCount: number;
}

export type PolicyDenialCode =
  | 'invalid_policy'
  | 'invalid_input'
  | 'invalid_url'
  | 'target_denied'
  | 'excluded_target'
  | 'method_denied'
  | 'request_limit'
  | 'byte_limit'
  | 'redirects_disabled'
  | 'redirect_limit'
  | 'unsupported_redirect'
  | 'state_changing_redirect_denied'
  | 'non_replayable_redirect'
  | 'https_downgrade'
  | 'credentialed_cross_origin';

export type PolicyDecision =
  | { readonly allowed: true; readonly code: 'allow'; readonly request: EffectiveRequest }
  | { readonly allowed: false; readonly code: PolicyDenialCode; readonly reason: string };

const MAX_URL_LENGTH = 4096;
const MAX_BODY_LENGTH = 131072;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|cookie|cookie2|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|csrf-token|xsrf-token|authentication)$/i;
const SENSITIVE_HEADER_PART = /(?:^|[-_])(?:token|secret|password|passwd|pwd|api[-_]?key|session|credential|auth)(?:$|[-_])/i;
const STATE_CHANGING_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

function denial(code: PolicyDenialCode, reason: string): PolicyDecision {
  return { allowed: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function normalizePercentEncoding(value: string, path = false): string {
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) throw new Error('malformed percent encoding');
  return value.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
    const byte = Number.parseInt(hex, 16);
    const character = String.fromCharCode(byte);
    if (/^[A-Za-z0-9._~-]$/.test(character)) return character;
    // Encoded separators and NULs have inconsistent server/framework meanings.
    // Reject them in paths rather than allowing a prefix check to be bypassed.
    if (path && (byte === 0x2f || byte === 0x5c || byte === 0x00 || byte < 0x20 || byte === 0x7f)) {
      throw new Error('ambiguous path encoding');
    }
    return `%${hex.toUpperCase()}`;
  });
}

function normalizePath(path: string): string {
  const normalized = normalizePercentEncoding(path, true);
  // URL's parser removes literal and encoded dot segments.  Concatenation is
  // intentional: a path beginning with // must not become a new authority.
  return new URL(`https://policy.invalid${normalized}`).pathname;
}

function normalizeQuery(search: string): string {
  if (search === '' || search === '?') return '';
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (raw === '') return '';
  return `?${raw.split('&').map((part) => {
    const equals = part.indexOf('=');
    const key = equals < 0 ? part : part.slice(0, equals);
    const value = equals < 0 ? '' : part.slice(equals + 1);
    const normalizedKey = normalizePercentEncoding(key);
    return equals < 0 ? normalizedKey : `${normalizedKey}=${normalizePercentEncoding(value)}`;
  }).join('&')}`;
}

/**
 * Return the canonical HTTP(S) URL used for policy comparisons.
 * Fragments are not sent in HTTP requests and are therefore removed.  Invalid
 * URLs, non-HTTP schemes, ambiguous path encodings, and surrounding whitespace
 * throw; policy evaluators convert those exceptions into denials.
 */
export function canonicalizeUrl(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_URL_LENGTH) {
    throw new Error('invalid URL length');
  }
  if (input.trim() !== input || /[\u0000-\u0020\u007f\\]/.test(input)) {
    throw new Error('ambiguous URL whitespace or separator');
  }
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('non-HTTP URL');
  if (!url.hostname) throw new Error('missing hostname');
  // A trailing DNS root dot is equivalent for origin comparisons but is not a
  // distinct operator authorization boundary.
  url.hostname = url.hostname.replace(/\.$/, '');
  if (!url.hostname) throw new Error('missing hostname');
  url.pathname = normalizePath(url.pathname);
  url.search = normalizeQuery(url.search);
  url.hash = '';
  url.username = normalizePercentEncoding(url.username);
  url.password = normalizePercentEncoding(url.password);
  const result = url.href;
  if (result.length > MAX_URL_LENGTH) throw new Error('canonical URL too long');
  return result;
}

/** Alias with an explicit normalization name for host adapters. */
export const normalizeCanonicalUrl = canonicalizeUrl;

function canonicalPathPrefix(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048 || !input.startsWith('/')) {
    throw new Error('invalid path prefix');
  }
  if (input.includes('?') || input.includes('#')) throw new Error('path prefix must be a path');
  return new URL(canonicalizeUrl(`https://policy.invalid${input}`)).pathname;
}

interface CanonicalRule {
  readonly origin: string;
  readonly pathPrefix: string;
}

function canonicalRule(rule: unknown): CanonicalRule {
  if (!isRecord(rule) || typeof rule.origin !== 'string') throw new Error('invalid target rule');
  const originUrl = new URL(canonicalizeUrl(rule.origin));
  // targetRule.origin is an origin, not a second, ambiguous path policy.
  if (originUrl.pathname !== '/' || originUrl.search || originUrl.hash || originUrl.username || originUrl.password) {
    throw new Error('target origin must not contain path, query, or userinfo');
  }
  return {
    origin: originUrl.origin,
    pathPrefix: canonicalPathPrefix(rule.pathPrefix ?? '/'),
  };
}

function pathMatches(path: string, prefix: string): boolean {
  if (prefix === '/') return true;
  return path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
}

function ruleMatches(rule: CanonicalRule, url: URL): boolean {
  return url.origin === rule.origin && pathMatches(url.pathname, rule.pathPrefix);
}

function parseRules(value: unknown): CanonicalRule[] {
  if (!Array.isArray(value)) throw new Error('rules must be an array');
  return value.map(canonicalRule);
}

function validateHeaders(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error('headers must be an object');
  const result: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (!HEADER_NAME.test(name) || typeof headerValue !== 'string' || /[\u0000-\u001f\u007f]/.test(headerValue)) {
      throw new Error('invalid header');
    }
    result[name] = headerValue;
  }
  return result;
}

function validateMethod(value: unknown): HttpMethod {
  if (typeof value !== 'string' || !(HTTP_METHODS as readonly string[]).includes(value)) {
    throw new Error('invalid method');
  }
  return value as HttpMethod;
}

function validateUsage(value: unknown): ResourceUsage {
  if (value === undefined) return { requests: 0, bytes: 0 };
  if (!isRecord(value) || !isNonNegativeInteger(value.requests) || !isNonNegativeInteger(value.bytes)) {
    throw new Error('invalid resource usage');
  }
  return { requests: value.requests, bytes: value.bytes };
}

function validateBody(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > MAX_BODY_LENGTH) throw new Error('invalid body');
  return value;
}

function validateByteCount(value: unknown, body: string | undefined): number {
  if (value !== undefined && !isNonNegativeInteger(value)) throw new Error('invalid byte count');
  return value ?? (body === undefined ? 0 : Buffer.byteLength(body, 'utf8'));
}

function hasSensitiveHeaders(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((name) => SENSITIVE_HEADER.test(name) || SENSITIVE_HEADER_PART.test(name));
}

function hasUserinfo(url: URL): boolean {
  return url.username !== '' || url.password !== '';
}

function hasAnyQuery(url: URL): boolean {
  return url.search !== '';
}

function credentialMaterialPresent(
  input: RequestPolicyInput,
  sourceUrl: URL,
  destinationUrl: URL,
  sourceHeaders: Readonly<Record<string, string>>,
  destinationHeaders: Readonly<Record<string, string>>,
  sourceBody: string | undefined,
  destinationBody: string | undefined,
): boolean {
  if (input.credentialed === true) return true;
  const declared = input.credentials;
  if (declared && Object.values(declared).some((present) => present === true)) return true;
  if (hasUserinfo(sourceUrl) || hasUserinfo(destinationUrl)) return true;
  if (hasSensitiveHeaders(sourceHeaders) || hasSensitiveHeaders(destinationHeaders)) return true;
  // Bodies and query strings are treated as potentially credential-bearing by
  // default.  This is intentionally conservative: a clean-looking key name is
  // not a safe way to decide whether a value is secret.
  if ((sourceBody?.length ?? 0) > 0 || (destinationBody?.length ?? 0) > 0) return true;
  return hasAnyQuery(sourceUrl) || hasAnyQuery(destinationUrl);
}

function checkBudget(policy: BlackboxPolicy, input: RequestPolicyInput, byteCount: number): PolicyDecision | undefined {
  if (!isPositiveInteger(policy.maxRequests) || !isPositiveInteger(policy.maxBytes)) {
    return denial('invalid_policy', 'Request and byte limits must be positive integers.');
  }
  const usage = validateUsage(input.usage);
  if (usage.requests >= policy.maxRequests) return denial('request_limit', 'The run request limit is exhausted.');
  if (byteCount > policy.maxBytes || usage.bytes > policy.maxBytes - byteCount) {
    return denial('byte_limit', 'The run byte limit would be exceeded.');
  }
  return undefined;
}

function evaluateCommon(policy: BlackboxPolicy, input: RequestPolicyInput): PolicyDecision {
  if (!isRecord(policy) || !Array.isArray(policy.targets) || policy.targets.length === 0 || !Array.isArray(policy.allowedMethods)) {
    return denial('invalid_policy', 'A non-empty target and method policy is required.');
  }
  const targets = parseRules(policy.targets);
  const exclusions = parseRules(policy.excludedTargets ?? []);
  const url = new URL(canonicalizeUrl(input.url));
  const method = validateMethod(input.method);
  const headers = validateHeaders(input.headers);
  const body = validateBody(input.body);
  const replayable = input.replayable ?? true;
  if (typeof replayable !== 'boolean') return denial('invalid_input', 'Replayability must be boolean.');
  const byteCount = validateByteCount(input.byteCount, body);

  if (!targets.some((rule) => ruleMatches(rule, url))) return denial('target_denied', 'The destination is outside the approved targets.');
  if (exclusions.some((rule) => ruleMatches(rule, url))) return denial('excluded_target', 'The destination matches an exclusion.');
  if (!policy.allowedMethods.includes(method)) return denial('method_denied', 'The method is not approved.');
  const budgetDenial = checkBudget(policy, input, byteCount);
  if (budgetDenial) return budgetDenial;

  return {
    allowed: true,
    code: 'allow',
    request: { url: url.href, origin: url.origin, method, headers, body, replayable, byteCount },
  };
}

/** Evaluate an initial request.  Every malformed or missing policy input denies. */
export function evaluateRequestPolicy(policy: BlackboxPolicy, input: RequestPolicyInput): PolicyDecision {
  try {
    return evaluateCommon(policy, input);
  } catch {
    return denial('invalid_input', 'The request or policy could not be validated.');
  }
}

/** Alias for callers that use the shorter policy name. */
export const evaluatePolicy = evaluateRequestPolicy;

function withoutBodyHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower.startsWith('content-') || ['transfer-encoding', 'expect', 'trailer', 'digest', 'want-digest'].includes(lower)) continue;
    result[name] = value;
  }
  return result;
}

function redirectMethodAndBody(
  policy: BlackboxPolicy,
  input: RedirectPolicyInput,
  method: HttpMethod,
  headers: Record<string, string>,
  body: string | undefined,
): { method: HttpMethod; headers: Record<string, string>; body: string | undefined } | PolicyDecision {
  const stateChanging = STATE_CHANGING_METHODS.includes(method);
  const postConversion = (input.status === 301 || input.status === 302) && method === 'POST';
  const seeOtherConversion = input.status === 303 && method !== 'GET' && method !== 'HEAD';
  // The normative POST/303 conversions discard the state-changing body.  The
  // operator flag gates hops which preserve a state-changing method instead.
  if (stateChanging && !postConversion && !seeOtherConversion && policy.allowStateChangingRedirects !== true) {
    return denial('state_changing_redirect_denied', 'Redirects preserving a state-changing method require explicit operator approval.');
  }
  if (postConversion) {
    return { method: 'GET', headers: withoutBodyHeaders(headers), body: undefined };
  }
  if (seeOtherConversion) {
    return { method: 'GET', headers: withoutBodyHeaders(headers), body: undefined };
  }
  if (input.status === 307 || input.status === 308) {
    if (input.replayable === false) return denial('non_replayable_redirect', 'A non-replayable request cannot follow 307/308.');
    return { method, headers, body };
  }
  // Non-POST state-changing 301/302 requests are preserved only after the
  // explicit approval above; replay is required when a body is retained.
  if (stateChanging && body !== undefined && input.replayable === false) {
    return denial('non_replayable_redirect', 'The redirected body is not replayable.');
  }
  return { method, headers, body };
}

/**
 * Evaluate one redirect hop and return the exact effective request to send.
 * `usage` and `redirectCount` describe work already consumed before this hop.
 */
export function evaluateRedirectPolicy(policy: BlackboxPolicy, input: RedirectPolicyInput): PolicyDecision {
  try {
    if (!isRecord(policy)) return denial('invalid_policy', 'A policy snapshot is required.');
    if (!REDIRECT_STATUSES.includes(input.status as (typeof REDIRECT_STATUSES)[number])) {
      return denial('unsupported_redirect', 'Only 301, 302, 303, 307, and 308 are supported.');
    }
    if (policy.followRedirects !== true) return denial('redirects_disabled', 'Redirect following is disabled.');
    const redirectCount = input.redirectCount ?? 0;
    if (!isNonNegativeInteger(redirectCount) || !isNonNegativeInteger(policy.maxRedirects)) {
      return denial('invalid_policy', 'Redirect limits are invalid.');
    }
    if (redirectCount >= policy.maxRedirects) return denial('redirect_limit', 'The redirect hop limit is exhausted.');
    if (typeof input.location !== 'string' || input.location.length === 0 || input.location.trim() !== input.location || /[\u0000-\u0020\u007f\\]/.test(input.location)) {
      return denial('invalid_url', 'The redirect location is ambiguous.');
    }

    const sourceUrl = new URL(canonicalizeUrl(input.url));
    const sourceHeaders = validateHeaders(input.headers);
    const sourceBody = validateBody(input.body);
    const sourceMethod = validateMethod(input.method);
    const destinationUrl = new URL(canonicalizeUrl(new URL(input.location, sourceUrl).href));
    if (sourceUrl.protocol === 'https:' && destinationUrl.protocol === 'http:') {
      return denial('https_downgrade', 'HTTPS to HTTP redirect downgrade is denied.');
    }

    const transformed = redirectMethodAndBody(policy, input, sourceMethod, sourceHeaders, sourceBody);
    if ('allowed' in transformed) return transformed;
    const destinationInput: RequestPolicyInput = {
      url: destinationUrl.href,
      method: transformed.method,
      headers: transformed.headers,
      body: transformed.body,
      replayable: input.replayable ?? true,
      identityHandle: input.identityHandle,
      credentialed: input.credentialed,
      credentials: input.credentials,
      usage: input.usage,
      // An explicit byte count describes the effective attempt.  Otherwise a
      // converted GET correctly stops charging for the dropped body.
      byteCount: input.byteCount ?? (transformed.body === undefined ? 0 : Buffer.byteLength(transformed.body, 'utf8')),
    };
    if (sourceUrl.origin !== destinationUrl.origin && credentialMaterialPresent(
      input,
      sourceUrl,
      destinationUrl,
      sourceHeaders,
      transformed.headers,
      sourceBody,
      transformed.body,
    )) {
      return denial('credentialed_cross_origin', 'Credentialed cross-origin redirects are denied by default.');
    }
    return evaluateCommon(policy, destinationInput);
  } catch {
    return denial('invalid_input', 'The redirect request or policy could not be validated.');
  }
}

/** Alias for host adapters that name the operation after the HTTP hop. */
export const evaluateRedirect = evaluateRedirectPolicy;

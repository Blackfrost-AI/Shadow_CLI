/**
 * `http_probe` — authorized HTTP/API security probing tool (Phase 5).
 *
 * Unlike `web_fetch` (which strips pages to readable prose and blocks all localhost/private
 * addresses), `http_probe` is built for security testing and web-app engineering:
 *   - Supports GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS with custom headers & body.
 *   - Returns exact status, timing, full headers, Set-Cookie flag audit, security headers
 *     checklist, redirect chain (manual by default so 30x Location + cookies stay visible),
 *     and bounded raw body preview.
 *   - Enforces the operator's engagement scope mechanically (`src/security/engagementAuth.ts`):
 *     out-of-scope and excluded targets are denied before any socket opens; operator-supplied
 *     auth headers (`/ops auth set`) are attached ONLY to matching in-scope origins and NEVER
 *     forwarded across cross-origin redirects.
 *   - Loopback (`localhost`, `127.0.0.1`, `::1`) works out of the box with zero friction so
 *     Shadow can test/red-team a local app it just built — even in `--offline` mode.
 *   - All traffic flows through `shadowFetch()` (offline wall, cloud-metadata hard block,
 *     DNS pinning, quarantine policy, and `~/.shadow/egress.log` receipts).
 *   - All target response data is enveloped in `envelopUntrusted` with `summaryOnly: true`
 *     so hostile target responses cannot prompt-inject the model.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { shadowFetch } from '../safety/egress.js';
import { envelopUntrusted } from '../safety/envelope.js';
import {
  evaluateProbeTarget,
  evaluateResolvedProbeIps,
  isLoopbackTarget,
  readEngagementAuth,
  validateAuthHeader,
} from '../security/engagementAuth.js';
import { redactString } from '../util/redact.js';
import { clamp } from './util.js';
import { fail, ok, type Tool, type ToolResult } from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_REQUEST_BODY_BYTES = 128 * 1024;
const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_BODY_CHARS = 8_000;
const MAX_BODY_CHARS = 32_000;
const MAX_OUTPUT_CHARS = 36_000;

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

const schema = z
  .object({
    url: z.string().min(1).max(4096).describe('Target http:// or https:// URL.'),
    method: z.enum(METHODS).optional().describe('HTTP method (default GET).'),
    headers: z.record(z.string(), z.string()).optional().describe('Optional custom HTTP request headers.'),
    body: z.string().max(MAX_REQUEST_BODY_BYTES).optional().describe('Optional request body (ignored on GET/HEAD).'),
    follow_redirects: z.boolean().optional().describe('Follow 30x redirects (default false so raw Location & Set-Cookie headers stay visible).'),
    max_redirects: z.number().int().min(1).max(10).optional().describe('Maximum redirects when follow_redirects is true (default 5).'),
    include_body: z.boolean().optional().describe('Include bounded response body preview (default true).'),
    max_body_chars: z.number().int().min(0).max(MAX_BODY_CHARS).optional().describe('Maximum response body preview characters (default 8000).'),
    timeout_ms: z.number().int().min(500).max(MAX_TIMEOUT_MS).optional().describe('Per-request timeout in milliseconds (default 15000, max 60000).'),
    use_engagement_auth: z.boolean().optional().describe('Attach operator-configured /ops auth headers on in-scope targets (default true; pass false to test unauthenticated behavior).'),
  })
  .strict();

export type HttpProbeInput = z.infer<typeof schema>;

export interface CookieAudit {
  name: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string | null;
  path: string | null;
  domain: string | null;
  flagsMissing: string[];
}

export interface SecurityHeadersAudit {
  csp: string | null;
  hsts: string | null;
  xFrameOptions: string | null;
  xContentTypeOptions: string | null;
  referrerPolicy: string | null;
  corsOrigin: string | null;
  corsCredentials: string | null;
  server: string | null;
  poweredBy: string | null;
}

export interface HttpProbeData {
  method: string;
  requestedUrl: string;
  finalUrl: string;
  status: number;
  statusText: string;
  elapsedMs: number;
  redirects: Array<{ status: number; from: string; location: string }>;
  headers: Record<string, string>;
  cookies: CookieAudit[];
  securityHeaders: SecurityHeadersAudit;
  bodyBytes: number;
  bodyPreview?: string;
  bodyTruncated: boolean;
  engagement: {
    matchedRule?: string;
    authHeadersAttached: string[];
  };
}

function parseSetCookie(raw: string): CookieAudit {
  const parts = raw.split(';').map((p) => p.trim()).filter(Boolean);
  const first = parts[0] ?? '';
  const eq = first.indexOf('=');
  const name = eq >= 0 ? first.slice(0, eq).trim() : first.trim();
  let httpOnly = false;
  let secure = false;
  let sameSite: string | null = null;
  let path: string | null = null;
  let domain: string | null = null;
  for (const attr of parts.slice(1)) {
    const idx = attr.indexOf('=');
    const k = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase();
    const v = idx >= 0 ? attr.slice(idx + 1).trim() : '';
    if (k === 'httponly') httpOnly = true;
    else if (k === 'secure') secure = true;
    else if (k === 'samesite') sameSite = v || null;
    else if (k === 'path') path = v || null;
    else if (k === 'domain') domain = v || null;
  }
  const flagsMissing: string[] = [];
  if (!httpOnly) flagsMissing.push('HttpOnly');
  if (!secure) flagsMissing.push('Secure');
  if (!sameSite) flagsMissing.push('SameSite');
  return { name: name || '(unnamed)', httpOnly, secure, sameSite, path, domain, flagsMissing };
}

function extractSetCookies(headers: Headers): CookieAudit[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    return withGetSetCookie.getSetCookie().map(parseSetCookie);
  }
  const single = headers.get('set-cookie');
  return single ? [parseSetCookie(single)] : [];
}

function auditSecurityHeaders(headers: Headers): SecurityHeadersAudit {
  return {
    csp: headers.get('content-security-policy'),
    hsts: headers.get('strict-transport-security'),
    xFrameOptions: headers.get('x-frame-options'),
    xContentTypeOptions: headers.get('x-content-type-options'),
    referrerPolicy: headers.get('referrer-policy'),
    corsOrigin: headers.get('access-control-allow-origin'),
    corsCredentials: headers.get('access-control-allow-credentials'),
    server: headers.get('server'),
    poweredBy: headers.get('x-powered-by'),
  };
}

async function resolveHostIps(host: string): Promise<string[]> {
  const bare = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(bare)) return [bare];
  if (isLoopbackTarget(bare)) return ['127.0.0.1'];
  try {
    const records = await lookup(bare, { all: true });
    return records.map((r) => r.address);
  } catch {
    return [];
  }
}

function headersObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = redactString(value);
  });
  return out;
}

export const httpProbe: Tool<HttpProbeInput, HttpProbeData> = {
  name: 'http_probe',
  risk: 'network',
  deferred: true,
  searchAliases: [
    'http', 'probe', 'request', 'curl', 'headers', 'cors', 'cookies', 'redirect',
    'endpoint', 'api', 'tls', 'webapp', 'pentest', 'redteam', 'burp', 'fuzz', 'auth', 'idor',
  ],
  inputSchema: schema,
  description:
    'Send an authorized HTTP request and inspect raw status, timing, response headers, Set-Cookie ' +
    'security flags, security headers (CSP/HSTS/CORS/XFO), redirect Location hops (manual by default), ' +
    'and bounded response body. Enforces operator /ops scope mechanically (out-of-scope and excluded ' +
    'targets are denied; /ops auth headers attach automatically on in-scope origins and never cross ' +
    'origin redirects). Loopback (localhost/127.0.0.1/::1) works immediately for testing local apps.',
  async run(input: HttpProbeInput, ctx): Promise<ToolResult<HttpProbeData>> {
    const started = Date.now();
    const failNow = (code: string, message: string) =>
      fail('http_probe', 'network', Date.now() - started, code, message);

    const method = input.method ?? 'GET';
    const followRedirects = input.follow_redirects === true;
    const maxRedirects = input.max_redirects ?? 5;
    const includeBody = input.include_body !== false;
    const maxBodyChars = input.max_body_chars ?? DEFAULT_BODY_CHARS;
    const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const useEngagementAuth = input.use_engagement_auth !== false;

    // Validate caller-supplied headers up front.
    const customHeaders: Record<string, string> = {};
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        const checked = validateAuthHeader(k, v);
        if (!checked.ok) return failNow('bad_header', checked.reason);
        customHeaders[checked.name] = checked.value;
      }
    }

    const auth = readEngagementAuth(ctx.workspaceRoot);
    let currentUrl = input.url;
    let initialOrigin: string | null = null;
    const redirects: Array<{ status: number; from: string; location: string }> = [];
    let authHeadersAttached: string[] = [];
    let matchedRule: string | undefined;

    try {
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const verdict = evaluateProbeTarget(currentUrl, auth);
        if (!verdict.allowed) {
          return failNow('scope_denied', verdict.reason ?? `Target denied by engagement policy: ${currentUrl}`);
        }
        const parsed = new URL(currentUrl);
        if (initialOrigin === null) {
          initialOrigin = parsed.origin;
          matchedRule = verdict.matchedRule;
        }

        const ips = await resolveHostIps(parsed.hostname);
        if (ips.length === 0) {
          return failNow('dns_failed', `Could not resolve host: ${parsed.hostname}`);
        }
        const ipCheck = evaluateResolvedProbeIps(ips, parsed.hostname, auth, verdict.allowLocal);
        if (!ipCheck.allowed) {
          return failNow('ssrf_blocked', ipCheck.reason);
        }

        // Build per-hop headers. Operator auth headers attach ONLY on the same origin as the
        // initial authorized request (never leaked across cross-origin redirects).
        const reqHeaders: Record<string, string> = {};
        const sameOrigin = parsed.origin === initialOrigin;
        const attachedThisHop: string[] = [];
        if (useEngagementAuth && verdict.attachAuthHeaders && auth && sameOrigin) {
          for (const [k, v] of Object.entries(auth.headers)) {
            reqHeaders[k] = v;
            attachedThisHop.push(k);
          }
        }
        // Custom headers from the call can override specific headers (e.g. testing auth mutation).
        for (const [k, v] of Object.entries(customHeaders)) {
          // Strip case-insensitive duplicates before setting.
          for (const existing of Object.keys(reqHeaders)) {
            if (existing.toLowerCase() === k.toLowerCase()) delete reqHeaders[existing];
          }
          reqHeaders[k] = v;
        }
        if (hop === 0) authHeadersAttached = attachedThisHop;

        const effectiveMethod = hop === 0 ? method : 'GET';
        const hasBody = effectiveMethod !== 'GET' && effectiveMethod !== 'HEAD' && input.body !== undefined;
        const deadline = AbortSignal.timeout(timeoutMs);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;

        const resp = await shadowFetch(
          currentUrl,
          {
            method: effectiveMethod,
            headers: reqHeaders,
            body: hasBody ? input.body : undefined,
            redirect: 'manual',
            signal,
          },
          {
            purpose: 'http-probe',
            origin: verdict.allowLocal ? 'user' : 'model',
            ssrf: verdict.allowLocal ? 'metadata' : 'netguard',
            pinnedIps: ips,
          },
        );

        const isRedirect = resp.status >= 300 && resp.status < 400 && resp.headers.has('location');
        if (followRedirects && isRedirect && hop < maxRedirects) {
          const location = resp.headers.get('location')!;
          const nextUrl = new URL(location, currentUrl).toString();
          redirects.push({ status: resp.status, from: currentUrl, location: nextUrl });
          // Drain/cancel unread body cleanly so sockets can close.
          try { await resp.body?.cancel(); } catch { /* ignore */ }
          currentUrl = nextUrl;
          continue;
        }

        let rawBytes = 0;
        let bodyPreview: string | undefined;
        let bodyTruncated = false;
        if (effectiveMethod === 'HEAD' || !includeBody) {
          try { await resp.body?.cancel(); } catch { /* ignore */ }
        } else {
          const buf = await readCappedBody(resp, MAX_RESPONSE_BODY_BYTES);
          rawBytes = buf.bytes;
          bodyTruncated = buf.truncated;
          const decoded = redactString(buf.text);
          if (decoded.length > maxBodyChars) {
            bodyPreview = decoded.slice(0, maxBodyChars);
            bodyTruncated = true;
          } else {
            bodyPreview = decoded;
          }
        }

        const data: HttpProbeData = {
          method,
          requestedUrl: input.url,
          finalUrl: currentUrl,
          status: resp.status,
          statusText: resp.statusText,
          elapsedMs: Date.now() - started,
          redirects,
          headers: headersObject(resp.headers),
          cookies: extractSetCookies(resp.headers),
          securityHeaders: auditSecurityHeaders(resp.headers),
          bodyBytes: rawBytes,
          ...(includeBody ? { bodyPreview } : {}),
          bodyTruncated,
          engagement: {
            ...(matchedRule ? { matchedRule } : {}),
            authHeadersAttached,
          },
        };

        const payload = clamp(JSON.stringify(data, null, 2), MAX_OUTPUT_CHARS - 2048);
        const summary = envelopUntrusted({ tool: 'http_probe', source: currentUrl, content: payload });
        return { ...ok('http_probe', 'network', Date.now() - started, summary, data), summaryOnly: true };
      }

      return failNow('too_many_redirects', `Exceeded maximum redirects (${maxRedirects}).`);
    } catch (e) {
      const msg = (e as Error).message || 'HTTP probe failed.';
      if (/offline/i.test(msg)) return failNow('offline', msg);
      if (/quarantine|allowlist|egress/i.test(msg)) return failNow('egress_denied', msg);
      if (/blocked address|metadata/i.test(msg)) return failNow('ssrf_blocked', msg);
      if (/abort|timeout/i.test(msg) || ctx.signal?.aborted) return failNow('timeout', msg);
      return failNow('probe_error', msg);
    }
  },
};

async function readCappedBody(resp: Response, maxBytes: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!resp.body) {
    const text = await resp.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      return { text: Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8'), bytes, truncated: true };
    }
    return { text, bytes, truncated: false };
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (bytes + value.byteLength > maxBytes) {
        const take = Math.max(0, maxBytes - bytes);
        if (take > 0) chunks.push(Buffer.from(value.subarray(0, take)));
        bytes += take;
        truncated = true;
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
      chunks.push(Buffer.from(value));
      bytes += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated };
}

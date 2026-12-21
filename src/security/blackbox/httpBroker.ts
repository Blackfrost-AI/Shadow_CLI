import { Buffer } from 'node:buffer';
import { resolve as resolvePath } from 'node:path';
import {
  createTransportTelemetryRecorder,
  shadowFetch,
  unknownTransportTelemetry,
  type TransportTelemetryRecorder,
  type TransportTelemetryResult,
} from '../../safety/egress.js';
import { envelopUntrusted, fitPayload } from '../../safety/envelope.js';
import {
  blackboxHttpInputSchema,
  resolveBlackboxEvidenceHeadPath,
  sha256,
  type BlackboxHttpInput,
  type EngagementSpec,
  type EvidenceReceipt,
  type RunCapability,
} from './contract.js';
import {
  canonicalizeUrl,
  evaluateRedirectPolicy,
  evaluateRequestPolicy,
  type EffectiveRequest,
  type HttpMethod,
  type ResourceUsage,
} from './policy.js';
import { BlackboxPolicyStore } from './policyStore.js';
import { BlackboxIdentitySessions, type IdentitySession } from './httpSession.js';
import { BlackboxEvidenceStore, type ObservationInput } from './evidence.js';
import { authorizeBlackboxToolCall } from './roles.js';
import type { Tool, ToolContext, ToolResult } from '../../tools/types.js';
import { fail, ok } from '../../tools/types.js';

export interface BrokerRequestResult {
  /** Host-minted receipts. URLs, headers, and previews are sanitized before minting. */
  receipts: EvidenceReceipt[];
  finalStatus: number;
  finalUrl: string;
  finalMethod: HttpMethod;
  /** Preview and byte count for the final observed response, not the whole chain. */
  bodyPreview: string;
  bodyBytes: number;
  totalBodyBytes: number;
  truncated: boolean;
  survivingSideEffects: string[];
  /** True once any redirect hop reached the transport socket attempt. */
  socketAttempted: boolean;
  denial?: { code: string; reason: string };
}

export interface BrokerHostBinding {
  /** Host-owned role and run facts; model input must match these exactly. */
  readonly runId: string;
  readonly role: BlackboxHttpInput['role'];
  /** Assert that the supplied session store was constructed for this capability. */
  assertSessionsBound(capability: RunCapability): void;
}

export interface BrokerDependencies {
  policyStore: BlackboxPolicyStore;
  sessions: BlackboxIdentitySessions;
  evidence: BlackboxEvidenceStore;
  hostBinding: BrokerHostBinding;
  /** Optional host resource gate. Protocol/accounting failures latch the broker closed. */
  resources?: {
    reserve(ctx: ToolContext, input: { kind: 'http-request'; bytes: number; templateId: string; identityHandle: string }): Promise<{
      operationId: string;
      usage: ResourceUsage;
    }>;
    settle(operationId: string, outcome: {
      /** Total request + response bytes for this hop, or a conservative lower bound. */
      bytes: number;
      status: 'completed' | 'denied' | 'failed' | 'cancelled';
      socketAttempted?: boolean;
      /** Unknown means bytes are a lower bound and must quarantine the root. */
      byteConfidence?: 'known' | 'unknown';
    }): Promise<void>;
    usage(): ResourceUsage;
    cancellationLinearizationPoint?: number;
  };
  /**
   * Injectable transport for tests; production exclusively uses shadowFetch.
   * The optional recorder is scoped to this exact call/redirect hop. Legacy
   * three-argument functions remain valid, but ignored telemetry settles unknown.
   */
  fetch?: (url: string, init: RequestInit, signal: AbortSignal, transportTelemetry?: TransportTelemetryRecorder) => Promise<Response>;
  /**
   * Explicit non-hardened compatibility for an injected transport that ignores
   * the recorder. Never enable this for requireRunPathTemplates production.
   * Estimated bytes are identified as legacy estimates at this boundary rather
   * than silently being inferred from function arity or a successful response.
   */
  allowLegacyEstimatedTransportBytes?: boolean;
  now?: () => number;
  maxBodyPreview?: number;
  cancellationLinearizationPoint?: number;
}

interface HopOutcome {
  next?: EffectiveRequest;
  denial?: { code: string; reason: string };
  observation?: {
    status: number;
    url: string;
    method: HttpMethod;
    bodyPreview: string;
    bodyBytes: number;
    truncated: boolean;
  };
  socketAttempted: boolean;
  transportFailed: boolean;
}

interface MaterializedRequest {
  headers: Record<string, string>;
  credentialed: boolean;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_HEADERS = 8;
const MAX_RESPONSE_HEADER_CHARS = 256;
const MAX_SET_COOKIES = 32;
const MAX_SET_COOKIE_CHARS = 8192;
const DEFAULT_RESULT_CAP = 64_000;
const TRANSPORT_TELEMETRY_TIMEOUT_MS = 250;
const INVALID_URL = 'http://blackbox.invalid/';
const UNKNOWN_EFFECTS = 'Remote delivery and side effects may be unknown; prior effects cannot be retracted.';
const RESPONSE_EFFECTS = 'A remote response was received; remote side effects cannot be excluded.';
const BODY_HEADERS = new Set([
  'content-encoding', 'content-language', 'content-length', 'content-location', 'content-md5',
  'content-range', 'content-type', 'digest', 'expect', 'trailer', 'transfer-encoding', 'want-digest',
]);
// Fetch/Undici owns these transport headers. Forwarding an operator template's
// Transfer-Encoding (or connection-specific headers) can fail before a socket or
// create a different request than the policy approved.
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const SAFE_HEADER_NAMES = new Set(['accept', 'accept-language', 'user-agent']);
const RESPONSE_HEADER_ALLOWLIST = new Set(['content-length', 'content-type']);
// Node and common HTTP stacks add these transport headers automatically. They
// are not credential material and must not blank an otherwise safe preview.
// Unknown application headers remain fail-closed below.
const BENIGN_TRANSPORT_HEADERS = new Set([
  'date', 'connection', 'keep-alive', 'transfer-encoding', 'server', 'via',
]);
const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|cookie|cookie2|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|csrf-token|xsrf-token|authentication)$/i;
const SENSITIVE_HEADER_PART = /(?:^|[-_])(?:token|secret|password|passwd|pwd|api[-_]?key|session|credential|auth)(?:$|[-_])/i;
const SENSITIVE_TEXT = /(["']?[a-z0-9_-]*(?:authorization|token|secret|password|passwd|api[_-]?key|session|credential|cookie|auth)[a-z0-9_-]*["']?)(\s*[:=]\s*)(["']?)([^\s,;}"']+)/gi;

const REASONS: Readonly<Record<string, string>> = {
  invalid_input: 'The request input is invalid.',
  capability_denied: 'The host capability is stale, revoked, expired, or invalid.',
  role_binding_denied: 'The asserted role or run does not match host-owned binding facts.',
  tool_denied: 'The role is not approved for black-box HTTP.',
  invalid_role: 'The role is not approved for black-box HTTP.',
  delegation_denied: 'Delegation is forbidden for black-box roles.',
  evidence_binding_denied: 'The evidence store is not bound to this run and policy.',
  evidence_failed: 'The host could not mint a complete evidence receipt.',
  template_denied: 'The request template is not in the operator policy.',
  identity_template_denied: 'The identity is not approved for this template.',
  identity_origin_denied: 'The identity is not approved for the request origin.',
  identity_session_denied: 'The identity session is missing, stale, or bound to another run.',
  request_override_denied: 'Model request overrides are disabled by operator policy.',
  credential_override_denied: 'Model overrides cannot replace credential or cookie headers.',
  resource_usage_failed: 'Host resource accounting is unavailable or invalid.',
  resource_reserve_failed: 'The host resource reservation failed; no socket was attempted.',
  resource_protocol_failed: 'The host resource adapter returned an invalid reservation.',
  resource_settle_failed: 'The host resource settlement failed; accounting is no longer trustworthy.',
  resource_fault: 'Host resource accounting previously failed; further network access is denied.',
  cancelled: 'Request cancelled before the next socket attempt.',
  transport_failed: 'The transport failed; remote delivery and side effects may be unknown.',
  response_read_failed: 'The response body could not be read completely.',
  response_limit: 'The response exceeded host processing limits.',
  internal_error: 'The host broker failed closed on an internal error.',
};

function publicReason(code: string): string {
  return REASONS[code] ?? 'The request was denied by host policy.';
}

function emptyResult(code: string): BrokerRequestResult {
  return {
    receipts: [], finalStatus: 0, finalUrl: INVALID_URL, finalMethod: 'GET', bodyPreview: '',
    bodyBytes: 0, totalBodyBytes: 0, truncated: false, survivingSideEffects: [],
    socketAttempted: false,
    denial: { code, reason: publicReason(code) },
  };
}

function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER.test(name) || SENSITIVE_HEADER_PART.test(name);
}

function hasPotentiallyCredentialedHeaders(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((name) => !SAFE_HEADER_NAMES.has(name.toLowerCase()));
}

function headerEntries(headers: Readonly<Record<string, string>>): [string, string][] {
  return Object.entries(headers);
}

function withoutCookie(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(headerEntries(headers).filter(([name]) => name.toLowerCase() !== 'cookie'));
}

function wireByteCount(url: string, method: HttpMethod, headers: Readonly<Record<string, string>>, body: string | undefined): number {
  let count = Buffer.byteLength(`${method} ${url} HTTP/1.1\r\n`, 'utf8');
  for (const [name, value] of headerEntries(headers)) {
    count += Buffer.byteLength(`${name}: ${value}\r\n`, 'utf8');
  }
  count += Buffer.byteLength('\r\n', 'utf8');
  return count + (body === undefined ? 0 : Buffer.byteLength(body, 'utf8'));
}

function legacyResponseWireEstimate(response: Response): number {
  // Used only by the explicit non-hardened legacy compatibility option. This is
  // an estimate, not a conservative lower bound or a socket measurement.
  let count = Buffer.byteLength(`HTTP/1.1 ${response.status} ${response.statusText}\r\n`, 'utf8') + 1024;
  response.headers.forEach((value, name) => {
    count += Buffer.byteLength(`${name}: ${value}\r\n`, 'utf8');
  });
  return count + Buffer.byteLength('\r\n', 'utf8');
}

function validTransportByteCount(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

/** Bound every recorder wait; an ignored/legacy/broken recorder becomes explicit unknown. */
async function finalizeTransportTelemetry(recorder: TransportTelemetryRecorder): Promise<TransportTelemetryResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = (reason: string): TransportTelemetryResult => {
    const result = unknownTransportTelemetry(reason);
    try { recorder.callback(result); } catch { /* observational telemetry cannot change fetch behavior */ }
    return result;
  };
  const timeout = new Promise<TransportTelemetryResult>((resolve) => {
    timer = setTimeout(() => resolve(fallback(`transport telemetry did not settle within ${TRANSPORT_TELEMETRY_TIMEOUT_MS}ms`)), TRANSPORT_TELEMETRY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      recorder.done.catch(() => fallback('transport telemetry recorder failed')),
      timeout,
    ]);
  } catch {
    return fallback('transport telemetry recorder failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function transportByteAccounting(
  telemetry: TransportTelemetryResult,
  fallback: { requestBytes: number; responseBytes: number },
  bodyFinalized: boolean,
): { bytes: number; byteConfidence: 'known' | 'unknown' } {
  const exactRequest = validTransportByteCount(telemetry.requestBytes);
  const exactResponse = validTransportByteCount(telemetry.responseBytes);
  const exact = bodyFinalized && telemetry.complete === true &&
    telemetry.confidence === 'http1-socket-exact' && exactRequest && exactResponse;
  // A socket counter is authoritative for its direction. Only when attribution is
  // null do we use a conservative application-byte fallback; never add both and
  // never promote request-line/header estimates to observed wire bytes.
  const requestBytes = validTransportByteCount(telemetry.requestBytes) ? telemetry.requestBytes : fallback.requestBytes;
  const responseBytes = validTransportByteCount(telemetry.responseBytes) ? telemetry.responseBytes : fallback.responseBytes;
  const total = requestBytes + responseBytes;
  const bytes = Number.isSafeInteger(total) && total >= 0 ? total : Number.MAX_SAFE_INTEGER;
  return { bytes, byteConfidence: exact && Number.isSafeInteger(total) ? 'known' : 'unknown' };
}

function validUsage(value: unknown): value is ResourceUsage {
  if (typeof value !== 'object' || value === null) return false;
  const usage = value as Record<string, unknown>;
  return Number.isSafeInteger(usage.requests) && (usage.requests as number) >= 0
    && Number.isSafeInteger(usage.bytes) && (usage.bytes as number) >= 0;
}

function decoded(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** Per-call host-only secret material. Nothing in this class is projected directly. */
class SecretBag {
  readonly values = new Set<string>();
  suppressPreview = false;

  add(value: string | Buffer | undefined): void {
    if (value === undefined) return;
    const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
    if (!text) return;
    this.values.add(text);
    const unescaped = decoded(text);
    if (unescaped) this.values.add(unescaped);
    if (text.length < 4 || unescaped.length < 4) this.suppressPreview = true;
  }

  suppress(): void { this.suppressPreview = true; }

  redact(text: string): string {
    if (!text) return '';
    if (this.suppressPreview) return '';
    let result = text;
    const values = [...this.values].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
    for (const value of values) result = result.split(value).join('[REDACTED]');
    return result.replace(SENSITIVE_TEXT, '$1$2$3[REDACTED]');
  }

  safeUrl(input: string): string {
    try {
      const url = new URL(canonicalizeUrl(input));
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      // Credentialed requests retain only their origin in plaintext evidence.
      if (this.suppressPreview) return `${url.origin}/`;
      const path = this.redact(url.pathname);
      url.pathname = path;
      return url.href.length <= 4096 ? url.href : `${url.origin}/`;
    } catch {
      return INVALID_URL;
    }
  }
}

function collectUrlSecrets(url: string | undefined, bag: SecretBag): void {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      bag.suppress();
      bag.add(parsed.username);
      bag.add(parsed.password);
    }
    if (parsed.search) {
      bag.suppress();
      bag.add(parsed.search);
      for (const [key, value] of parsed.searchParams) {
        bag.add(key);
        bag.add(value);
      }
    }
  } catch { /* Policy validation reports the invalid URL with a fixed reason. */ }
}

function collectHeaderSecrets(headers: Readonly<Record<string, string>> | undefined, bag: SecretBag): void {
  for (const [name, value] of headerEntries(headers ?? {})) {
    if (!SAFE_HEADER_NAMES.has(name.toLowerCase())) {
      bag.suppress();
      bag.add(value);
    }
  }
}

function collectBodySecrets(body: string | undefined, bag: SecretBag): void {
  if (!body) return;
  bag.suppress();
  bag.add(body);
  try {
    const parsed = JSON.parse(body) as unknown;
    const visit = (value: unknown): void => {
      if (typeof value === 'string') bag.add(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (typeof value === 'object' && value !== null) Object.values(value).forEach(visit);
    };
    visit(parsed);
  } catch {
    try { for (const [key, value] of new URLSearchParams(body)) { bag.add(key); bag.add(value); } } catch { /* opaque body */ }
  }
}

function collectCookieSecrets(cookie: string, bag: SecretBag): void {
  if (!cookie) return;
  bag.suppress();
  bag.add(cookie);
  for (const part of cookie.split(';')) {
    const equals = part.indexOf('=');
    if (equals > 0) bag.add(part.slice(equals + 1).trim());
  }
}

function setCookieValues(response: Response): string[] {
  const getter = (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (getter) return getter.call(response.headers);
  const value = response.headers.get('set-cookie');
  return value ? [value] : [];
}

function sanitizedResponseHeaders(response: Response, bag: SecretBag): Record<string, string> {
  const result: Record<string, string> = {};
  let count = 0;
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!RESPONSE_HEADER_ALLOWLIST.has(lower)) {
      // Only sensitive or unrecognized application headers suppress the whole
      // preview. Benign transport metadata is still collected so an echoed
      // value is replaced exactly rather than trusted as safe text.
      if (isSensitiveHeader(lower) || (!SAFE_HEADER_NAMES.has(lower) && !BENIGN_TRANSPORT_HEADERS.has(lower))) {
        bag.suppress();
      }
      bag.add(value);
      return;
    }
    if (count >= MAX_RESPONSE_HEADERS) return;
    // Only content metadata is projected. Its value is also collected so an
    // echoed header cannot reappear unredacted in a body preview.
    bag.add(value);
    const redacted = bag.redact(value) || '[REDACTED]';
    result[lower] = redacted.slice(0, MAX_RESPONSE_HEADER_CHARS);
    count++;
  });
  return result;
}

interface LimitedBody {
  buffer: Buffer;
  /** Complete chunks read from the transport, including discarded suffixes. */
  receivedBytes: number;
  truncated: boolean;
  failed: boolean;
  /** True only after the application stream reached its terminal done state. */
  finalized: boolean;
}

async function fetchWithAbort(fetching: Promise<Response>, signal: AbortSignal): Promise<Response> {
  // A transport that ignores abort must not prevent settlement. If it eventually
  // returns a late response, cancel its unconsumed body rather than leaking it.
  void fetching.then((response) => {
    if (signal.aborted) void response.body?.cancel().catch(() => undefined);
  }).catch(() => undefined);
  if (signal.aborted) throw new Error('blackbox transport aborted');
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('blackbox transport aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([fetching, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function readLimitedBody(response: Response, cap: number, signal: AbortSignal): Promise<LimitedBody> {
  if (!response.body) return { buffer: Buffer.alloc(0), receivedBytes: 0, truncated: false, failed: false, finalized: true };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  let receivedBytes = 0;
  let truncated = false;
  let failed = false;
  let finalized = false;
  // Cancellation is deliberately not awaited: a malicious/stalled body source
  // must not hold settlement hostage. Incomplete bodies can never be exact.
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  for (;;) {
    if (signal.aborted) { truncated = true; cancel(); break; }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    let item: Awaited<ReturnType<typeof reader.read>> | null;
    try { item = await Promise.race([reader.read(), aborted]); }
    catch { failed = true; truncated = true; cancel(); break; }
    finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
    if (item === null) { truncated = true; cancel(); break; }
    if (item.done) { finalized = true; break; }
    const value = item.value;
    if (!value || value.byteLength === 0) continue;
    // Count the whole chunk before retaining only its approved prefix. The
    // transport has already consumed these bytes even when projection caps them.
    receivedBytes += value.byteLength;
    if (length + value.byteLength > cap) {
      const keep = Math.max(0, cap - length);
      if (keep > 0) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, keep));
        length += keep;
      }
      truncated = true;
      cancel();
      break;
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    length += value.byteLength;
    if (signal.aborted) {
      truncated = true;
      cancel();
      break;
    }
  }
  return { buffer: Buffer.concat(chunks, length), receivedBytes, truncated, failed, finalized };
}

function denialReceipt(input: {
  evidence: BlackboxEvidenceStore;
  identityHandle: string;
  templateId: string;
  method: HttpMethod;
  url: string;
  code: string;
  requestedAt: number;
  completedAt?: number;
  parentReceiptIds?: string[];
  bag: SecretBag;
}): EvidenceReceipt {
  const body = '';
  return input.evidence.appendObservation({
    kind: 'denial', identityHandle: input.identityHandle, templateId: input.templateId,
    method: input.method, url: input.bag.safeUrl(input.url), status: 0, headers: {},
    bodySha256: sha256(body), bodyBytes: 0, truncated: false, elapsedMs: 0,
    parentReceiptIds: input.parentReceiptIds ?? [], denialCode: input.code,
    requestedAt: input.requestedAt, completedAt: input.completedAt ?? input.requestedAt,
  });
}

function compactEnvelope(cap: number): string {
  const compact = '[UNTRUSTED CONTENT — tool: blackbox_http]\n<<<UNTRUSTED_CONTENT_BEGIN>>>\n[result omitted: budget]\n<<<UNTRUSTED_CONTENT_END>>>';
  if (compact.length <= cap) return compact;
  // Never return a severed/open envelope when the caller's budget is tiny.
  return '';
}

function modelProjection(result: BrokerRequestResult, cap: number): string {
  const projected = {
    finalStatus: result.finalStatus,
    finalUrl: result.finalUrl,
    finalMethod: result.finalMethod,
    bodyBytes: result.bodyBytes,
    totalBodyBytes: result.totalBodyBytes,
    truncated: result.truncated,
    survivingSideEffects: result.survivingSideEffects,
    denial: result.denial,
    receiptIds: result.receipts.map((receipt) => receipt.receiptId),
    bodyPreview: result.bodyPreview,
  };
  const content = JSON.stringify(projected);
  const safeCap = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
  const fitted = fitPayload(content, safeCap);
  const enveloped = envelopUntrusted({ tool: 'blackbox_http', source: result.finalUrl, content: fitted });
  return enveloped.length <= safeCap ? enveloped : compactEnvelope(safeCap);
}

/** Sole black-box target egress path, with host-only identity and evidence custody. */
export class BlackboxHttpBroker {
  private readonly fetchImpl: NonNullable<BrokerDependencies['fetch']>;
  private readonly now: () => number;
  private readonly maxBodyPreview: number;
  private readonly localUsage = { requests: 0, bytes: 0 };
  private resourceFault = false;

  constructor(private readonly deps: BrokerDependencies) {
    this.fetchImpl = deps.fetch ?? ((url, init, signal, recorder = createTransportTelemetryRecorder()) => shadowFetch(url, { ...init, signal }, {
      purpose: 'http-probe', origin: 'model', ssrf: 'netguard', transportTelemetry: recorder,
    }));
    this.now = deps.now ?? Date.now;
    this.maxBodyPreview = deps.maxBodyPreview ?? 4000;
    if (!Number.isSafeInteger(this.maxBodyPreview) || this.maxBodyPreview < 0 || this.maxBodyPreview > 32_000) {
      throw new Error('maxBodyPreview must be an integer between 0 and 32000');
    }
    if (deps.resources && (typeof deps.resources.reserve !== 'function' || typeof deps.resources.settle !== 'function' || typeof deps.resources.usage !== 'function')) {
      throw new Error('incomplete black-box resource adapter');
    }
    const point = this.cancellationPoint;
    if (point !== undefined && (!Number.isFinite(point) || point < 0)) throw new Error('invalid cancellation linearization point');
  }

  private get cancellationPoint(): number | undefined {
    return this.deps.cancellationLinearizationPoint ?? this.deps.resources?.cancellationLinearizationPoint;
  }

  async request(rawInput: unknown, ctx: ToolContext): Promise<{ result: ToolResult<BrokerRequestResult>; data: BrokerRequestResult }> {
    const started = this.now();
    let input: BlackboxHttpInput;
    try { input = blackboxHttpInputSchema.parse(rawInput); }
    catch { return this.finish(emptyResult('invalid_input'), ctx, started); }

    let spec: EngagementSpec;
    try { spec = this.deps.policyStore.authorize(input.capability, this.now()); }
    catch { return this.finish(emptyResult('capability_denied'), ctx, started); }
    if (!this.evidenceBound(input.capability, spec)) {
      return this.finish(emptyResult('evidence_binding_denied'), ctx, started);
    }
    try {
      const data = await this.performAuthorized(input, spec, ctx, started);
      return this.finish(data, ctx, started);
    } catch {
      return this.finish(emptyResult('internal_error'), ctx, started);
    }
  }

  private evidenceBound(capability: RunCapability, spec: EngagementSpec): boolean {
    const evidence = this.deps.evidence;
    return evidence.runId === capability.runId && evidence.engagementId === spec.engagementId
      && evidence.policyGeneration === spec.policyGeneration && evidence.policyDigest === spec.policyDigest;
  }

  /**
   * Fail closed before every socket, including redirect hops. A valid capability
   * is not enough if the evidence ledger is uninitialized, tampered, or attached
   * to a different operator root/trusted head than the authenticated policy.
   */
  private evidenceReady(capability: RunCapability, spec: EngagementSpec): boolean {
    if (!this.evidenceBound(capability, spec)) return false;
    const evidence = this.deps.evidence;
    try {
      if (resolvePath(evidence.operatorRoot) !== resolvePath(spec.operatorRoot)) return false;
      if (resolvePath(evidence.headPath) !== resolvePath(resolveBlackboxEvidenceHeadPath(spec, capability.runId))) return false;
      return evidence.verify(this.now()).valid;
    } catch {
      return false;
    }
  }

  private cancelled(ctx: ToolContext, controller: AbortController): boolean {
    const point = this.cancellationPoint;
    return ctx.signal.aborted || controller.signal.aborted || (point !== undefined && this.now() >= point);
  }

  private cancellationDenial(socketAttempted: boolean): { code: string; reason: string } {
    return { code: 'cancelled', reason: socketAttempted ? UNKNOWN_EFFECTS : publicReason('cancelled') };
  }

  private usage(): ResourceUsage {
    if (this.deps.resources) {
      const usage = this.deps.resources.usage();
      if (!validUsage(usage)) throw new Error('invalid resource usage');
      return { requests: usage.requests, bytes: usage.bytes };
    }
    return { ...this.localUsage };
  }

  private binding(input: BlackboxHttpInput, spec: EngagementSpec, url: string): {
    ok: true; template: EngagementSpec['requestTemplates'][number]; session: IdentitySession;
  } | { ok: false; code: string } {
    const roleGate = authorizeBlackboxToolCall(input.role, 'blackbox_http');
    if (!roleGate.allowed) return { ok: false, code: roleGate.code };
    if (this.deps.hostBinding.runId !== input.capability.runId || this.deps.hostBinding.role !== input.role) {
      return { ok: false, code: 'role_binding_denied' };
    }
    if (!this.evidenceBound(input.capability, spec)) return { ok: false, code: 'evidence_binding_denied' };
    const template = spec.requestTemplates.find((item) => item.id === input.templateId);
    if (!template) return { ok: false, code: 'template_denied' };
    const identity = spec.identities.find((item) => item.handle === input.identityHandle);
    if (!identity || !identity.requestTemplateIds.includes(template.id)) return { ok: false, code: 'identity_template_denied' };
    let origin: string;
    try { origin = new URL(canonicalizeUrl(url)).origin; }
    catch { return { ok: false, code: 'invalid_input' }; }
    let identityOrigins: string[];
    try { identityOrigins = identity.origins.map((item) => new URL(canonicalizeUrl(item)).origin); }
    catch { return { ok: false, code: 'identity_origin_denied' }; }
    if (!identityOrigins.includes(origin)) return { ok: false, code: 'identity_origin_denied' };
    try {
      this.deps.sessions.assertCapability(input.capability);
      this.deps.hostBinding.assertSessionsBound(input.capability);
      const session = this.deps.sessions.get(input.identityHandle);
      const sessionOrigins = session.origins.map((item) => new URL(canonicalizeUrl(item)).origin).sort();
      const expectedOrigins = [...identityOrigins].sort();
      const sessionTemplates = [...session.requestTemplateIds].sort();
      const expectedTemplates = [...identity.requestTemplateIds].sort();
      if (session.handle !== identity.handle || session.label !== identity.label
        || JSON.stringify(sessionOrigins) !== JSON.stringify(expectedOrigins)
        || JSON.stringify(sessionTemplates) !== JSON.stringify(expectedTemplates)) {
        return { ok: false, code: 'identity_session_denied' };
      }
      return { ok: true, template, session };
    } catch {
      return { ok: false, code: 'identity_session_denied' };
    }
  }

  private async performAuthorized(input: BlackboxHttpInput, spec: EngagementSpec, ctx: ToolContext, started: number): Promise<BrokerRequestResult> {
    void started;
    const bag = new SecretBag();
    const declaredTemplate = spec.requestTemplates.find((item) => item.id === input.templateId);
    collectUrlSecrets(declaredTemplate?.url, bag);
    collectUrlSecrets(input.url, bag);
    collectHeaderSecrets(declaredTemplate?.headers, bag);
    collectHeaderSecrets(input.headers, bag);
    collectBodySecrets(declaredTemplate?.body, bag);
    collectBodySecrets(input.body, bag);

    const earlyBinding = this.binding(input, spec, input.url ?? declaredTemplate?.url ?? INVALID_URL);
    if (!earlyBinding.ok) return this.deny(input, spec, earlyBinding.code, bag, declaredTemplate?.method, input.url ?? declaredTemplate?.url);
    const template = earlyBinding.template;
    const hasOverrides = input.url !== undefined || input.method !== undefined || input.headers !== undefined
      || input.body !== undefined || input.followRedirects !== undefined;
    if (hasOverrides && !spec.allowRequestOverrides) {
      return this.deny(input, spec, 'request_override_denied', bag, template.method, template.url);
    }
    if (input.headers && Object.keys(input.headers).some((name) => isSensitiveHeader(name) || name.toLowerCase() === 'cookie')) {
      return this.deny(input, spec, 'credential_override_denied', bag, template.method, template.url);
    }

    const method = input.method ?? template.method;
    const url = input.url ?? template.url;
    const headers = { ...(input.headers ?? template.headers) };
    const body = input.body !== undefined ? input.body : template.body;
    // A model may narrow, never widen, the operator's redirect choice.
    const followRedirects = spec.followRedirects && input.followRedirects !== false;
    const policySpec = { ...spec, followRedirects };
    const binding = this.binding(input, spec, url);
    if (!binding.ok) return this.deny(input, spec, binding.code, bag, method, url);
    if (binding.session.credentials.size > 0) bag.suppress();

    if (this.resourceFault) return this.deny(input, spec, 'resource_fault', bag, method, url);
    let initialUsage: ResourceUsage;
    try { initialUsage = this.usage(); }
    catch { this.resourceFault = true; return this.deny(input, spec, 'resource_usage_failed', bag, method, url); }
    const initialDecision = evaluateRequestPolicy(policySpec, {
      url, method, headers, body, replayable: template.replayable,
      identityHandle: input.identityHandle,
      credentialed: binding.session.credentials.size > 0 || hasPotentiallyCredentialedHeaders(headers),
      credentials: { headers: hasPotentiallyCredentialedHeaders(headers) },
      usage: initialUsage, byteCount: wireByteCount(url, method, headers, body),
    });
    if (!initialDecision.allowed) return this.deny(input, spec, initialDecision.code, bag, method, url);

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener('abort', abort, { once: true });
    const point = this.cancellationPoint;
    const timer = point === undefined ? undefined : setTimeout(abort, Math.max(0, point - this.now()));
    timer?.unref();

    const receipts: EvidenceReceipt[] = [];
    const data: BrokerRequestResult = {
      receipts, finalStatus: 0, finalUrl: bag.safeUrl(initialDecision.request.url),
      finalMethod: initialDecision.request.method, bodyPreview: '', bodyBytes: 0,
      totalBodyBytes: 0, truncated: false, survivingSideEffects: [], socketAttempted: false,
    };
    let effective = initialDecision.request;
    let redirectCount = 0;
    try {
      for (;;) {
        const outcome = await this.executeHop({
          input, spec, policySpec, effective, followRedirects, redirectCount,
          receipts, ctx, controller, bag, templateId: template.id,
        });
        data.socketAttempted ||= outcome.socketAttempted;
        if (outcome.observation) {
          data.finalStatus = outcome.observation.status;
          data.finalUrl = outcome.observation.url;
          data.finalMethod = outcome.observation.method;
          data.bodyPreview = outcome.observation.bodyPreview;
          data.bodyBytes = outcome.observation.bodyBytes;
          data.totalBodyBytes += outcome.observation.bodyBytes;
          data.truncated = outcome.observation.truncated;
        }
        if (outcome.denial?.code === 'cancelled' && outcome.socketAttempted) data.survivingSideEffects.push(UNKNOWN_EFFECTS);
        else if (outcome.socketAttempted && outcome.denial) data.survivingSideEffects.push(RESPONSE_EFFECTS);
        if (outcome.denial) { data.denial = outcome.denial; break; }
        if (!outcome.next) break;
        effective = outcome.next;
        redirectCount++;
        data.finalUrl = bag.safeUrl(effective.url);
        data.finalMethod = effective.method;
      }
    } finally {
      if (timer) clearTimeout(timer);
      ctx.signal.removeEventListener('abort', abort);
    }
    return data;
  }

  private async executeHop(options: {
    input: BlackboxHttpInput;
    spec: EngagementSpec;
    policySpec: EngagementSpec;
    effective: EffectiveRequest;
    followRedirects: boolean;
    redirectCount: number;
    receipts: EvidenceReceipt[];
    ctx: ToolContext;
    controller: AbortController;
    bag: SecretBag;
    templateId: string;
  }): Promise<HopOutcome> {
    const { input, spec: _spec, policySpec: _policySpec, effective, receipts, ctx, controller, bag } = options;
    const outcome: HopOutcome = { socketAttempted: false, transportFailed: false };
    const requestedAt = this.now();
    let operationId: string | undefined;
    let settleNeeded = false;
    let denialRecorded = false;
    let responseReceived = false;
    let response: Response | undefined;
    let limited: LimitedBody | undefined;
    let recorder: TransportTelemetryRecorder | undefined;
    let estimatedRequestBytes = 0;
    let observedBytes = 0;
    let byteConfidence: 'known' | 'unknown' = 'known';
    let phase = 'authorize';

    const recordDenial = (code: string, method: HttpMethod = effective.method, url: string = effective.url): void => {
      if (denialRecorded) { outcome.denial = { code, reason: publicReason(code) }; return; }
      const receipt = denialReceipt({
        evidence: this.deps.evidence, identityHandle: input.identityHandle, templateId: options.templateId,
        method, url, code, requestedAt, completedAt: this.now(),
        parentReceiptIds: receipts.map((receipt) => receipt.receiptId).slice(-20), bag,
      });
      receipts.push(receipt);
      denialRecorded = true;
      outcome.denial = { code, reason: code === 'cancelled' && outcome.socketAttempted ? UNKNOWN_EFFECTS : publicReason(code) };
      outcome.next = undefined;
    };

    try {
      if (this.resourceFault) { recordDenial('resource_fault'); return outcome; }
      if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }
      let currentSpec: EngagementSpec;
      try { currentSpec = this.deps.policyStore.authorize(input.capability, this.now()); }
      catch { recordDenial('capability_denied'); return outcome; }
      if (!this.evidenceBound(input.capability, currentSpec)) { recordDenial('evidence_binding_denied'); return outcome; }
      let bound = this.binding(input, currentSpec, effective.url);
      if (!bound.ok) { recordDenial(bound.code); return outcome; }
      if (bound.session.credentials.size > 0) bag.suppress();
      phase = 'policy';
      let usageBefore: ResourceUsage;
      try { usageBefore = this.usage(); }
      catch { this.resourceFault = true; recordDenial('resource_usage_failed'); return outcome; }
      let decision = evaluateRequestPolicy({ ...currentSpec, followRedirects: options.followRedirects }, {
        url: effective.url, method: effective.method, headers: effective.headers, body: effective.body,
        replayable: effective.replayable, identityHandle: input.identityHandle,
        credentialed: bound.session.credentials.size > 0 || hasPotentiallyCredentialedHeaders(effective.headers),
        credentials: { headers: hasPotentiallyCredentialedHeaders(effective.headers) },
        usage: usageBefore, byteCount: wireByteCount(effective.url, effective.method, effective.headers, effective.body),
      });
      if (!decision.allowed) { recordDenial(decision.code); return outcome; }

      phase = 'identity';
      let materialized: MaterializedRequest;
      try { materialized = await this.materializeHeaders(input, currentSpec, effective, bound.session, bag); }
      catch { recordDenial('identity_session_denied'); return outcome; }
      if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }

      // Reauthorize after credential/cookie awaits and before accounting or transport.
      phase = 'authorize';
      try { currentSpec = this.deps.policyStore.authorize(input.capability, this.now()); }
      catch { recordDenial('capability_denied'); return outcome; }
      bound = this.binding(input, currentSpec, effective.url);
      if (!bound.ok) { recordDenial(bound.code); return outcome; }
      phase = 'policy';
      const byteCount = wireByteCount(effective.url, effective.method, materialized.headers, effective.body);
      estimatedRequestBytes = byteCount;
      try { usageBefore = this.usage(); }
      catch { this.resourceFault = true; recordDenial('resource_usage_failed'); return outcome; }
      decision = evaluateRequestPolicy({ ...currentSpec, followRedirects: options.followRedirects }, {
        url: effective.url, method: effective.method, headers: materialized.headers, body: effective.body,
        replayable: effective.replayable, identityHandle: input.identityHandle,
        credentialed: materialized.credentialed, credentials: {
          headers: hasPotentiallyCredentialedHeaders(materialized.headers), cookies: materialized.credentialed,
        }, usage: usageBefore, byteCount,
      });
      // Only the decision is used here. Raw wire headers never become redirect state.
      if (!decision.allowed) { recordDenial(decision.code); return outcome; }

      phase = 'reserve';
      let reservedUsage: ResourceUsage | undefined;
      if (this.deps.resources) {
        let reservation: { operationId: string; usage: ResourceUsage };
        try {
          reservation = await this.deps.resources.reserve(ctx, {
            kind: 'http-request', bytes: byteCount, templateId: options.templateId, identityHandle: input.identityHandle,
          });
        } catch {
          this.resourceFault = true;
          recordDenial('resource_reserve_failed');
          return outcome;
        }
        if (typeof reservation?.operationId === 'string' && reservation.operationId.length > 0 && reservation.operationId.length <= 200) {
          operationId = reservation.operationId;
          settleNeeded = true;
        } else {
          this.resourceFault = true;
          recordDenial('resource_protocol_failed');
          return outcome;
        }
        if (!validUsage(reservation.usage)) {
          this.resourceFault = true;
          recordDenial('resource_protocol_failed');
          return outcome;
        }
        reservedUsage = { requests: reservation.usage.requests, bytes: reservation.usage.bytes };
        if (reservedUsage.requests > currentSpec.maxRequests || reservedUsage.bytes > currentSpec.maxBytes) {
          recordDenial(reservedUsage.requests > currentSpec.maxRequests ? 'request_limit' : 'byte_limit');
          return outcome;
        }
      }
      if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }

      // Final synchronous authorization/policy/cancellation section: no await before fetch.
      phase = 'authorize';
      try { currentSpec = this.deps.policyStore.authorize(input.capability, this.now()); }
      catch { recordDenial('capability_denied'); return outcome; }
      bound = this.binding(input, currentSpec, effective.url);
      if (!bound.ok) { recordDenial(bound.code); return outcome; }
      phase = 'policy';
      decision = evaluateRequestPolicy({ ...currentSpec, followRedirects: options.followRedirects }, {
        url: effective.url, method: effective.method, headers: materialized.headers, body: effective.body,
        replayable: effective.replayable, identityHandle: input.identityHandle,
        credentialed: materialized.credentialed, usage: usageBefore, byteCount,
      });
      if (!decision.allowed) { recordDenial(decision.code); return outcome; }
      if (reservedUsage && (reservedUsage.requests > currentSpec.maxRequests || reservedUsage.bytes > currentSpec.maxBytes)) {
        recordDenial('request_limit');
        return outcome;
      }
      if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }
      // This check is intentionally immediately before the socket attempt and
      // runs again for every redirect hop. No provider/target traffic is allowed
      // with an uninitialized, tampered, or wrongly bound evidence ledger.
      if (!this.evidenceReady(input.capability, currentSpec)) {
        recordDenial('evidence_failed');
        return outcome;
      }

      const accountedBytes = Math.max(usageBefore.bytes + byteCount, reservedUsage?.bytes ?? 0);
      const remaining = Math.max(0, currentSpec.maxBytes - accountedBytes);
      if (!this.deps.resources) this.localUsage.requests++;
      outcome.socketAttempted = true;
      // Every attempted send starts unknown. Only finalized body consumption and
      // strict per-hop socket telemetry can upgrade the final settlement below.
      byteConfidence = 'unknown';
      phase = 'fetch';
      recorder = createTransportTelemetryRecorder();
      response = await fetchWithAbort(this.fetchImpl(effective.url, {
        method: effective.method, headers: materialized.headers, body: effective.body, redirect: 'manual',
      }, controller.signal, recorder), controller.signal);
      responseReceived = true;
      phase = 'body';
      limited = await readLimitedBody(response, Math.min(MAX_RESPONSE_BYTES, remaining), controller.signal);
      if (limited.failed) outcome.transportFailed = true;

      const cookies = setCookieValues(response);
      if (cookies.length > MAX_SET_COOKIES || cookies.some((cookie) => cookie.length > MAX_SET_COOKIE_CHARS)) {
        recordDenial('response_limit');
        return outcome;
      }
      for (const cookie of cookies) collectCookieSecrets(cookie, bag);
      const responseHeaders = sanitizedResponseHeaders(response, bag);
      // Never decode/regex-scan the whole retained response just to project a
      // tiny preview. Hashing/accounting still covers the complete bounded buffer.
      const previewBytes = Math.min(limited.buffer.length, Math.max(4096, this.maxBodyPreview * 4));
      const rawPreview = limited.buffer.subarray(0, previewBytes).toString('utf8');
      const preview = Array.from(bag.redact(rawPreview)).slice(0, this.maxBodyPreview).join('');
      const truncated = limited.truncated || limited.failed || this.cancelled(ctx, controller);
      const observation: ObservationInput = {
        kind: 'observation', identityHandle: input.identityHandle, templateId: options.templateId,
        method: effective.method, url: bag.safeUrl(effective.url), status: response.status,
        headers: responseHeaders, bodySha256: sha256(limited.buffer), bodyPreview: preview || undefined,
        // Evidence bodyBytes remains the retained application-body count;
        // observedBytes is the separate conservative transport accounting value.
        bodyBytes: limited.buffer.length, truncated,
        elapsedMs: Math.max(0, this.now() - requestedAt),
        parentReceiptIds: receipts.map((receipt) => receipt.receiptId).slice(-20),
        requestedAt, completedAt: this.now(),
        denialCode: this.cancelled(ctx, controller) ? 'cancelled' : limited.failed ? 'response_read_failed'
          : truncated && limited.buffer.length >= Math.min(MAX_RESPONSE_BYTES, remaining) ? 'byte_limit' : undefined,
      };
      phase = 'evidence';
      try { receipts.push(this.deps.evidence.appendObservation(observation)); }
      catch { recordDenial('evidence_failed'); return outcome; }
      outcome.observation = {
        status: response.status, url: bag.safeUrl(effective.url), method: effective.method,
        bodyPreview: preview, bodyBytes: limited.buffer.length, truncated,
      };

      phase = 'cookie';
      for (const cookie of cookies) {
        await this.deps.sessions.setCookie(input.identityHandle, cookie, effective.url);
        if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }
      }
      if (limited.failed) { recordDenial(this.cancelled(ctx, controller) ? 'cancelled' : 'response_read_failed'); return outcome; }
      if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }
      if (limited.truncated) { recordDenial('byte_limit'); return outcome; }

      if (options.followRedirects && [301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (location) {
          phase = 'redirect';
          let sourceCookie = '';
          let destinationCookie = '';
          let destinationUrl = effective.url;
          try {
            destinationUrl = new URL(location, effective.url).href;
            sourceCookie = await this.deps.sessions.cookieHeader(input.identityHandle, effective.url);
            destinationCookie = await this.deps.sessions.cookieHeader(input.identityHandle, destinationUrl);
          } catch { recordDenial('invalid_input'); return outcome; }
          if (sourceCookie || destinationCookie) bag.suppress();
          if (this.cancelled(ctx, controller)) { recordDenial('cancelled'); return outcome; }
          try { currentSpec = this.deps.policyStore.authorize(input.capability, this.now()); }
          catch { recordDenial('capability_denied'); return outcome; }
          let redirectUsage: ResourceUsage;
          try { redirectUsage = this.usage(); }
          catch { this.resourceFault = true; recordDenial('resource_usage_failed'); return outcome; }
          const redirectDecision = evaluateRedirectPolicy({ ...currentSpec, followRedirects: options.followRedirects }, {
            url: effective.url, method: effective.method, headers: effective.headers, body: effective.body,
            replayable: effective.replayable, identityHandle: input.identityHandle,
            credentialed: bound.session.credentials.size > 0 || hasPotentiallyCredentialedHeaders(materialized.headers)
              || Boolean(sourceCookie || destinationCookie),
            credentials: {
              headers: hasPotentiallyCredentialedHeaders(materialized.headers),
              cookies: Boolean(sourceCookie || destinationCookie),
            },
            status: response.status, location, redirectCount: options.redirectCount,
            usage: redirectUsage,
          });
          if (!redirectDecision.allowed) { recordDenial(redirectDecision.code, effective.method, destinationUrl); return outcome; }
          const destinationBinding = this.binding(input, currentSpec, redirectDecision.request.url);
          if (!destinationBinding.ok) {
            recordDenial(destinationBinding.code, redirectDecision.request.method, redirectDecision.request.url);
            return outcome;
          }
          outcome.next = redirectDecision.request;
          return outcome;
        }
      }
      return outcome;
    } catch {
      const cancelled = this.cancelled(ctx, controller);
      outcome.transportFailed ||= phase === 'fetch' || phase === 'body';
      const code = cancelled ? 'cancelled'
        : phase === 'fetch' ? 'transport_failed'
          : phase === 'body' ? 'response_read_failed'
            : phase === 'cookie' || phase === 'identity' ? 'identity_session_denied'
              : phase === 'evidence' ? 'evidence_failed' : 'internal_error';
      try { recordDenial(code); }
      catch { outcome.denial = { code: 'evidence_failed', reason: publicReason('evidence_failed') }; outcome.next = undefined; }
      if (cancelled && outcome.socketAttempted) outcome.denial = { code: 'cancelled', reason: UNKNOWN_EFFECTS };
      return outcome;
    } finally {
      if (outcome.socketAttempted) {
        if (response?.body && limited?.finalized !== true) void response.body.cancel().catch(() => undefined);
        const telemetry = recorder
          ? await finalizeTransportTelemetry(recorder)
          : unknownTransportTelemetry('no transport recorder was created');
        const contentEncoding = response?.headers.get('content-encoding')?.toLowerCase();
        // Decoded application bytes are a wire lower bound only without content
        // decoding. Header/request-line estimates are not proven lower bounds.
        const responseFallback = limited && (!contentEncoding || contentEncoding === 'identity')
          ? limited.receivedBytes
          : 0;
        const bodyFinalized = limited?.finalized === true && !limited.truncated && !limited.failed && !this.cancelled(ctx, controller);
        const legacyEstimate = this.deps.allowLegacyEstimatedTransportBytes === true && this.deps.fetch !== undefined &&
          bodyFinalized && response !== undefined && telemetry.complete === false && telemetry.confidence === 'unknown' &&
          telemetry.requestBytes === null && telemetry.responseBytes === null &&
          telemetry.limitation.includes('did not settle within');
        if (legacyEstimate) {
          const total = estimatedRequestBytes + limited!.receivedBytes + legacyResponseWireEstimate(response!);
          observedBytes = Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER;
          byteConfidence = Number.isSafeInteger(total) ? 'known' : 'unknown';
        } else {
          const accounting = transportByteAccounting(telemetry, {
            // Early responses can arrive before a request body is fully sent;
            // responseReceived therefore proves no request-body lower bound.
            requestBytes: 0,
            responseBytes: responseFallback,
          }, bodyFinalized);
          observedBytes = accounting.bytes;
          byteConfidence = accounting.byteConfidence;
        }
        if (!this.deps.resources) this.localUsage.bytes += observedBytes;
      } else {
        observedBytes = 0;
        byteConfidence = 'known';
      }
      if (this.cancelled(ctx, controller) && !outcome.denial) {
        try { recordDenial('cancelled'); }
        catch { outcome.denial = { code: 'evidence_failed', reason: publicReason('evidence_failed') }; }
      }
      if (settleNeeded && operationId) {
        const status = this.cancelled(ctx, controller) ? 'cancelled'
          : outcome.transportFailed ? 'failed' : outcome.denial ? 'denied' : 'completed';
        try {
          // Exactly one settlement attempt for this host-issued operation ID.
          await this.deps.resources!.settle(operationId, {
            bytes: observedBytes, status, socketAttempted: outcome.socketAttempted, byteConfidence,
          });
        } catch {
          this.resourceFault = true;
          outcome.next = undefined;
          outcome.denial = { code: 'resource_settle_failed', reason: publicReason('resource_settle_failed') };
          try { recordDenial('resource_settle_failed'); }
          catch { outcome.denial = { code: 'evidence_failed', reason: publicReason('evidence_failed') }; }
        }
      }
      if (responseReceived && outcome.denial && !outcome.observation) outcome.transportFailed = true;
    }
  }

  private async materializeHeaders(
    input: BlackboxHttpInput,
    spec: EngagementSpec,
    request: EffectiveRequest,
    session: IdentitySession,
    bag: SecretBag,
  ): Promise<MaterializedRequest> {
    const headers = Object.fromEntries(
      headerEntries(withoutCookie(request.headers)).filter(([name]) => !HOP_BY_HOP_HEADERS.has(name.toLowerCase())),
    );
    // Operator template cookies remain in request.headers; re-add them only when
    // the isolated jar has no newer value. Resolved jar state is never retained.
    const templateCookie = headerEntries(request.headers).find(([name]) => name.toLowerCase() === 'cookie')?.[1];
    const url = new URL(request.url);
    url.username = '';
    url.password = '';
    const selectedCredentials: Array<{ name: string; headerName: string; templateQualified: boolean }> = [];
    for (const name of session.credentials.keys()) {
      if (name.startsWith('header-template:')) {
        const match = /^header-template:([^:]+):([A-Za-z0-9-]+)$/.exec(name);
        if (!match) throw new Error('malformed template credential handle');
        if (match[1] !== input.templateId) continue;
        selectedCredentials.push({ name, headerName: match[2]!, templateQualified: true });
      } else if (name.startsWith('header:')) {
        selectedCredentials.push({ name, headerName: name.slice('header:'.length), templateQualified: false });
      }
    }
    const byHeader = new Map<string, typeof selectedCredentials>();
    for (const credential of selectedCredentials) {
      const key = credential.headerName.toLowerCase();
      const existing = byHeader.get(key) ?? [];
      existing.push(credential);
      byHeader.set(key, existing);
    }
    // Validate every selected header before resolving any secret. Exact-name
    // replacement is deterministic; case variants would be combined by Fetch.
    for (const [key, credentials] of byHeader) {
      if (credentials.length > 1 || credentials.some((credential) => !credential.headerName ||
          (request.body === undefined && BODY_HEADERS.has(key)))) {
        throw new Error('ambiguous or invalid template credential header binding');
      }
      const credential = credentials[0]!;
      const caseVariantCollision = [...Object.keys(headers), 'Cookie'].find((name) =>
        name.toLowerCase() === key && name !== credential.headerName);
      if (caseVariantCollision) throw new Error('case-insensitive template/credential header collision');
    }
    const cookie = await this.deps.sessions.cookieHeader(input.identityHandle, url.toString());
    if (cookie) {
      headers.Cookie = cookie;
      collectCookieSecrets(cookie, bag);
    } else if (templateCookie) {
      headers.Cookie = templateCookie;
      collectCookieSecrets(templateCookie, bag);
    }
    for (const credentials of byHeader.values()) {
      const credential = credentials[0]!;
      const raw = await this.deps.sessions.credential(input.identityHandle, credential.name, {
        runId: input.capability.runId, policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest,
        role: input.role, origin: url.origin, method: request.method,
        bodySha256: sha256(request.body ?? ''),
        ...(credential.templateQualified ? { templateId: input.templateId } : {}),
        purpose: 'request-header',
      });
      headers[credential.headerName] = raw.toString('utf8');
      bag.suppress();
      bag.add(raw);
    }
    collectHeaderSecrets(headers, bag);
    return {
      headers,
      credentialed: session.credentials.size > 0 || Boolean(cookie || templateCookie)
        || hasPotentiallyCredentialedHeaders(headers) || Boolean(request.body) || Boolean(url.search),
    };
  }

  private deny(
    input: BlackboxHttpInput,
    spec: EngagementSpec,
    code: string,
    bag: SecretBag,
    method?: HttpMethod,
    url?: string,
  ): BrokerRequestResult {
    void spec;
    const data = emptyResult(code);
    data.finalMethod = method ?? 'GET';
    data.finalUrl = bag.safeUrl(url ?? INVALID_URL);
    try {
      const receipt = denialReceipt({
        evidence: this.deps.evidence, identityHandle: input.identityHandle, templateId: input.templateId,
        method: data.finalMethod, url: url ?? INVALID_URL, code, requestedAt: this.now(), bag,
      });
      data.receipts.push(receipt);
    } catch {
      data.receipts = [];
      data.denial = { code: 'evidence_failed', reason: publicReason('evidence_failed') };
    }
    return data;
  }

  private finish(data: BrokerRequestResult, ctx: ToolContext, started: number): { result: ToolResult<BrokerRequestResult>; data: BrokerRequestResult } {
    const durationMs = Math.max(0, this.now() - started);
    const summary = modelProjection(data, ctx.maxToolResultChars ?? DEFAULT_RESULT_CAP);
    if (data.denial) {
      const result = fail('blackbox_http', 'network', durationMs, data.denial.code, data.denial.reason, false) as ToolResult<BrokerRequestResult>;
      result.summary = summary;
      result.data = data;
      result.summaryOnly = true;
      return { result, data };
    }
    return { result: { ...ok('blackbox_http', 'network', durationMs, summary, data), summaryOnly: true }, data };
  }
}

export function makeBlackboxHttpTool(broker: BlackboxHttpBroker): Tool<BlackboxHttpInput, BrokerRequestResult> {
  return {
    name: 'blackbox_http',
    description: 'Execute an operator-approved black-box HTTP request template under a host-issued run capability. Raw identity material is resolved only by the host; responses are sanitized and enveloped as untrusted data.',
    risk: 'network', deferred: false, inputSchema: blackboxHttpInputSchema,
    run: async (input, ctx) => (await broker.request(input, ctx)).result,
  };
}

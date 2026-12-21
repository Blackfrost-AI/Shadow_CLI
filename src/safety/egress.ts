/**
 * The egress broker — Shadow's single network chokepoint (P2-01 / FABLE-04 Phase 1).
 *
 * Every outbound HTTP request Shadow makes is supposed to flow through `shadowFetch()`:
 *
 *   1. OFFLINE WALL  — in offline mode, non-local hosts are denied HERE (readable error)…
 *   2. SSRF POLICY   — model-authored URLs get the full netguard; user-configured endpoints
 *                      are only checked against cloud-metadata addresses (a local/LAN serve
 *                      is a deliberate operator choice and must stay reachable);
 *   3. DNS PIN       — the name is resolved ONCE and the socket is pinned to the validated
 *                      IP SET (not just ips[0], so provider failover across A records survives);
 *   4. QUARANTINE    — (P3-08) tool-initiated fetches are checked against the egress allowlist
 *                      (derived defaults + global-only `egress.allow`): observe flags misses,
 *                      enforce denies them;
 *   5. RECEIPT       — host + purpose + verdict are recorded to the in-memory aggregate and
 *                      appended to `~/.shadow/egress.log` (0600) — the runtime proof behind
 *                      `/connections` and `shadow egress`.
 *
 * …and the same offline wall runs AGAIN below `shadowFetch()`, per runtime: under Node an
 * `EgressAgent` is installed as the global undici dispatcher (Node's built-in fetch is undici),
 * and in the Bun-compiled release binary — whose native global fetch never consults undici's
 * dispatcher — `globalThis.fetch` itself is wrapped with the same wall. Either way a raw
 * `fetch()` that bypasses `shadowFetch()` is refused while `--offline` is active, and the
 * bypass is journaled. Scope of this backstop, stated plainly: it covers global-fetch traffic on
 * both runtimes. It does not stop a third-party lib that opens sockets by some other means
 * (node:http, Bun-native APIs) on EITHER runtime — nothing in-process can; the lint guard,
 * the host-snapshot test, and the OS sandbox (`sandboxNetwork: false`) are that layer.
 *
 * `shadowFetch()` deliberately calls the GLOBAL `fetch` binding (Node's fetch is undici under
 * the hood and honors the `dispatcher` init option) so test seams that stub `globalThis.fetch`
 * keep working unchanged, while production traffic still flows through the pinned/enforcing
 * dispatcher passed per-request.
 */
// The explicit package entry prevents Bun from substituting its built-in `undici` shim,
// whose Agent does not implement the dispatcher/pinning contract used below.
import {
  Agent,
  Dispatcher1Wrapper,
  buildConnector,
  fetch as undiciFetch,
  setGlobalDispatcher,
  type Dispatcher,
} from 'undici/index.js';
import { lookup } from 'node:dns/promises';
import { isIP, type Socket } from 'node:net';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isLocalHost, isCloudMetadataAddress } from './offline.js';
import { assertUrlAllowed } from './netguard.js';

/** Why a request is leaving the machine — shown in /connections + `shadow egress`. */
export type EgressPurpose =
  | 'provider' // model completion stream / non-stream rescue
  | 'provider-count' // anthropic count_tokens
  | 'model-list' // selected account's authenticated model catalog
  | 'mcp' // MCP Streamable-HTTP connector
  | 'oauth' // opt-in `shadow login codex`
  | 'local-probe' // gguf/mlx/vllm serve health + metadata probes (loopback/LAN)
  | 'update-check' // opt-in daily version check
  | 'update-binary' // `shadow update` binary/manifest download
  | 'web' // web_fetch tool
  | 'search' // web_search tool
  | 'image' // remote image attachment fetch
  | 'plugin-index' // user-configured plugin registry lookup (P3-07; off unless pluginIndexUrl is set)
  | 'plugin-clone' // `shadow plugin add <git-url>` — git child process (broker-bypass), journaled here
  | 'osv' // osv_query tool — package vulnerability lookup (api.osv.dev, user-initiated)
  | 'http-probe' // http_probe tool — authorized HTTP/API security probing under operator scope
  | 'ops-enrich' // ops network enricher egress (osv-lookup; operator-approved via allow-network engagement scope)
  | 'dispatch'; // caught at the dispatcher layer without a broker purpose

export type EgressVerdict = 'allowed' | 'denied';

export interface EgressHostStat {
  host: string;
  allowed: number;
  denied: number;
  lastSeen: number; // epoch ms
  purposes: Set<string>;
  /** P3-08 Phase 2: tool fetches made OUTSIDE the egress allowlist (quarantine flags). */
  flagged: number;
}

// ── In-memory aggregate + append-only log ─────────────────────────────────────

const hosts = new Map<string, EgressHostStat>();
let offlineModeOn = false;
let logPathOverride: string | null = null;

/** The persistent receipt file (0600). Tests may redirect it. */
export function egressLogPath(): string {
  return logPathOverride ?? join(homedir(), '.shadow', 'egress.log');
}
export function setEgressLogPathForTests(path: string | null): void {
  logPathOverride = path;
  bytesWritten = -1; // size cache is per-path — re-stat on the next write
}

/**
 * Test seam: resolve once every pending receipt write has hit disk. Chases the chain: if a
 * wedged filesystem forced the writer to DETACH (see appendLogLine's deadline), the flush
 * resolves with the fresh chain instead of hanging behind the wedged head forever.
 */
export async function flushEgressLogForTests(): Promise<void> {
  for (let hops = 0; hops < 8; hops++) {
    const current = writeChain;
    await Promise.race([
      current,
      new Promise<void>((r) => {
        const t = setTimeout(r, WRITE_DEADLINE_MS + 500);
        t.unref?.();
      }),
    ]).catch(() => undefined);
    if (writeChain === current) return;
  }
}

export function setOfflineMode(on: boolean): void {
  offlineModeOn = on;
}
export function isOfflineMode(): boolean {
  return offlineModeOn;
}

function hostKey(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, ''); // strip IPv6 brackets
}

/** Rotate the log once it grows past this — the receipt must not become a liability. */
const ROTATE_AT_BYTES = 256 * 1024;
let bytesWritten = -1; // unknown until first stat

/**
 * Record one egress decision. Updates the session aggregate and appends one JSON line to the
 * receipt file. BEST-EFFORT by design: a logging failure must never break the request itself.
 * `flag` (P3-08) marks a decision made OUTSIDE the egress allowlist — currently the single
 * value 'quarantine'; additive on the receipt line, so older readers ignore it.
 */
export function recordEgress(host: string, purpose: string, verdict: EgressVerdict, flag?: string): void {
  const key = hostKey(host);
  let s = hosts.get(key);
  if (!s) {
    s = { host: key, allowed: 0, denied: 0, lastSeen: 0, purposes: new Set(), flagged: 0 };
    hosts.set(key, s);
  }
  if (verdict === 'allowed') s.allowed++;
  else s.denied++;
  s.lastSeen = Date.now();
  s.purposes.add(purpose);
  if (flag) s.flagged++;
  const row: Record<string, string> = { ts: new Date().toISOString(), host: key, purpose, verdict };
  if (flag) row.flag = flag;
  void appendLogLine(JSON.stringify(row) + '\n');
}

/**
 * Serialized writer — keeps the file append-only with no interleaved lines. BOUNDED by design:
 * the receipt is observability and must never become a liability, so (1) a wedged head write is
 * detached from the chain after WRITE_DEADLINE_MS (new lines start a fresh chain instead of
 * queueing behind a stalled filesystem forever — the stall itself is unfixable from here, but
 * it must not wedge flush/exit or grow memory without bound), and (2) the pending queue is
 * capped — over the cap, lines are dropped, counted, and the request proceeds.
 */
const WRITE_DEADLINE_MS = 5_000;
const MAX_PENDING_WRITES = 256;
let pendingWrites = 0;
let droppedReceiptLines = 0;
/** Test/observability seam: how many receipt lines were dropped by a wedged writer. */
export function droppedReceiptLineCount(): number {
  return droppedReceiptLines;
}

let writeChain: Promise<void> = Promise.resolve();
function appendLogLine(line: string): Promise<void> {
  if (pendingWrites >= MAX_PENDING_WRITES) {
    droppedReceiptLines++;
    return writeChain;
  }
  pendingWrites++;
  let settled = false;
  const task = writeChain
    .then(async () => {
      try {
        const p = egressLogPath();
        if (bytesWritten < 0) bytesWritten = await stat(p).then((st) => st.size).catch(() => 0);
        if (bytesWritten > ROTATE_AT_BYTES) {
          await rename(p, p + '.1').catch(() => undefined);
          bytesWritten = 0;
        }
        await mkdir(dirname(p), { recursive: true });
        await appendFile(p, line, { mode: 0o600 });
        bytesWritten += Buffer.byteLength(line);
      } catch {
        /* the receipt is observability, never a failure path for the request */
      }
    })
    .finally(() => {
      settled = true;
      pendingWrites--;
    });
  writeChain = task.catch(() => undefined);
  const deadline = setTimeout(() => {
    // A stalled head write must not hold every later line (and every flush) hostage.
    if (!settled) writeChain = Promise.resolve();
  }, WRITE_DEADLINE_MS);
  deadline.unref?.();
  return task;
}

/** Session aggregate (what /connections shows), most-recent host first. */
export function egressSummary(): EgressHostStat[] {
  return [...hosts.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

export interface EgressLogRow {
  ts: string;
  host: string;
  purpose: string;
  verdict: EgressVerdict;
  /** P3-08: 'quarantine' when the request was outside the egress allowlist. Absent on older lines. */
  flag?: string;
}

/**
 * Read + aggregate the persistent receipt (current file + the one rotation kept). This is what
 * `shadow egress` prints — it works from a FRESH process because the log is on disk.
 */
export async function readEgressLogAggregate(): Promise<EgressHostStat[]> {
  const { readFile } = await import('node:fs/promises');
  const p = egressLogPath();
  const agg = new Map<string, EgressHostStat>();
  for (const file of [p + '.1', p]) {
    const text = await readFile(file, 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row: EgressLogRow;
      try {
        row = JSON.parse(line) as EgressLogRow;
      } catch {
        continue; // a torn line at crash time must not sink the whole report
      }
      if (!row || typeof row.host !== 'string') continue;
      let s = agg.get(row.host);
      if (!s) {
        s = { host: row.host, allowed: 0, denied: 0, lastSeen: 0, purposes: new Set(), flagged: 0 };
        agg.set(row.host, s);
      }
      if (row.verdict === 'denied') s.denied++;
      else s.allowed++;
      const t = Date.parse(row.ts);
      if (Number.isFinite(t) && t > s.lastSeen) s.lastSeen = t;
      if (row.purpose) s.purposes.add(row.purpose);
      if (row.flag) s.flagged++;
    }
  }
  return [...agg.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

/**
 * Render the receipt as a plain-text report — what `shadow egress` prints from a FRESH
 * process. Deliberately dependency-free (no chalk): this must work before any UI is up.
 */
export function formatEgressReport(rows: EgressHostStat[], logPath: string): string {
  const lines: string[] = ['shadow egress — recorded outbound connections', ''];
  if (rows.length === 0) {
    lines.push('  (nothing recorded yet — no outbound request has passed the broker)');
  } else {
    const hostW = Math.min(46, Math.max(4, ...rows.map((r) => r.host.length)));
    lines.push(
      `  ${'host'.padEnd(hostW)}  ${'allowed'.padStart(7)}  ${'denied'.padStart(6)}  purposes (last seen)`,
    );
    for (const r of rows) {
      const host = r.host.length > hostW ? r.host.slice(0, hostW - 1) + '…' : r.host.padEnd(hostW);
      const seen = r.lastSeen > 0 ? new Date(r.lastSeen).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : 'never';
      const flagNote = r.flagged > 0 ? `  ⚑ ${r.flagged} outside allowlist` : '';
      lines.push(`  ${host}  ${String(r.allowed).padStart(7)}  ${String(r.denied).padStart(6)}  ${[...r.purposes].sort().join(', ')} (${seen})${flagNote}`);
    }
  }
  lines.push('', `Receipt: ${logPath}  (append-only, 0600, rotated at 256 KiB — one rotation kept as .1)`);
  lines.push('Every outbound HTTP request Shadow makes flows through the egress broker (shadowFetch);');
  lines.push('the same wall denies ALL non-local egress while --offline is active.');
  if (rows.some((r) => r.flagged > 0)) {
    lines.push('⚑ = a tool-initiated fetch (web_fetch/web_search/remote image) OUTSIDE the egress allowlist —');
    if (egressPolicy.mode === 'enforce') {
      // Don't advise switching to the mode that's already active — in enforce these rows were DENIED.
      lines.push('    mode=enforce: these fetches were DENIED — widen "egress": {"allow": [...]} in ~/.shadow/config.json');
      lines.push('    to admit them (quarantine, P3-08).');
    } else {
      lines.push('    widen it with "egress": {"allow": [...]} in ~/.shadow/config.json, or switch egress.mode');
      lines.push('    to "enforce" to deny such fetches instead of flagging them (quarantine, P3-08).');
    }
  }
  return lines.join('\n');
}

// ── DNS resolution: budgeted, cached, mockable ────────────────────────────────

type Resolver = (host: string) => Promise<string[]>;
let resolver: Resolver = defaultResolver;
/** Test seam: inject a mock resolver (the pin/failover tests use multi-A mocks). */
export function setEgressResolverForTests(r: Resolver | null): void {
  resolver = r ?? defaultResolver;
  resolveCache.clear();
}

const RESOLVE_TTL_MS = 30_000;
// A cold resolver on a slow link is not a missing host. 1.5s was tight enough that a first-request
// lookup on a fresh Linux install (systemd-resolved cold cache, VPN, container DNS) timed out and
// was reported as "could not be resolved" — indistinguishable from NXDOMAIN, so a reachable release
// bucket looked permanently gone. Operator-overridable for genuinely slow resolvers.
// Read per call (not at import) so a test can lower it without re-importing the module.
function resolveBudgetMs(): number {
  const raw = Number(process.env.SHADOW_EGRESS_DNS_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 5_000;
}
const resolveCache = new Map<string, { ips: string[]; at: number }>();

/** Resolution gave up rather than came back empty — a different fact from "no such name". */
export class EgressDnsTimeout extends Error {
  constructor(host: string, ms: number) {
    super(`DNS lookup for ${host} exceeded ${ms}ms`);
    this.name = 'EgressDnsTimeout';
  }
}

// Test seam for the resolver itself: lets a test drive the REAL defaultResolver (budget, cache and
// swallow behaviour included) instead of injecting a pre-made answer, which would pin nothing.
type LookupFn = (host: string) => Promise<{ address: string }[]>;
const realLookup: LookupFn = (h) => lookup(h, { all: true });
let lookupFn: LookupFn = realLookup;
export function setEgressLookupForTests(fn: LookupFn | null): void {
  lookupFn = fn ?? realLookup;
  resolveCache.clear();
}

async function defaultResolver(host: string): Promise<string[]> {
  const bare = hostKey(host);
  if (isIP(bare)) return [bare]; // IP literal — pin trivially, no DNS
  // 'localhost' is resolved by the OS on purpose: pinning it to 127.0.0.1 alone made
  // ::1-only local servers (uvicorn --host localhost, ::1-first getaddrinfo) unreachable.
  const cached = resolveCache.get(bare);
  if (cached && Date.now() - cached.at < RESOLVE_TTL_MS) return cached.ips;
  try {
    const budget = resolveBudgetMs();
    const ips = await withBudget(
      lookupFn(bare).then((rs) => rs.map((r) => r.address)),
      budget,
    );
    resolveCache.set(bare, { ips, at: Date.now() });
    return ips;
  } catch (e) {
    // NO negative cache: a resolution failure must not open a 30s window in which every
    // request skips validation (the metadata tier fails closed on an empty answer).
    //
    // A budget timeout is NOT an empty answer — let it propagate so the caller can say which
    // happened. Swallowing it here made every slow lookup look like NXDOMAIN.
    if (e instanceof Error && e.message === 'dns budget exceeded') throw new EgressDnsTimeout(bare, resolveBudgetMs());
    return [];
  }
}

function withBudget<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('dns budget exceeded')), ms);
    t.unref?.(); // a DNS wait must never hold the process open
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e as Error);
      },
    );
  });
}

// ── Cloud-metadata block (the only SSRF check applied to user-configured hosts) ─

/**
 * Cloud instance-metadata addresses. A user legitimately configures loopback/LAN serves
 * (that is the whole self-hosted story), so user-origin egress does NOT get the netguard's
 * private-range block — but NO legitimate config points at the metadata service, so that one
 * is denied for every origin. (169.254.169.254 = AWS/GCP/Azure/Oracle IMDS; fd00:ec2::254 =
 * AWS IMDSv6.) Matches EVERY spelling — v4-mapped/compat/NAT64/6to4/Teredo/expanded IPv6
 * encodings included (an exact-string compare was a verified bypass).
 */
export function isCloudMetadataIp(ip: string): boolean {
  return isCloudMetadataAddress(ip);
}

// ── Pinned, enforcing agents ──────────────────────────────────────────────────

function makePinnedLookup(ips: string[], validatedHost: string): (hostname: string, options: unknown, callback: unknown) => void {
  return (hostname, options, callback): void => {
    const hn = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
    const all = Boolean(options && (options as { all?: boolean }).all);
    if (hn !== validatedHost) {
      // A CROSS-HOST redirect: the pin set was validated for the ORIGINAL host only. Resolve
      // the new host for real (pre-broker behavior) — pinning it to the original host's IPs
      // dialed the wrong server (TLS SNI/cert mismatch). Netguard-tier callers are forced to
      // redirect:'manual' below, so this path only ever runs for operator-tier traffic.
      // The metadata-tier guarantee travels WITH the pin set though: a redirect must not be
      // able to land on a cloud-metadata address the broker would have denied directly.
      lookup(hn, { all: true }).then(
        (rs) => {
          const meta = rs.find((r) => isCloudMetadataIp(r.address));
          if (meta) {
            recordEgress(hn, 'redirect', 'denied', `cloud-metadata address ${meta.address}`);
            (callback as (e: Error) => void)(
              new Error(`egress blocked: redirect to ${hn} resolves to a cloud-metadata address (${meta.address})`),
            );
            return;
          }
          if (rs.length === 0) {
            (callback as (e: Error) => void)(new Error(`getaddrinfo ENOTFOUND ${hn}`));
          } else if (all) {
            (callback as (e: null, a: { address: string; family: number }[]) => void)(
              null,
              rs.map((r) => ({ address: r.address, family: r.family })),
            );
          } else {
            (callback as (e: null, a: string, f: number) => void)(null, rs[0]!.address, rs[0]!.family);
          }
        },
        (e) => (callback as (err: Error) => void)(e as Error),
      );
      return;
    }
    // Same host: return the WHOLE validated set — pinning to ips[0] alone killed provider
    // failover across multi-A records. undici/net try the addresses in order.
    if (all) {
      (callback as (e: Error | null, a: { address: string; family: number }[]) => void)(
        null,
        ips.map((ip) => ({ address: ip, family: ip.includes(':') ? 6 : 4 })),
      );
    } else {
      const ip = ips[0]!;
      (callback as (e: Error | null, a: string, f: number) => void)(null, ip, ip.includes(':') ? 6 : 4);
    }
  };
}

export type TransportTelemetryConfidence = 'http1-socket-exact' | 'http1-socket-partial' | 'unknown';

export interface TransportTelemetryResult {
  /**
   * Exact only for complete + 'http1-socket-exact'. Partial values are dedicated-socket counter
   * deltas/lower bounds for the whole operation (and can span redirect hops), never per-message
   * estimates. Unknown/ambiguous attribution uses null.
   */
  requestBytes: number | null;
  /** Same exact/partial/unknown semantics as requestBytes, for the raw inbound HTTP byte stream. */
  responseBytes: number | null;
  complete: boolean;
  confidence: TransportTelemetryConfidence;
  /** Why the result is not exact. Empty only for a fully measured direct HTTP/1.1 exchange. */
  limitation: string;
}

/** Explicit fallback for consumers when no recorder was attached or telemetry is unavailable. */
export function unknownTransportTelemetry(reason = 'no transport telemetry was attached'): TransportTelemetryResult {
  return { requestBytes: null, responseBytes: null, complete: false, confidence: 'unknown', limitation: reason };
}

export interface TransportTelemetryRecorder {
  /** Pass as ShadowFetchOptions.transportTelemetry. Use one recorder per shadowFetch call. */
  readonly callback: (result: TransportTelemetryResult) => void;
  /** Settles at the transport terminal state, which can be after shadowFetch returns its Response. */
  readonly done: Promise<TransportTelemetryResult>;
}

/** Create an opt-in recorder. No socket, dispatcher, or diagnostics hook is installed by this call. */
export function createTransportTelemetryRecorder(): TransportTelemetryRecorder {
  let resolveDone!: (result: TransportTelemetryResult) => void;
  let settled = false;
  const done = new Promise<TransportTelemetryResult>((resolve) => {
    resolveDone = resolve;
  });
  return {
    done,
    callback: (result) => {
      if (settled) return;
      settled = true;
      resolveDone(result);
    },
  };
}

type TelemetryCallback = (result: TransportTelemetryResult) => void;
type Connector = ReturnType<typeof buildConnector>;

/**
 * Incremental HTTP/1.1 message framer. It retains headers/chunk metadata, not response bodies.
 * The parser is deliberately conservative: unsupported framing poisons exactness rather than
 * turning a Fetch header/body estimate into a wire-byte claim.
 */
class Http1MessageFramer {
  private buffer: Buffer = Buffer.alloc(0);
  private mode: 'headers' | 'content' | 'chunk-size' | 'chunk-content' | 'chunk-crlf' | 'trailers' | 'complete' | 'invalid' =
    'headers';
  private remaining = 0;
  private messageLength = 0;
  private invalidReason: string | null = null;
  totalBytes = 0;
  method: string | null = null;
  statusCode: number | null = null;

  constructor(
    private readonly response: boolean,
    private readonly requestMethod: () => string,
    private readonly onInvalid: (reason: string) => void,
  ) {}

  get complete(): boolean {
    return this.mode === 'complete';
  }

  get exactMessageBytes(): number | null {
    return this.complete && !this.invalidReason ? this.messageLength : null;
  }

  get limitation(): string | null {
    return this.invalidReason;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.mode === 'complete') {
      this.invalidate('bytes followed the framed HTTP/1.1 message');
      return;
    }
    if (this.mode === 'invalid') return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.advance();
  }

  private consume(length: number): Buffer {
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    this.messageLength += length;
    return out;
  }

  private invalidate(reason: string): void {
    if (this.invalidReason) return;
    this.invalidReason = reason;
    this.mode = 'invalid';
    this.buffer = Buffer.alloc(0);
    this.onInvalid(reason);
  }

  private advance(): void {
    while (this.mode !== 'invalid' && this.mode !== 'complete') {
      if (this.mode === 'headers') {
        const end = this.buffer.indexOf('\r\n\r\n');
        if (end < 0) {
          if (this.buffer.length > 65_536) this.invalidate('HTTP/1.1 header block exceeded the telemetry bound');
          return;
        }
        const head = this.consume(end + 4);
        if (!this.parseHead(head)) return;
        continue;
      }
      if (this.mode === 'content') {
        if (this.buffer.length === 0) return;
        const length = Math.min(this.remaining, this.buffer.length);
        this.consume(length);
        this.remaining -= length;
        if (this.remaining === 0) this.mode = 'complete';
        continue;
      }
      if (this.mode === 'chunk-size') {
        const end = this.buffer.indexOf('\r\n');
        if (end < 0) {
          if (this.buffer.length > 8192) this.invalidate('HTTP/1.1 chunk-size line exceeded the telemetry bound');
          return;
        }
        const line = this.consume(end + 2).toString('latin1', 0, end);
        const sizeText = line.split(';', 1)[0]!.trim();
        if (!/^[0-9A-Fa-f]+$/.test(sizeText)) {
          this.invalidate('invalid HTTP/1.1 chunk size');
          return;
        }
        const size = Number.parseInt(sizeText, 16);
        if (!Number.isSafeInteger(size)) {
          this.invalidate('HTTP/1.1 chunk size exceeded the safe integer range');
          return;
        }
        if (size === 0) this.mode = 'trailers';
        else {
          this.remaining = size;
          this.mode = 'chunk-content';
        }
        continue;
      }
      if (this.mode === 'chunk-content') {
        if (this.buffer.length === 0) return;
        const length = Math.min(this.remaining, this.buffer.length);
        this.consume(length);
        this.remaining -= length;
        if (this.remaining === 0) this.mode = 'chunk-crlf';
        continue;
      }
      if (this.mode === 'chunk-crlf') {
        if (this.buffer.length < 2) return;
        if (this.buffer[0] !== 13 || this.buffer[1] !== 10) {
          this.invalidate('invalid HTTP/1.1 chunk-data terminator');
          return;
        }
        this.consume(2);
        this.mode = 'chunk-size';
        continue;
      }
      if (this.mode === 'trailers') {
        if (this.buffer.length >= 2 && this.buffer[0] === 13 && this.buffer[1] === 10) {
          this.consume(2);
          this.mode = 'complete';
          continue;
        }
        const end = this.buffer.indexOf('\r\n\r\n');
        if (end < 0) {
          if (this.buffer.length > 65_536) this.invalidate('HTTP/1.1 trailers exceeded the telemetry bound');
          return;
        }
        this.consume(end + 4);
        this.mode = 'complete';
      }
    }
    if (this.mode === 'complete' && this.buffer.length > 0) {
      const extra = this.buffer.length;
      this.totalBytes += 0; // totalBytes already includes every pushed byte.
      this.buffer = Buffer.alloc(0);
      this.invalidate(`bytes followed the framed HTTP/1.1 message (${extra} buffered)`);
    }
  }

  private parseHead(head: Buffer): boolean {
    const lines = head.toString('latin1').split('\r\n');
    const first = lines.shift() ?? '';
    const headers = new Map<string, string[]>();
    for (const line of lines) {
      if (!line) continue;
      const colon = line.indexOf(':');
      if (colon <= 0) {
        this.invalidate('invalid HTTP/1.1 header line');
        return false;
      }
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      const values = headers.get(name) ?? [];
      values.push(value);
      headers.set(name, values);
    }

    let noBody = false;
    if (this.response) {
      const match = /^HTTP\/1\.1 (\d{3})(?:\s|$)/.exec(first);
      if (!match) {
        this.invalidate('response was not HTTP/1.1');
        return false;
      }
      this.statusCode = Number(match[1]);
      if (this.statusCode < 200) {
        this.invalidate('informational responses make single-message attribution ambiguous');
        return false;
      }
      noBody = this.requestMethod() === 'HEAD' || this.statusCode === 204 || this.statusCode === 304;
    } else {
      const match = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s+\S+\s+HTTP\/1\.1$/.exec(first);
      if (!match) {
        this.invalidate('request was not HTTP/1.1');
        return false;
      }
      this.method = match[1]!;
    }

    const transferValues = headers.get('transfer-encoding') ?? [];
    const lengthValues = headers.get('content-length') ?? [];
    const transferEncoding = transferValues.join(',').trim().toLowerCase();
    if (transferEncoding && transferEncoding !== 'chunked') {
      this.invalidate(`unsupported HTTP/1.1 transfer encoding: ${transferEncoding}`);
      return false;
    }
    if (transferEncoding && lengthValues.length > 0) {
      this.invalidate('HTTP/1.1 message had both transfer-encoding and content-length');
      return false;
    }
    let contentLength: number | null = null;
    if (lengthValues.length > 0) {
      const unique = [...new Set(lengthValues.flatMap((value) => value.split(',').map((v) => v.trim())))];
      if (unique.length !== 1 || !/^\d+$/.test(unique[0]!)) {
        this.invalidate('invalid or conflicting HTTP/1.1 content-length');
        return false;
      }
      contentLength = Number(unique[0]);
      if (!Number.isSafeInteger(contentLength)) {
        this.invalidate('HTTP/1.1 content-length exceeded the safe integer range');
        return false;
      }
    }

    // Requests without framing, and responses to HEAD/204/304, end at the header block.
    // A request content-length of zero is also header-only; a positive length is not.
    noBody ||= !this.response && transferEncoding === '' && (contentLength === null || contentLength === 0);
    if (noBody) {
      this.mode = 'complete';
    } else if (transferEncoding === 'chunked') {
      this.mode = 'chunk-size';
    } else if (contentLength !== null) {
      this.remaining = contentLength;
      this.mode = contentLength === 0 ? 'complete' : 'content';
    } else if (this.response) {
      this.invalidate('EOF-delimited response framing is not measured as exact');
      return false;
    } else {
      this.mode = 'complete';
    }
    return true;
  }
}

interface ObservedSocket {
  socket: Socket;
  request: Http1MessageFramer;
  response: Http1MessageFramer;
  initialRead: number;
  initialWritten: number;
}

interface DispatchObservation {
  method: string;
  requestSent: boolean;
  responseStarted: boolean;
  responseEnded: boolean;
  statusCode: number | null;
  redirectPending: boolean;
  abandoned: boolean;
}

/** Per-request state; no process-wide diagnostics subscriptions or socket prototype patches. */
class TransportTelemetrySession {
  private readonly sockets = new Set<ObservedSocket>();
  private readonly limitations = new Set<string>();
  private dispatchCount = 0;
  private currentMethod = '';
  private terminal = false;
  private finalizeScheduled = false;
  private forceFinalize = false;
  private agent: EgressAgent | null = null;
  redirectFollow = false;
  unobserved = false;
  private readonly onAbort: () => void;

  constructor(
    private readonly callback: TelemetryCallback,
    signal: AbortSignal | null | undefined,
    private aborted = false,
  ) {
    this.onAbort = () => {
      this.aborted = true;
      this.limitations.add('request or response body was aborted');
      this.scheduleFinalize(true);
    };
    if (signal?.aborted) this.aborted = true;
    else signal?.addEventListener('abort', this.onAbort, { once: true });
    this.signal = signal;
  }

  private readonly signal: AbortSignal | null | undefined;

  setAgent(agent: EgressAgent): void {
    this.agent = agent;
  }

  unsupported(reason: string): void {
    this.limitations.add(reason);
  }

  markUnobserved(reason: string): void {
    this.unobserved = true;
    this.limitations.add(reason);
  }

  connector(base: Connector): Connector {
    return (options, callback) => {
      base(options, (error, socket) => {
        if (error || !socket) {
          this.limitations.add(`socket connection failed: ${error?.message ?? 'no socket'}`);
          callback(error ?? new Error('no socket'), null);
          return;
        }
        if (options.protocol !== 'http:' || (socket as Socket & { alpnProtocol?: string }).alpnProtocol === 'h2') {
          this.limitations.add('TLS, proxy, or HTTP/2 socket bytes were not measurable as cleartext HTTP/1.1');
          callback(null, socket);
          return;
        }
        const observed: ObservedSocket = {
          socket,
          initialRead: socket.bytesRead,
          initialWritten: socket.bytesWritten,
          request: null as unknown as Http1MessageFramer,
          response: null as unknown as Http1MessageFramer,
        };
        observed.request = new Http1MessageFramer(false, () => this.currentMethod, (reason) =>
          this.limitations.add(`request framing: ${reason}`),
        );
        observed.response = new Http1MessageFramer(true, () => this.currentMethod, (reason) =>
          this.limitations.add(`response framing: ${reason}`),
        );
        this.sockets.add(observed);
        if (this.sockets.size > 1) this.limitations.add('multiple sockets make byte attribution ambiguous');

        const originalWrite = socket.write;
        socket.write = function (this: Socket, chunk: unknown, ...args: unknown[]) {
          const encoding = typeof args[0] === 'string' ? (args[0] as BufferEncoding) : undefined;
          observed.request.push(telemetryBuffer(chunk, encoding));
          return Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean;
        } as Socket['write'];
        const originalPush = socket.push;
        socket.push = ((chunk: unknown, ...args: unknown[]) => {
          if (chunk === null) {
            if (!observed.response.complete) this.limitations.add('socket EOF arrived before a complete framed response');
          } else {
            observed.response.push(telemetryBuffer(chunk, typeof args[0] === 'string' ? (args[0] as BufferEncoding) : undefined));
          }
          return Reflect.apply(originalPush, socket, [chunk, ...args]) as boolean;
        }) as Socket['push'];
        const originalUnshift = socket.unshift;
        socket.unshift = ((chunk: unknown, ...args: unknown[]) => {
          if (chunk !== null && telemetryBuffer(chunk).length > 0) {
            this.limitations.add('socket unshift/parser pause makes raw-byte attribution ambiguous');
          }
          return Reflect.apply(originalUnshift, socket, [chunk, ...args]) as void;
        }) as Socket['unshift'];
        callback(null, socket);
      });
    };
  }

  dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): Dispatcher.DispatchHandler {
    this.dispatchCount++;
    if (this.dispatchCount > 1) this.limitations.add('multiple dispatches/redirect hops make byte attribution ambiguous');
    this.currentMethod = options.method;
    if (options.method === 'CONNECT' || options.upgrade) {
      this.limitations.add('CONNECT and upgraded transports are not measured as ordinary HTTP/1.1 messages');
    }
    const observation: DispatchObservation = {
      method: options.method,
      requestSent: false,
      responseStarted: false,
      responseEnded: false,
      statusCode: null,
      redirectPending: false,
      abandoned: false,
    };
    const wrapped: Dispatcher.DispatchHandler = {
      onRequestStart: (controller, context) => {
        // Fetch body cancellation aborts its internal controller, not necessarily init.signal.
        const originalAbort = controller.abort;
        controller.abort = (reason: Error) => {
          // Fetch aborts/dumps the first body internally when following a redirect. That is
          // not caller cancellation; the next dispatch still needs this dedicated agent.
          if (!observation.redirectPending) this.onAbort();
          return originalAbort.call(controller, reason);
        };
        return handler.onRequestStart?.call(handler, controller, context);
      },
      onRequestUpgrade: (controller, statusCode, headers, socket) => {
        this.limitations.add('upgraded response framing is not measured as an ordinary HTTP/1.1 message');
        return handler.onRequestUpgrade?.call(handler, controller, statusCode, headers, socket);
      },
      onResponseStarted: () => handler.onResponseStarted?.call(handler),
      onResponseStart: (controller, statusCode, headers, statusMessage) => {
        observation.responseStarted = true;
        observation.statusCode = statusCode;
        if (statusCode < 200) this.limitations.add('informational responses are not included in exact telemetry');
        if (statusCode >= 300 && statusCode < 400) {
          this.limitations.add('redirect responses/hops are not measured as one exact exchange');
        }
        const location = Array.isArray(headers.location) ? headers.location[0] : headers.location;
        observation.redirectPending =
          this.redirectFollow &&
          [301, 302, 303, 307, 308].includes(statusCode) &&
          typeof location === 'string' &&
          location.length > 0;
        return handler.onResponseStart?.call(handler, controller, statusCode, headers, statusMessage);
      },
      onResponseData: (controller, chunk) => handler.onResponseData?.call(handler, controller, chunk),
      onResponseEnd: (controller, trailers) => {
        try {
          const result = handler.onResponseEnd?.call(handler, controller, trailers);
          observation.responseEnded = true;
          this.scheduleFinalize();
          return result;
        } catch (error) {
          this.limitations.add(`response handler failed: ${error instanceof Error ? error.message : String(error)}`);
          this.scheduleFinalize(true);
          throw error;
        }
      },
      onResponseError: (controller, error) => {
        this.limitations.add(`response ended incompletely: ${error.message}`);
        if (observation.redirectPending) {
          // Fetch tears down a superseded redirect body internally. Retire only that hop;
          // the next dispatch still needs this agent and must own finalization.
          observation.abandoned = true;
          // If hop two already ended, this retires the last pending blocker. If it is still
          // pending, normal finalization remains blocked and cannot destroy the active agent.
          this.scheduleFinalize();
        } else {
          this.scheduleFinalize(true);
        }
        return handler.onResponseError?.call(handler, controller, error);
      },
      onBodySent: (chunk) => handler.onBodySent?.call(handler, chunk),
      onRequestSent: () => {
        observation.requestSent = true;
        return handler.onRequestSent?.call(handler);
      },
    };
    // Keep the observation reachable for finalization without changing handler identity seen by fetch.
    this.observations.add(observation);
    return wrapped;
  }

  private readonly observations = new Set<DispatchObservation>();

  transportReturned(): void {
    if (this.terminal) return;
    if (this.unobserved) {
      this.finalize(true);
      return;
    }
    if (this.dispatchCount === 0 || ![...this.observations].some((o) => o.responseStarted)) {
      this.limitations.add('fetch returned without observable Undici dispatch/response events (stub or unsupported transport)');
      this.finalize(true);
      return;
    }
    const latest = [...this.observations].at(-1);
    if (latest?.redirectPending && (latest.responseEnded || latest.abandoned)) {
      this.limitations.add('redirect returned without an observable final dispatch');
      this.finalize(true);
    }
  }

  fail(error: unknown): void {
    if (this.terminal) return;
    this.limitations.add(`transport failed: ${error instanceof Error ? error.message : String(error)}`);
    this.finalize(true);
  }

  private scheduleFinalize(force = false): void {
    if (this.terminal) return;
    this.forceFinalize ||= force;
    if (this.finalizeScheduled) return;
    this.finalizeScheduled = true;
    setImmediate(() => {
      this.finalizeScheduled = false;
      this.finalize();
    });
  }

  private finalize(force = false): void {
    if (this.terminal) return;
    const observation = [...this.observations].at(-1);
    const pending = [...this.observations].some((o) => o.responseStarted && !o.responseEnded && !o.abandoned);
    // Fetch resolves at onResponseStart. Only a terminal error/abort or parser onResponseEnd
    // may settle the recorder; an earlier redirect hop must not settle a later pending hop.
    if (!force && !this.forceFinalize && (pending || !observation?.responseEnded)) return;
    if (!force && observation?.redirectPending) {
      return; // fetch will dispatch another hop; the first onResponseEnd is not terminal.
    }

    this.terminal = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    const observed = this.sockets.size === 1 ? [...this.sockets][0]! : null;
    const requestCounter = observed ? observed.socket.bytesWritten - observed.initialWritten : null;
    const responseCounter = observed ? observed.socket.bytesRead - observed.initialRead : null;
    if (observed?.request.limitation) this.limitations.add(observed.request.limitation);
    if (observed?.response.limitation) this.limitations.add(observed.response.limitation);

    const exact =
      !this.aborted &&
      !this.unobserved &&
      this.dispatchCount === 1 &&
      this.sockets.size === 1 &&
      observed !== null &&
      observation?.method === observed.request.method &&
      observation.requestSent &&
      observation.responseEnded &&
      observation.statusCode === observed.response.statusCode &&
      observed.request.exactMessageBytes !== null &&
      observed.response.exactMessageBytes !== null &&
      requestCounter === observed.request.exactMessageBytes &&
      responseCounter === observed.response.exactMessageBytes &&
      observed.request.totalBytes === observed.request.exactMessageBytes &&
      observed.response.totalBytes === observed.response.exactMessageBytes &&
      this.limitations.size === 0;

    const partial = !exact && observed !== null;
    const result: TransportTelemetryResult = {
      requestBytes: exact || partial ? requestCounter : null,
      responseBytes: exact || partial ? responseCounter : null,
      complete: exact,
      confidence: exact ? 'http1-socket-exact' : partial ? 'http1-socket-partial' : 'unknown',
      limitation: exact
        ? ''
        : [...this.limitations].join('; ') || 'transport terminal state did not prove complete HTTP/1.1 framing',
    };
    try {
      this.callback(result);
    } catch {
      // Telemetry is observational and must never change fetch behavior.
    } finally {
      const agent = this.agent;
      this.agent = null;
      if (agent) {
        telemetryAgents.delete(agent);
        if (exact) void agent.close().catch(() => agent.destroy().catch(() => undefined));
        else void agent.destroy().catch(() => undefined);
      }
    }
  }
}

function telemetryBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.alloc(0);
}

const telemetryAgents = new Set<EgressAgent>();

function createTelemetryAgent(
  session: TransportTelemetrySession,
  ips: string[],
  validatedHost: string,
  timeoutsMs?: { body: number; headers: number },
): EgressAgent {
  const base = buildConnector({
    allowH2: false,
    ...(ips.length > 0
      ? { lookup: makePinnedLookup(ips, validatedHost) as never }
      : {}),
  });
  const agent = new EgressAgent({
    connect: session.connector(base),
    allowH2: false,
    connections: 1,
    pipelining: 1,
    transportTelemetry: session,
    ...(timeoutsMs ? { timeoutsMs } : {}),
  });
  session.setAgent(agent);
  telemetryAgents.add(agent);
  return agent;
}

export interface EgressAgentOptions {
  /** Pin every connection to this validated IP set. */
  pinTo?: string[];
  /** The host the pin set was validated for — a redirect to any OTHER host falls back to real DNS. */
  validatedHost?: string;
  /** The global-dispatcher instance: records allow-verdicts for traffic that bypassed shadowFetch. */
  primary?: boolean;
  /**
   * Undici's own body/header deadline. Undici defaults BOTH to 300 000 ms, which silently caps any
   * longer budget: it fires mid-body, so it beats a watchdog configured to be more patient, and it
   * reports the opaque `terminated` instead of the actionable message that watchdog produces.
   * `streamingFetch` raises it past any budget Shadow will honour; leave unset everywhere else,
   * where undici's default IS the backstop for callers with no bound of their own.
   */
  timeoutsMs?: { body: number; headers: number };
  /** Internal opt-in telemetry transport configuration. */
  connect?: Connector;
  allowH2?: boolean;
  connections?: number;
  pipelining?: number;
  transportTelemetry?: TransportTelemetrySession;
}

/**
 * The enforcing dispatcher. At dispatch time (socket layer) it re-checks the offline wall for
 * EVERY request — including ones that never went through `shadowFetch()` — so `--offline` is a
 * hard invariant, not a per-caller convention.
 */
export class EgressAgent extends Agent {
  // Node 22's built-in fetch still supplies v1 handlers. Undici bridges its global
  // dispatcher automatically, but an explicit per-request dispatcher bypasses that
  // bridge. Use the public adapter here too, preserving pinning and the offline wall.
  private readonly legacyDispatcher = new Dispatcher1Wrapper(this);

  constructor(private readonly egressOpts: EgressAgentOptions = {}) {
    super({
      ...(egressOpts.connect
        ? { connect: egressOpts.connect }
        : egressOpts.pinTo && egressOpts.pinTo.length
          ? { connect: { lookup: makePinnedLookup(egressOpts.pinTo, egressOpts.validatedHost ?? '') as never } }
          : {}),
      ...(egressOpts.allowH2 !== undefined ? { allowH2: egressOpts.allowH2 } : {}),
      ...(egressOpts.connections !== undefined ? { connections: egressOpts.connections } : {}),
      ...(egressOpts.pipelining !== undefined ? { pipelining: egressOpts.pipelining } : {}),
      ...(egressOpts.timeoutsMs
        ? { bodyTimeout: egressOpts.timeoutsMs.body, headersTimeout: egressOpts.timeoutsMs.headers }
        : {}),
    });
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    if (typeof handler.onRequestStart !== 'function') {
      return this.legacyDispatcher.dispatch(opts, handler);
    }
    const host = hostFromOrigin(opts.origin ? String(opts.origin) : undefined);
    if (offlineModeOn && host && !isLocalHost(host)) {
      recordEgress(host, 'dispatch', 'denied');
      const err = new Error(`offline mode: egress to ${host} is blocked at the dispatcher`);
      // Fail the request through whichever handler protocol is live. The error callback's name
      // and arity differ across undici generations (core protocol: `onError(err)`; undici 8 /
      // Node's built-in fetch adapter: `onResponseError(controller, err)`), and neither is in
      // the public DispatchHandler type surface — reach for both structurally.
      const h = handler as unknown as {
        onError?: (e: Error) => void;
        onResponseError?: (controller: unknown, e: Error) => void;
      };
      queueMicrotask(() => {
        if (typeof h.onError === 'function') h.onError(err);
        else h.onResponseError?.(undefined, err);
      });
      return true;
    }
    // Only the PRIMARY (global) agent records allows here: requests routed through shadowFetch
    // travel on a pinned/non-primary agent and were already recorded with their real purpose —
    // recording again would double-count every request in /connections.
    if (this.egressOpts.primary && host) {
      recordEgress(host, 'dispatch', 'allowed');
    }
    return super.dispatch(opts, this.egressOpts.transportTelemetry?.dispatch(opts, handler) ?? handler);
  }
}

function hostFromOrigin(origin: string | undefined): string {
  if (!origin) return '';
  try {
    return new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

/**
 * Test seam: close every agent so keep-alive pools don't hold a test process open.
 * Production agents live for the lifetime of the process by design.
 */
export async function closeAgentsForTests(): Promise<void> {
  await Promise.all([...telemetryAgents].map((a) => a.destroy().catch(() => undefined)));
  telemetryAgents.clear();
  await Promise.all([...agentCache.values()].map((a) => a.close()));
  agentCache.clear();
  await Promise.all([...streamAgentCache.values()].map((a) => a.close()));
  streamAgentCache.clear();
  await unpinnedAgent.close();
  if (unpinnedStreamAgent) {
    await unpinnedStreamAgent.close();
    unpinnedStreamAgent = null;
  }
  await primaryAgent.close();
}

/**
 * Shared, cached agents per (pin-set, validated-host) — keeps keep-alive pools warm across
 * turns. LRU-capped: a long session's model-driven browsing can observe unboundedly many
 * distinct IP sets, and each cached agent retains its pool graph — so the least-recently-used
 * entry is evicted and (gracefully) closed past the cap.
 */
const AGENT_CACHE_MAX = 64;
const agentCache = new Map<string, EgressAgent>();
export function pinnedAgent(ips: string[], validatedHost: string): EgressAgent {
  const key = [...ips].sort().join(',') + '|' + validatedHost.toLowerCase();
  let agent = agentCache.get(key);
  if (agent) {
    agentCache.delete(key);
    agentCache.set(key, agent); // refresh recency
    return agent;
  }
  agent = new EgressAgent({ pinTo: ips, validatedHost });
  agentCache.set(key, agent);
  while (agentCache.size > AGENT_CACHE_MAX) {
    const oldest = agentCache.keys().next().value as string | undefined;
    if (!oldest) break;
    const evicted = agentCache.get(oldest);
    agentCache.delete(oldest);
    void evicted?.close().catch(() => undefined); // graceful: pending requests finish first
  }
  return agent;
}
/** Test seam: how many pinned agents are cached right now. */
export function pinnedAgentCacheSizeForTests(): number {
  return agentCache.size;
}

/** The global backstop: catches any fetch that bypasses shadowFetch (third-party libs, future code). */
const primaryAgent = new EgressAgent({ primary: true });
setGlobalDispatcher(primaryAgent);

/** Non-pinning enforcing agent for requests whose host could not be resolved ahead of time. */
const unpinnedAgent = new EgressAgent({});

/**
 * Ceiling for the streaming agents' undici deadlines (1 hour).
 *
 * A provider stream carries its OWN watchdog (`stream.idleTimeoutMs` / `SHADOW_IDLE_MS` /
 * `idleTimeoutMs`), which aborts with an actionable message naming the knob to raise. Undici's
 * 300 s default body deadline is a SECOND, silent deadline in the same race — so a user who raised
 * the budget to 600 s, exactly as the docs and `stream-per-config-knobs` describe, got an opaque
 * `stream_error: terminated` at 300 s instead, and the setting could never take effect. Raising the
 * net past every budget Shadow honours lets the watchdog decide; the net still exists so a stalled
 * socket cannot hang a turn forever.
 */
export const STREAM_AGENT_TIMEOUT_MS = 60 * 60 * 1000;
let unpinnedStreamAgent: EgressAgent | null = null;
const streamAgentCache = new Map<string, EgressAgent>();

/** The streaming variant of a pinned agent — same pinning, deadlines undici cannot impose early. */
function streamingAgent(ips: string[], validatedHost: string): EgressAgent {
  if (ips.length === 0) {
    unpinnedStreamAgent ??= new EgressAgent({ timeoutsMs: { body: STREAM_AGENT_TIMEOUT_MS, headers: STREAM_AGENT_TIMEOUT_MS } });
    return unpinnedStreamAgent;
  }
  const key = [...ips].sort().join(',') + '|' + validatedHost.toLowerCase();
  let agent = streamAgentCache.get(key);
  if (agent) return agent;
  agent = new EgressAgent({
    pinTo: ips,
    validatedHost,
    timeoutsMs: { body: STREAM_AGENT_TIMEOUT_MS, headers: STREAM_AGENT_TIMEOUT_MS },
  });
  // Bounded like agentCache: a session can observe many pin sets, and each retains a pool graph.
  if (streamAgentCache.size >= AGENT_CACHE_MAX) {
    const oldest = streamAgentCache.keys().next().value as string | undefined;
    if (oldest) {
      const evicted = streamAgentCache.get(oldest);
      streamAgentCache.delete(oldest);
      void evicted?.close().catch(() => undefined);
    }
  }
  streamAgentCache.set(key, agent);
  return agent;
}

/**
 * Transport selection. On Node, `globalThis.fetch` IS undici and honors the `dispatcher` init
 * option — using the global binding also keeps every test seam that stubs `globalThis.fetch`
 * working. In the Bun-compiled release binary the global fetch is Bun's own (it ignores
 * `dispatcher`), so there we use the undici package's fetch directly — pure JS, runs on Bun,
 * and honors the dispatcher (this is how web_fetch survived the binary historically).
 */
const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
const initialNodeFetch = globalThis.fetch;
const transport: (input: string, init?: RequestInit) => Promise<Response> = isBunRuntime
  ? (u, i) => undiciFetch(u, i as never) as unknown as Promise<Response>
  : (u, i) => fetch(u, i);

/**
 * The offline wall as a fetch wrapper — the Bun-binary edition of the dispatcher backstop.
 * In the compiled release binary the global fetch is Bun's own and never consults undici's
 * global dispatcher, so the wall is installed around `globalThis.fetch` itself there. Under
 * Node the dispatcher already provides this; wrapping would only interfere with test seams
 * that stub `globalThis.fetch`, so it stays Bun-only.
 */
export function offlineFetchWall<F extends (url: never, init?: never) => Promise<Response>>(origFetch: F): F {
  return ((url: unknown, init?: unknown) => {
    if (offlineModeOn) {
      // Bun's fetch accepts a Request object as well as a string — String(Request) is not a URL,
      // so the old `new URL(String(url))` always threw, left host='' and let the call through:
      // `fetch(new Request('https://…'))` sailed past offline mode. Extract .url when the input
      // is an object; anything still unparseable fails CLOSED (an unknown target is exactly what
      // a wall exists to stop — the "let the real fetch produce its own error" indulgence only
      // ever mattered for debugging malformed strings).
      const raw = typeof url === 'string' ? url : (url as { url?: unknown } | null)?.url;
      let host = '';
      try {
        host = hostKey(new URL(String(raw)).hostname);
      } catch {
        /* unparseable */
      }
      if (!host || !isLocalHost(host)) {
        recordEgress(host || '(unparseable)', 'dispatch', 'denied');
        return Promise.reject(
          new Error(`offline mode: egress to ${host || 'an unparseable target'} is blocked at the fetch wall`),
        );
      }
    }
    return origFetch(url as never, init as never);
  }) as unknown as F;
}

if (isBunRuntime) {
  globalThis.fetch = offlineFetchWall(globalThis.fetch);
}

// ── P3-08 Phase 2 · egress quarantine for tool-initiated fetches ──────────────
//
// The allowlist semantics of the filesystem jail applied to the network dimension (the
// workspaceJail × netguard composition). Tool-initiated fetches — the ones whose URL the MODEL
// authored (web_fetch, web_search, remote-image attachment fetches) — are checked against an
// effective allowlist: derived defaults plus the operator's `egress.allow` (global-only config;
// a cloned repo cannot widen its own quarantine). Everything else (provider, MCP, oauth,
// updates, local probes) is operator-chosen traffic and is NOT quarantined.
//
//   observe (default) — off-allowlist fetches proceed but are FLAGGED on the receipt;
//   enforce           — off-allowlist fetches are DENIED with a readable error.

export interface EgressPolicy {
  mode: 'observe' | 'enforce';
  allow: string[];
}

let egressPolicy: EgressPolicy = { mode: 'observe', allow: [] };

/** App wiring: install the resolved (global) egress policy once at startup. */
export function setEgressPolicy(p: EgressPolicy): void {
  egressPolicy = { mode: p.mode === 'enforce' ? 'enforce' : 'observe', allow: [...(p.allow ?? [])] };
}

/** Test seam: reset to the shipping default (observe, empty allow). */
export function resetEgressPolicyForTests(): void {
  egressPolicy = { mode: 'observe', allow: [] };
}

/**
 * Hosts the tool tier may always reach without configuration. web_search speaks to DuckDuckGo's
 * HTML endpoint; its result links bounce through duckduckgo.com/l/. (Provider hosts are NOT
 * here: provider traffic is operator-tier, never quarantined.)
 */
export const EGRESS_DERIVED_ALLOW: readonly string[] = ['duckduckgo.com', '*.duckduckgo.com'];

/**
 * The purposes whose URL was authored by the MODEL — the quarantine applies to exactly these.
 * (Provider/MCP/oauth/update/local-probe traffic is operator-chosen and stays ungated here;
 * the SSRF tiers above still apply to all of it.)
 */
// 'image' deliberately errs toward flagging: it covers BOTH markdown-image fetches from model
// output AND the operator's `/image <url>` attach flow. Over-flagging an operator-typed URL in
// enforce mode is a documented convenience trade — allowlisting it is one line.
const TOOL_PURPOSES: ReadonlySet<string> = new Set(['web', 'search', 'image', 'osv', 'http-probe', 'ops-enrich']);

/** Host-entry match: exact ("example.com") or wildcard ("*.example.com" = any subdomain, NOT the apex). */
export function hostMatchesEntry(host: string, entry: string): boolean {
  // Normalize BOTH sides. URL.hostname keeps the trailing dot of "example.com." (a legal form the
  // model can author, same apex), and entries may arrive as "host:443" (a dead shape — the receipt
  // host key is port-free). Strip both so operator intent is never silently lost to encoding noise.
  const norm = (s: string) => s.replace(/\.$/, '');
  const h = norm(hostKey(host));
  let e = entry.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const port = e.match(/^([^:]+):(\d+)$/); // [^:]+ keeps bare IPv6 ('::1') intact
  if (port) e = port[1]!;
  e = norm(e);
  if (!e) return false;
  // A bare wildcard admits NOTHING — a "*." typo must not degrade into a near-universal grant.
  if (e === '*' || e === '*.') return false;
  if (e.startsWith('*.')) return h.endsWith(e.slice(1)); // "*.x.com" matches "a.x.com" and "a.b.x.com", not "x.com"
  return h === e;
}

/**
 * The quarantine decision for one tool-initiated fetch. Pure — no I/O, so the matching rules are
 * unit-testable without sockets. 'ok' = on the effective allowlist; 'flag' = observe-mode miss
 * (proceed, marked); 'deny' = enforce-mode miss (refuse). Non-tool purposes are always 'ok'.
 */
export function quarantineVerdict(host: string, purpose: string): 'ok' | 'flag' | 'deny' {
  if (!TOOL_PURPOSES.has(purpose)) return 'ok';
  for (const entry of [...EGRESS_DERIVED_ALLOW, ...egressPolicy.allow]) {
    if (hostMatchesEntry(host, entry)) return 'ok';
  }
  return egressPolicy.mode === 'enforce' ? 'deny' : 'flag';
}

// ── The chokepoint ────────────────────────────────────────────────────────────

export interface ShadowFetchOptions {
  purpose: EgressPurpose;
  /**
   * Who decided this host. `model` = a URL the model produced (web tools) → full netguard
   * SSRF. `user` (default) = operator-configured endpoint → cloud-metadata block only.
   */
  origin?: 'user' | 'model';
  /** Override the origin-derived SSRF tier. */
  ssrf?: 'netguard' | 'metadata' | 'none';
  /** Caller already validated + resolved this URL (web tools' per-hop re-validation). */
  pinnedIps?: string[];
  /**
   * A long-lived PROVIDER STREAM. Uses an agent whose undici body/header deadlines are raised past
   * every budget Shadow honours, so the stream's own idle watchdog is the one that decides (and
   * names the knob to raise) instead of undici's fixed 300 s default firing first with `terminated`.
   */
  streaming?: boolean;
  /**
   * Opt-in host transport measurement. Await recorder.done after consuming/cancelling the body.
   * Only complete + 'http1-socket-exact' results are exact; partial counts are operation-level
   * socket lower bounds, not per-message totals. Unknown/ambiguous attribution is null.
   */
  transportTelemetry?: TransportTelemetryRecorder;
}

/**
 * The one approved way out of the machine. Drop-in for `fetch(url, init)` — returns the same
 * Response — plus offline enforcement, SSRF policy, DNS pinning, and the egress receipt.
 */
export async function shadowFetch(url: string, init?: RequestInit, opts?: ShadowFetchOptions): Promise<Response> {
  const telemetry = opts?.transportTelemetry
    ? new TransportTelemetrySession(opts.transportTelemetry.callback, init?.signal)
    : null;
  if (telemetry && !isBunRuntime && globalThis.fetch !== initialNodeFetch) {
    telemetry.markUnobserved('global fetch was replaced; stub/wrapper byte framing is not observable');
  }
  try {
    const response = await shadowFetchBroker(url, init, opts, telemetry);
    telemetry?.transportReturned();
    return response;
  } catch (error) {
    telemetry?.fail(error);
    throw error;
  }
}

async function shadowFetchBroker(
  url: string,
  init: RequestInit | undefined,
  opts: ShadowFetchOptions | undefined,
  telemetry: TransportTelemetrySession | null,
): Promise<Response> {
  const purpose: EgressPurpose = opts?.purpose ?? 'dispatch';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`egress: invalid URL: ${url}`);
  }
  const host = hostKey(parsed.hostname);
  if (telemetry && (isBunRuntime || parsed.protocol !== 'http:')) {
    telemetry.unsupported(
      isBunRuntime
        ? 'Bun telemetry is unknown; native/global fetch byte framing is not observed'
        : `${parsed.protocol} TLS/proxy wire bytes are encrypted or otherwise not observable by the cleartext HTTP/1.1 framer`,
    );
  }

  // 1. Offline wall — readable error now; the dispatcher / fetch-wall re-checks below
  //    shadowFetch for code that bypasses it.
  let offlineLocalIps: string[] | undefined;
  if (offlineModeOn) {
    // Metadata addresses are never local, in any spelling — check IP literals up front.
    if (isCloudMetadataIp(host)) {
      recordEgress(host, purpose, 'denied');
      throw new Error(`offline mode: egress to ${host} is blocked (cloud-metadata address)`);
    }
    if (!isLocalHost(host)) {
      recordEgress(host, purpose, 'denied');
      throw new Error(`offline mode: egress to ${host} is blocked`);
    }
    if (!isIP(host) && host !== 'localhost') {
      // A hostname being "local" BY NAME (*.local, mDNS) is not proof its address is local —
      // an attacker answering mDNS could otherwise carry offline traffic to a public IP.
      // Verify after resolution; fail closed. (IP literals need no resolution.)
      const resolved = await resolver(host);
      if (resolved.length === 0 || !resolved.every((ip) => isLocalHost(ip) && !isCloudMetadataIp(ip))) {
        recordEgress(host, purpose, 'denied');
        throw new Error(
          `offline mode: egress to ${host} is blocked (does not resolve to a verifiably-local address)`,
        );
      }
      offlineLocalIps = resolved;
    }
  }

  // 2+3. SSRF policy + pin set.
  let ips: string[] | undefined = opts?.pinnedIps ?? offlineLocalIps;
  let ssrf: 'netguard' | 'metadata' | 'none' | undefined;
  if (!ips) {
    ssrf = opts?.ssrf ?? (opts?.origin === 'model' ? 'netguard' : 'metadata');
    if (ssrf === 'netguard') {
      try {
        ips = (await assertUrlAllowed(url)).ips;
      } catch (e) {
        recordEgress(host, purpose, 'denied');
        throw e;
      }
    } else if (ssrf === 'metadata') {
      let resolved: string[];
      try {
        resolved = await resolver(host);
      } catch (e) {
        // Still fail closed — but say which failure this was. "Could not be resolved" on a
        // timeout sends the operator hunting for a dead host or a bad allowlist when the answer
        // is a slow resolver. Name the budget and the override.
        recordEgress(host, purpose, 'denied');
        if (e instanceof EgressDnsTimeout) {
          throw new Error(
            `egress blocked: DNS lookup for ${host} timed out after ${resolveBudgetMs()}ms ` +
              `(not a denial — the resolver did not answer in time; host is unverified so the ` +
              `check fails closed). Retry, or raise the budget with ` +
              `SHADOW_EGRESS_DNS_BUDGET_MS=<ms>.`,
          );
        }
        throw e;
      }
      if (resolved.length === 0) {
        // FAIL CLOSED (netguard parity): proceeding unpinned on an unvalidated name left the
        // socket-layer lookup — unbudgeted and unchecked — as the sole resolver, and the
        // negative cache stretched that hole to 30s.
        recordEgress(host, purpose, 'denied');
        throw new Error(
          `egress blocked: ${host} did not resolve (no A/AAAA records — the metadata check ` +
            `fails closed). Check DNS, /etc/hosts, or a proxy.`,
        );
      }
      const bad = resolved.find(isCloudMetadataIp);
      if (bad) {
        recordEgress(host, purpose, 'denied');
        throw new Error(`egress blocked: ${host} resolves to a cloud-metadata address (${bad})`);
      }
      ips = resolved;
    }
  }

  // Netguard tier: every hop must RE-ENTER the broker (per-hop re-validation + quarantine), so
  // auto-follow is forced off even when a caller asks for 'follow' — the invariant belongs to
  // the chokepoint, not to each caller's convention. (pinnedIps = the caller already validated.)
  const effectiveInit: RequestInit =
    ssrf === 'netguard' && !opts?.pinnedIps && init?.redirect !== 'manual' ? { ...init, redirect: 'manual' } : (init ?? {});

  // 4. QUARANTINE (P3-08 Phase 2) — the egress allowlist over TOOL-INITIATED fetches (the URLs
  //    the model authored), checked AFTER the SSRF tiers above. A redirect chain is covered
  //    hop-by-hop because the web tools re-enter shadowFetch per hop. observe → proceed flagged;
  //    enforce → deny with a readable error. Operator-tier purposes pass ungated.
  const q = quarantineVerdict(host, purpose);
  if (q === 'deny') {
    recordEgress(host, purpose, 'denied', 'quarantine');
    throw new Error(
      `egress quarantine: ${host} is not on the egress allowlist (egress.mode='enforce') — ` +
        `add "${host}" to "egress": {"allow": [...]} in ~/.shadow/config.json to permit it`,
    );
  }

  recordEgress(host, purpose, 'allowed', q === 'flag' ? 'quarantine' : undefined);
  if (telemetry) telemetry.redirectFollow = effectiveInit.redirect === undefined || effectiveInit.redirect === 'follow';
  const dispatcher: Agent =
    telemetry && parsed.protocol === 'http:' && !isBunRuntime && !telemetry.unobserved
      ? createTelemetryAgent(
          telemetry,
          ips ?? [],
          host,
          opts?.streaming ? { body: STREAM_AGENT_TIMEOUT_MS, headers: STREAM_AGENT_TIMEOUT_MS } : undefined,
        )
      : opts?.streaming
        ? streamingAgent(ips ?? [], host)
        : ips && ips.length > 0
          ? pinnedAgent(ips, host)
          : unpinnedAgent;
  // `dispatcher` is undici's init option; the DOM-flavored RequestInit type doesn't know it.
  return transport(url, { ...effectiveInit, dispatcher } as unknown as RequestInit);
}

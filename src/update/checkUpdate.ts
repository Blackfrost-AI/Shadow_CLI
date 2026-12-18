/**
 * OPT-IN, payload-free update discovery — the honest reconciliation of "zero telemetry" with "know
 * about updates."
 *
 * OFF by default (`updateCheck` config). When the user turns it on: at most ONCE A DAY, on launch, a
 * plain `GET` of the PUBLIC repo's version — no query params, no identifiers, no body, no cookies. If a
 * newer version exists it prints ONE line telling the user to run `shadow update`. ANY error/timeout/
 * offline is swallowed silently — a check never disrupts a session, and the network only moves because
 * the user chose to opt in.
 *
 * This request carries no analytics payload or persistent user identifier. Like any network request,
 * it exposes connection metadata (such as the source IP) to the destination, which is why it remains
 * disabled unless the user explicitly enables it.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR } from '../state/globalStore.js';
import { shadowFetch } from '../safety/egress.js';

/** The authoritative version lives in the public repo's package.json (bumped every release). Reading
 *  it needs no bespoke endpoint and is trivially auditable. */
const VERSION_URL = 'https://raw.githubusercontent.com/Blackfrost-AI/Shadow_CLI/main/package.json';
const DAY_MS = 24 * 60 * 60 * 1000;

function statePath(): string {
  return join(GLOBAL_DIR, 'update-check.json');
}

/**
 * `a` newer than `b`. SemVer precedence: dotted numeric core (2.5.10 > 2.5.9), then build metadata
 * ignored, and a pre-release suffix (`-dev.3`, `-rc.1`) sorts BEFORE the same core without one
 * (1.0.0-rc.1 < 1.0.0). Pre-release identifiers compare numerically where both are numeric, else
 * lexically. Falls back to a lexical compare for anything that is not a SemVer-ish string.
 */
export function versionGreater(a: string, b: string): boolean {
  const parse = (v: string): { core: number[]; pre: string | null } | null => {
    const m = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
    if (!m) return null;
    return { core: m[1]!.split('.').map((n) => parseInt(n, 10)), pre: m[2] ?? null };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return a > b; // odd suffix → lexical fallback
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const x = pa.core[i] ?? 0;
    const y = pb.core[i] ?? 0;
    if (x !== y) return x > y;
  }
  // Same numeric core: a release outranks any pre-release of that core.
  if (pa.pre === null && pb.pre === null) return false;
  if (pa.pre === null) return true;
  if (pb.pre === null) return false;
  const as = pa.pre.split('.');
  const bs = pb.pre.split('.');
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return false; // shorter pre-release sorts first
    if (y === undefined) return true;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d !== 0) return d > 0;
    } else if (x !== y) {
      return x > y;
    }
  }
  return false;
}

function lastCheckAt(path: string): number {
  try {
    return (JSON.parse(readFileSync(path, 'utf8')) as { at?: number }).at ?? 0;
  } catch {
    return 0;
  }
}

function recordCheckAt(path: string, at: number): void {
  try {
    mkdirSync(GLOBAL_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ at }) + '\n');
  } catch {
    /* best-effort — a failed write just means we might re-check sooner */
  }
}

/**
 * When enabled AND not already checked in the last 24h, GET the public version and, if newer than
 * `currentVersion`, call `notify` with a one-line message. Never throws; never blocks meaningfully
 * (3s cap). Returns the latest version it saw (for tests) or null.
 *
 * `now`/`fetchImpl` are injectable for tests (no real clock/network in the suite).
 */
export async function maybeNotifyUpdate(
  currentVersion: string,
  enabled: boolean,
  notify: (line: string) => void,
  opts: { now?: number; fetchImpl?: typeof fetch; statePath?: string } = {},
): Promise<string | null> {
  if (!enabled) return null; // OFF by default — the user must opt in
  const now = opts.now ?? Date.now();
  const state = opts.statePath ?? statePath();
  if (now - lastCheckAt(state) < DAY_MS) return null; // at most once a day
  recordCheckAt(state, now); // record BEFORE the request so a hang/offline can't re-fire every launch
  // Default transport is the egress broker (receipt + offline wall); tests may still inject a stub.
  const doFetch =
    opts.fetchImpl ??
    ((input: string | URL, init?: RequestInit) =>
      shadowFetch(String(input), init, { purpose: 'update-check', origin: 'user' }));
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    // Plain GET — no query string, no custom identifying headers, no body, no credentials.
    const res = await doFetch(VERSION_URL, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const latest = (JSON.parse(await res.text()) as { version?: string }).version ?? null;
    if (latest && versionGreater(latest, currentVersion)) {
      notify(`◆ Shadow v${latest} is available (you have v${currentVersion}) — run \`shadow update\`.`);
    }
    return latest;
  } catch {
    return null; // offline / timeout / parse error — a check must never disrupt the session
  }
}

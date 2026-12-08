// osv_query — known-vulnerability lookup for a package/version via OSV.dev.
//
// Lets vuln hunters and reviewers check whether a dependency version is already
// covered by a published advisory (CVE/GHSA) before reporting it as novel, and triage
// upgrade priority. This is a USER-INITIATED query to a fixed public API — not
// telemetry: the model supplies only package identity (ecosystem/name/version or a
// purl), never workspace contents, and every request flows through the egress broker
// (offline wall, SSRF re-validation, append-only receipt). No manifest auto-upload.
//
// Endpoint is a hardcoded constant; the model cannot redirect it. Offline mode and
// the quarantine allowlist apply automatically via shadowFetch.

import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { shadowFetch } from '../safety/egress.js';
import { envelopUntrusted } from '../safety/envelope.js';
import { resolveWithin } from '../safety/workspaceJail.js';
import { clamp } from './util.js';
import { fail, ok, type Tool, type ToolResult } from './types.js';

const OSV_QUERY_URL = 'https://api.osv.dev/v1/query';
const OSV_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 2_000_000;
const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_PACKAGES = 1_000;
const BATCH_CHUNK_SIZE = 200;
const MAX_VULNS = 50;
const MAX_OUTPUT_CHARS = 14_000;

const ECOSYSTEMS = [
  'npm', 'PyPI', 'Go', 'Maven', 'crates.io', 'NuGet', 'RubyGems', 'Packagist',
  'Hex', 'Pub', 'CRAN', 'SwiftURL', 'Bitnami', 'GitHub Actions', 'Linux', 'OSS-Fuzz',
  'GSD', 'Malicious Packages', 'Android', 'ConanCenter', 'Hackage', 'Wolfi',
] as const;

const schema = z
  .object({
    ecosystem: z.enum(ECOSYSTEMS).optional().describe('Package ecosystem (e.g. npm, PyPI, Go, Maven, crates.io).'),
    name: z.string().min(1).max(256).optional().describe('Package name within the ecosystem.'),
    version: z.string().min(1).max(128).optional().describe('Exact package version to check.'),
    purl: z.string().min(1).max(512).optional().describe('Package URL (e.g. pkg:npm/lodash@4.17.20). Overrides ecosystem/name/version when given.'),
    lockfile: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe('Workspace path to a lockfile (package-lock.json, requirements.txt, go.mod, Cargo.lock) for batch vulnerability lookup via OSV querybatch.'),
  })
  .refine((v) => v.lockfile || v.purl || (v.ecosystem && v.name && v.version), {
    message: 'Provide lockfile, purl, or all of ecosystem + name + version.',
  });
export type OsvQueryInput = z.input<typeof schema>;

export interface LockfilePackage {
  ecosystem: string;
  name: string;
  version: string;
}

/** Pure parser for common dependency lockfiles — extracts only (ecosystem, name, version). */
export function parseLockfilePackages(filename: string, content: string): { format: string; packages: LockfilePackage[] } {
  const base = basename(filename).toLowerCase();
  const seen = new Set<string>();
  const packages: LockfilePackage[] = [];
  const add = (ecosystem: string, name: string, version: string) => {
    const n = name.trim();
    const v = version.trim();
    if (!n || !v) return;
    const key = `${ecosystem}\0${n}\0${v}`;
    if (seen.has(key)) return;
    seen.add(key);
    packages.push({ ecosystem, name: n, version: v });
  };

  if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') {
    const json = JSON.parse(content) as Record<string, unknown>;
    const pkgs = json['packages'];
    if (pkgs && typeof pkgs === 'object') {
      for (const [pkgPath, entry] of Object.entries(pkgs as Record<string, Record<string, unknown>>)) {
        if (!pkgPath || !entry || typeof entry !== 'object') continue;
        const ver = typeof entry['version'] === 'string' ? entry['version'] : '';
        if (!ver) continue;
        const rawName =
          typeof entry['name'] === 'string' && entry['name']
            ? entry['name']
            : pkgPath.replace(/^.*node_modules\//, '');
        if (rawName) add('npm', rawName, ver);
      }
    }
    const walkDeps = (deps: unknown) => {
      if (!deps || typeof deps !== 'object') return;
      for (const [name, entry] of Object.entries(deps as Record<string, Record<string, unknown>>)) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry['version'] === 'string') add('npm', name, entry['version']);
        if (entry['dependencies']) walkDeps(entry['dependencies']);
      }
    };
    if (packages.length === 0 && json['dependencies']) walkDeps(json['dependencies']);
    return { format: 'package-lock.json', packages };
  }

  if (base === 'requirements.txt' || base.endsWith('-requirements.txt') || base.startsWith('requirements')) {
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line || line.startsWith('-')) continue;
      const m = /^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*==\s*([A-Za-z0-9_.+-]+)/.exec(line);
      if (m) add('PyPI', m[1]!, m[2]!);
    }
    return { format: 'requirements.txt', packages };
  }

  if (base === 'go.mod') {
    let inBlock = false;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
      if (inBlock && line === ')') { inBlock = false; continue; }
      const target = inBlock ? line : line.startsWith('require ') ? line.slice('require '.length).trim() : '';
      if (!target) continue;
      const m = /^([^\s]+)\s+v?([^\s]+)/.exec(target);
      if (m) add('Go', m[1]!, m[2]!);
    }
    return { format: 'go.mod', packages };
  }

  if (base === 'cargo.lock') {
    let curName = '';
    let curVer = '';
    const flush = () => {
      if (curName && curVer) add('crates.io', curName, curVer);
      curName = '';
      curVer = '';
    };
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === '[[package]]') { flush(); continue; }
      const nm = /^name\s*=\s*"([^"]+)"/.exec(line);
      if (nm) { curName = nm[1]!; continue; }
      const vm = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (vm) { curVer = vm[1]!; continue; }
    }
    flush();
    return { format: 'Cargo.lock', packages };
  }

  throw new Error(`Unsupported lockfile "${basename(filename)}". Supported: package-lock.json, requirements.txt, go.mod, Cargo.lock.`);
}

interface OsvVuln {
  id: string;
  aliases: string[];
  summary: string;
  severity: string[];
  fixed: string[];
  published?: string;
  modified?: string;
}

export interface OsvBatchHit {
  ecosystem: string;
  name: string;
  version: string;
  advisories: Array<{ id: string; modified?: string }>;
}

export interface OsvQueryData {
  query: { ecosystem?: string; name?: string; version?: string; purl?: string; lockfile?: string };
  vulnCount: number;
  vulns: OsvVuln[];
  truncated: boolean;
  lockfileBatch?: {
    format: string;
    scannedPackages: number;
    vulnerablePackages: number;
    hits: OsvBatchHit[];
  };
}

function extractSeverity(v: Record<string, unknown>): string[] {
  const out: string[] = [];
  const sev = v['severity'];
  if (Array.isArray(sev)) {
    for (const s of sev) {
      if (s && typeof s === 'object') {
        const score = (s as Record<string, unknown>)['score'];
        const type = (s as Record<string, unknown>)['type'];
        if (typeof score === 'string') out.push(typeof type === 'string' ? `${type}: ${score}` : score);
      }
    }
  }
  const dbSpecific = v['database_specific'] as Record<string, unknown> | undefined;
  if (dbSpecific && typeof dbSpecific['severity'] === 'string') out.push(dbSpecific['severity']);
  return out;
}

function extractFixed(v: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const affected = v['affected'];
  if (Array.isArray(affected)) {
    for (const a of affected) {
      const ranges = (a as Record<string, unknown>)['ranges'];
      if (!Array.isArray(ranges)) continue;
      for (const r of ranges) {
        const events = (r as Record<string, unknown>)['events'];
        if (!Array.isArray(events)) continue;
        for (const e of events) {
          const fixed = (e as Record<string, unknown>)['fixed'];
          if (typeof fixed === 'string') out.add(fixed);
        }
      }
      const versions = (a as Record<string, unknown>)['versions'];
      // "last_affected" is not a fix; only explicit `fixed` events count.
      void versions;
    }
  }
  return [...out];
}

export const osvQuery: Tool<OsvQueryInput, OsvQueryData> = {
  name: 'osv_query',
  risk: 'network',
  deferred: true,
  searchAliases: [
    'cve', 'ghsa', 'advisory', 'osv', 'dependency', 'vulnerability', 'vuln', 'known-vulnerability',
    'package', 'lockfile', 'npm-audit', 'sca', 'software-composition', 'security-advisory', 'patch', 'upgrade',
    'exploit-db', 'nvd',
  ],
  inputSchema: schema,
  description:
    'Check whether a package version — or an entire workspace lockfile (package-lock.json, requirements.txt, ' +
    'go.mod, Cargo.lock) — has known published vulnerabilities (CVE/GHSA) via the OSV.dev API. ' +
    'Provide lockfile, purl, or ecosystem+name+version. User-initiated query to a fixed public endpoint ' +
    'through the egress broker (offline wall + receipts apply); only package identity is sent, never source code.',
  async run(input: OsvQueryInput, ctx): Promise<ToolResult<OsvQueryData>> {
    const start = Date.now();
    const failNow = (code: string, message: string) => fail('osv_query', 'network', Date.now() - start, code, message);
    if (input.lockfile) {
      let resolved: string;
      try {
        resolved = resolveWithin([ctx.workspaceRoot, ...(ctx.additionalRoots ?? [])], input.lockfile);
      } catch (e) {
        return failNow('outside_workspace', (e as Error).message);
      }
      try {
        const st = statSync(resolved);
        if (!st.isFile()) return failNow('not_a_file', 'Lockfile path is not a regular file.');
        if (st.size > MAX_LOCKFILE_BYTES) return failNow('too_large', 'Lockfile exceeds the 16 MiB cap.');
        const raw = readFileSync(resolved, 'utf8');
        const { format, packages } = parseLockfilePackages(resolved, raw);
        const capped = packages.slice(0, MAX_BATCH_PACKAGES);
        let truncated = packages.length > capped.length;
        const hits: OsvBatchHit[] = [];
        let totalAdvisories = 0;

        for (let i = 0; i < capped.length; i += BATCH_CHUNK_SIZE) {
          const chunk = capped.slice(i, i + BATCH_CHUNK_SIZE);
          const deadline = AbortSignal.timeout(TIMEOUT_MS);
          const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
          const resp = await shadowFetch(
            OSV_BATCH_URL,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({
                queries: chunk.map((p) => ({
                  package: { ecosystem: p.ecosystem, name: p.name },
                  version: p.version,
                })),
              }),
              signal,
            },
            { purpose: 'osv', origin: 'user' },
          );
          if (!resp.ok) return failNow('http_error', `OSV querybatch returned HTTP ${resp.status}.`);
          const text = await resp.text();
          if (text.length > MAX_BODY_BYTES) return failNow('too_large', 'OSV batch response exceeded the size cap.');
          let parsed: { results?: Array<{ vulns?: Array<{ id?: string; modified?: string }> }> };
          try {
            parsed = JSON.parse(text) as typeof parsed;
          } catch {
            return failNow('bad_response', 'OSV querybatch returned non-JSON content.');
          }
          const results = Array.isArray(parsed.results) ? parsed.results : [];
          for (let j = 0; j < chunk.length; j++) {
            const rawVulns = results[j]?.vulns;
            if (!Array.isArray(rawVulns) || rawVulns.length === 0) continue;
            const advisories = rawVulns
              .filter((v): v is { id: string; modified?: string } => typeof v?.id === 'string' && v.id.length > 0)
              .map((v) => ({ id: v.id, ...(typeof v.modified === 'string' ? { modified: v.modified } : {}) }));
            if (advisories.length === 0) continue;
            totalAdvisories += advisories.length;
            if (hits.length < MAX_VULNS) {
              hits.push({ ecosystem: chunk[j]!.ecosystem, name: chunk[j]!.name, version: chunk[j]!.version, advisories });
            } else {
              truncated = true;
            }
          }
        }

        const data: OsvQueryData = {
          query: { lockfile: input.lockfile },
          vulnCount: totalAdvisories,
          vulns: [],
          truncated,
          lockfileBatch: {
            format,
            scannedPackages: capped.length,
            vulnerablePackages: hits.length,
            hits,
          },
        };
        const payload = clamp(JSON.stringify(data), MAX_OUTPUT_CHARS - 2048);
        const summary = envelopUntrusted({ tool: 'osv_query', source: OSV_BATCH_URL, content: payload });
        return { ...ok('osv_query', 'network', Date.now() - start, summary, data), summaryOnly: true };
      } catch (e) {
        const msg = (e as Error).message || 'OSV lockfile batch query failed.';
        if (/offline/i.test(msg)) return failNow('offline', msg);
        if (/denied|blocked|quarantine|allowlist/i.test(msg)) return failNow('egress_denied', msg);
        if (/abort/i.test(msg) || ctx.signal?.aborted) return failNow('cancelled', 'Query cancelled.');
        return failNow('query_error', msg);
      }
    }
    const query: OsvQueryData['query'] = input.purl
      ? { purl: input.purl }
      : { ecosystem: input.ecosystem, name: input.name, version: input.version };
    try {
      const body = input.purl
        ? { package: { purl: input.purl } }
        : { package: { ecosystem: input.ecosystem, name: input.name }, version: input.version };

      // Bound the request with our own deadline, composed with the caller's signal.
      const deadline = AbortSignal.timeout(TIMEOUT_MS);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
      const resp = await shadowFetch(
        OSV_QUERY_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body),
          signal,
        },
        { purpose: 'osv', origin: 'user' },
      );
      if (!resp.ok) {
        return failNow('http_error', `OSV API returned HTTP ${resp.status}.`);
      }
      // Reject an advertised oversize body before buffering it (the post-read cap below
      // remains the authority when content-length is absent or dishonest).
      const advertised = Number(resp.headers.get('content-length') ?? '');
      if (Number.isFinite(advertised) && advertised > MAX_BODY_BYTES) {
        return failNow('too_large', 'OSV response exceeded the size cap.');
      }
      const text = await resp.text();
      if (text.length > MAX_BODY_BYTES) {
        return failNow('too_large', 'OSV response exceeded the size cap.');
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return failNow('bad_response', 'OSV API returned non-JSON content.');
      }
      const rawVulns = Array.isArray(parsed['vulns']) ? (parsed['vulns'] as Record<string, unknown>[]) : [];
      const vulns: OsvVuln[] = [];
      let truncated = false;
      for (const v of rawVulns) {
        if (vulns.length >= MAX_VULNS) {
          truncated = true;
          break;
        }
        const id = typeof v['id'] === 'string' ? v['id'] : '';
        if (!id) continue;
        vulns.push({
          id,
          aliases: Array.isArray(v['aliases']) ? (v['aliases'] as unknown[]).filter((a): a is string => typeof a === 'string') : [],
          summary: typeof v['summary'] === 'string' ? clamp(v['summary'], 500) : '',
          severity: extractSeverity(v),
          fixed: extractFixed(v),
          ...(typeof v['published'] === 'string' ? { published: v['published'] } : {}),
          ...(typeof v['modified'] === 'string' ? { modified: v['modified'] } : {}),
        });
      }
      const data: OsvQueryData = { query, vulnCount: vulns.length, vulns, truncated };
      // Advisory text is third-party content — envelope it as untrusted data.
      // summaryOnly prevents the loop serializer from re-appending raw result.data outside the envelope.
      const payload = clamp(JSON.stringify(data), MAX_OUTPUT_CHARS - 2048);
      const summary = envelopUntrusted({ tool: 'osv_query', source: OSV_QUERY_URL, content: payload });
      return { ...ok('osv_query', 'network', Date.now() - start, summary, data), summaryOnly: true };
    } catch (e) {
      const msg = (e as Error).message || 'OSV query failed.';
      if (/offline/i.test(msg)) return failNow('offline', msg);
      if (/denied|blocked|quarantine|allowlist/i.test(msg)) return failNow('egress_denied', msg);
      if (/abort/i.test(msg) || ctx.signal?.aborted) return failNow('cancelled', 'Query cancelled.');
      return failNow('query_error', msg);
    }
  },
};
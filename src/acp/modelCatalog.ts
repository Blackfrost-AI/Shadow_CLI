import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unlockExistingVault } from '../auth/unlock.js';
import { vaultExists } from '../auth/vault.js';
import { resolveEntryCredential, type ModelEntry } from '../config.js';
import type { ObservedEndpoint } from '../endpoints/types.js';
import { PROVIDERS } from '../onboard/catalog.js';
import { probeModelEndpoint, type ProbeFetch } from '../onboard/probe.js';
import { isCloudMetadataAddress, isLocalBaseUrl } from '../safety/offline.js';
import { redactString } from '../util/redact.js';

const LIMIT = 256;
const MAX_BYTES = 300 * 1024;
const cacheDir = () => join(homedir(), '.shadow', 'acp-models');
const digest = (fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const key = (entry: ModelEntry) => digest([entry.label, entry.provider, entry.baseUrl ?? '', entry.credRef ?? '']);
const cacheFile = (entry: ModelEntry) => join(cacheDir(), key(entry) + '.json');

export interface AcpModelChoice {
  /** Never serialize entry. It contains the private, fully resolved route. */
  entry: ModelEntry;
  option: {
    value: string;
    name: string;
    _meta: { shadowEndpoint: string; shadowProvider: string };
  };
}

// Model namespaces (vendor/model) are valid, but raw URLs, paths and configuration
// values are not display text. Use the same filter for cached and freshly read data.
export function safeModelText(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && text.length <= LIMIT
    && text === text.trim() && !/[\p{Cc}\p{Cf}\\?#=<>]|:\/\/|(?:^|\s)(?:~?\/|\.\.?\/|[A-Za-z]:\/)|\.\.\/|\S+:\S+@/u.test(text)
    && redactString(text) === text;
}

const providerNames = new Map(PROVIDERS.flatMap(preset => preset.kind === 'cloud' && preset.baseUrl
  ? [[new URL(preset.baseUrl).hostname, preset.label.replace(/ \(.+$/, '')] as const] : []));

/** Identify the service, not the wire adapter or the creator of a proxied model.
 * Neither the configured URL nor its parsed components are display labels. */
function serviceName(entry: ModelEntry): string {
  if (safeModelText(entry.group) && /^[\p{L}][\p{L}\p{N} ._-]{0,45}$/u.test(entry.group)
      && !/\d{5,}/.test(entry.group)) return entry.group;
  if (entry.connection) return entry.connection.kind === 'chatgpt' ? 'ChatGPT' : 'Claude Code';
  if (entry.provider === 'mock') return 'mock';
  if (entry.gguf) return 'llama.cpp';
  if (entry.mlx) return 'MLX';
  if (entry.vllm) return 'vLLM';
  if (!entry.baseUrl) return entry.provider === 'anthropic' ? 'Anthropic' : 'OpenAI';
  if (isLocalBaseUrl(entry.baseUrl)) return 'Local';
  try {
    const host = new URL(entry.baseUrl).hostname;
    const known = providerNames.get(host);
    if (known) return known;
    if (/(^|\.)openrouter\.ai$/.test(host)) return 'OpenRouter';
    if (/(^|\.)dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host)) return 'Alibaba Qwen';
    if (host.includes('qwen') && /qwen/i.test(entry.label)) return 'Qwen';
  } catch { /* Keep the adapter label for an unrecognized route. */ }
  if (entry.selfHosted) return 'Self-hosted';
  return entry.provider === 'anthropic' ? 'Anthropic-compatible' : 'OpenAI-compatible';
}

export function catalogBase(entry: ModelEntry): string | undefined {
  if (entry.disabled || entry.connection || entry.gguf || entry.mlx || entry.vllm ||
      !entry.baseUrl || (entry.provider !== 'openai' && entry.provider !== 'anthropic')) return;
  try {
    const url = new URL(entry.baseUrl);
    if (url.search || url.hash || url.password || url.username || isCloudMetadataAddress(url.hostname)) return;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalBaseUrl(url.href))) return;
    return url.href.replace(/\/+$/, '');
  } catch { return; }
}

function owned(path: string, directory: boolean) {
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077))) return false;
  return directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= MAX_BYTES;
}

function readCache(entry: ModelEntry): string[] | undefined {
  try {
    const path = cacheFile(entry);
    if (!owned(cacheDir(), true) || !owned(path, false)) return;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data.version === 1 && Array.isArray(data.models)) return data.models.slice(0, LIMIT).filter(safeModelText);
  } catch { /* No cache is a normal first launch. */ }
  return;
}

function writeCache(entry: ModelEntry, models: string[]) {
  mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
  if (!owned(cacheDir(), true)) throw new Error('Invalid cache directory');
  const next = join(cacheDir(), randomUUID() + '.tmp');
  try {
    writeFileSync(next, JSON.stringify({ version: 1, models }), { mode: 0o600, flag: 'wx' });
    renameSync(next, cacheFile(entry));
  } finally { rmSync(next, { force: true }); }
}

function observedModels(base: string, entry: ModelEntry, observations: ObservedEndpoint[]): string[] {
  const match = observations.find(o => o && typeof o.baseUrl === 'string' &&
    o.baseUrl.replace(/\/+$/, '') === base && (!o.provider || o.provider === entry.provider) &&
    o.readiness === 'ready' && Array.isArray(o.models));
  return match?.models.slice(0, LIMIT).map(m => m?.id).filter(safeModelText) ?? [];
}

/** Build a bounded, immutable startup picker. Saved presets retain their old ACP IDs.
 * Extra models can only use the exact trusted route their catalog came from. */
export function acpModelChoices(
  presets: ModelEntry[],
  options: { cached?: boolean; observations?: ObservedEndpoint[] } = {},
): AcpModelChoice[] {
  const choices: AcpModelChoice[] = [];
  const ids = new Set<string>();
  const append = (entry: ModelEntry, endpoint: string, provider = serviceName(entry)) => {
    if (choices.length >= LIMIT || ids.has(entry.label)) return;
    ids.add(entry.label);
    choices.push({
      entry, option: {
        value: entry.label,
        name: safeModelText(entry.model) ? entry.model : 'Local model',
        _meta: { shadowEndpoint: endpoint, shadowProvider: provider },
      },
    });
  };
  // Always reserve slots for the saved choices before expanding any catalog.
  for (const preset of presets) {
    if (preset.disabled) continue;
    if (safeModelText(preset.label)) append(preset, preset.label);
    else append({ ...preset, label: 'shadow-preset-' + key(preset) }, 'Preset ' + (choices.length + 1));
  }
  if (choices.length === LIMIT) return choices;
  const catalogs = choices.flatMap(({ entry, option }) => {
    const base = catalogBase(entry);
    if (!base) return [];
    const models = (options.cached ? readCache(entry) : undefined)
      ?? observedModels(base, entry, options.observations ?? []);
    const variants = [...new Set(models)].filter(id => id !== entry.model);
    return variants.length ? [{ entry, option, variants }] : [];
  });
  // Share the remaining rows across endpoints. A large gateway catalog must not
  // displace every alternate model from smaller endpoints later in the config.
  const max = Math.max(0, ...catalogs.map(c => c.variants.length));
  for (let i = 0; i < max; i++) {
    for (const { entry, option, variants } of catalogs) {
      if (choices.length === LIMIT) return choices;
      const model = variants[i];
      if (!model) continue;
      // A fetched model id carries no endpoint configuration and must not inherit
      // the default model's capability or context declarations.
      const label = 'shadow-model-' + digest([key(entry), model]);
      append({
        label, model, provider: entry.provider, baseUrl: entry.baseUrl, selfHosted: entry.selfHosted,
        apiKey: entry.apiKey, authToken: entry.authToken, credRef: entry.credRef,
        idleTimeoutMs: entry.idleTimeoutMs, firstByteTimeoutMs: entry.firstByteTimeoutMs,
        streamRetries: entry.streamRetries,
      }, option._meta.shadowEndpoint, option._meta.shadowProvider);
    }
  }
  return choices;
}

type RefreshResult = { ok: true; count: number } | { ok: false; error: string };

/** Explicit CLI action, never called while probing or booting an ACP session.
 * The caller supplies the trusted global presets only. No user-supplied URL is accepted. */
export async function refreshAcpModels(
  presets: ModelEntry[], label: string, fetcher?: ProbeFetch,
): Promise<RefreshResult> {
  const matches = presets.filter(m => m.label === label && !m.disabled);
  const entry = matches.length === 1 ? matches[0] : undefined;
  const base = entry && catalogBase(entry);
  if (!entry || !base || !safeModelText(label)) {
    return { ok: false, error: 'Choose one enabled API preset with a supported endpoint.' };
  }
  try {
    if (entry.credRef && vaultExists()) {
      if (await unlockExistingVault(() => {}, async () => '') !== 'ok') {
        return { ok: false, error: 'Unlock the Shadow vault before refreshing the catalog.' };
      }
    }
    // A provider-wide fallback key must never be sent to a custom endpoint.
    const credential = entry.credRef || entry.apiKey || entry.authToken
      ? resolveEntryCredential(entry) : { ok: true as const, apiKey: undefined, authToken: undefined };
    if (!credential.ok) return { ok: false, error: 'The model preset is unavailable. Check its access settings.' };
    const result = await probeModelEndpoint({
      adapter: entry.provider === 'anthropic' ? 'anthropic' : 'openai', baseUrl: base,
      apiKey: credential.apiKey, authToken: credential.authToken, timeoutMs: 5000, fetcher,
    });
    if (!result.ok || result.source !== 'live') {
      return { ok: false, error: 'The configured endpoint did not return a model catalog.' };
    }
    const models = [...new Set(result.models.filter(safeModelText))].slice(0, LIMIT);
    writeCache(entry, models);
    return { ok: true, count: models.length };
  } catch {
    return { ok: false, error: 'Could not refresh the model catalog.' };
  }
}

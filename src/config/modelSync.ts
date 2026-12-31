/**
 * Live model catalog sync for onboarded OpenAI-/Anthropic-compatible API endpoints.
 *
 * When a hosted or self-hosted API provider adds, renames, or retires models after initial
 * `shadow onboard`, the static `models` array in `~/.shadow/config.json` drifts until the user
 * re-runs onboarding or edits JSON by hand. This module queries the endpoint's live `/models`
 * catalog using Shadow's existing `probeModelEndpoint` (audited `shadowFetch` egress broker) and
 * the endpoint's own `credRef` / credentials, then reconciles only `onboarded: true` presets for
 * that endpoint while preserving manual presets, custom labels, and all other endpoints.
 *
 * Safety invariants:
 *  - Fail-closed: network errors, auth errors, non-live fallbacks, or empty catalogs NEVER wipe
 *    existing presets.
 *  - Strict credential scoping: only resolves credentials attached to the endpoint entry itself
 *    (a provider-wide key is never sent to an unrelated custom baseUrl).
 *  - Zero surprise network: boot sync runs ONLY when trusted global `autoSyncModels: true` AND
 *    not in `--offline` mode.
 */
import {
  resolveEntryCredential,
  type ModelEntry,
} from '../config.js';
import {
  probeModelEndpoint,
  type EndpointProbeResult,
  type ProbeEndpointOptions,
  type ProbeFetch,
} from '../onboard/probe.js';
import { vaultExists } from '../auth/vault.js';
import { isOfflineMode } from '../safety/egress.js';
import { isCloudMetadataAddress, isLocalBaseUrl } from '../safety/offline.js';
import { loadGlobalConfig, saveGlobalConfig, vaultUnlocked } from '../state/globalStore.js';
import { redactString } from '../util/redact.js';

export const DEFAULT_SYNC_TIMEOUT_MS = 5_000;
export const BOOT_SYNC_TIMEOUT_MS = 2_500;
const MAX_SYNCED_MODELS = 256;
const MAX_MODEL_ID_LEN = 256;

export interface SyncEndpointGroup {
  key: string;
  provider: 'openai' | 'anthropic';
  baseUrl: string;
  credRef?: string;
  group?: string;
  labelPrefix?: string;
  representative: ModelEntry;
  entries: ModelEntry[];
}

export interface EndpointSyncOutcome {
  endpoint: string;
  group?: string;
  provider: 'openai' | 'anthropic';
  baseUrl: string;
  status: 'synced' | 'unchanged' | 'error' | 'skipped';
  added: string[];
  removed: string[];
  total: number;
  error?: string;
}

export interface ModelSyncReport {
  outcomes: EndpointSyncOutcome[];
  changed: boolean;
  models: ModelEntry[];
  lastModel?: string;
  lastModelUpdated: boolean;
}

export interface SyncModelCatalogsOptions {
  /** Optional case-insensitive filter matching endpoint group, label, baseUrl, or host. */
  filter?: string;
  /** Per-endpoint probe timeout in milliseconds. */
  timeoutMs?: number;
  /** Hard offline flag (skips non-local endpoints without touching the network). */
  offline?: boolean;
  /** Optional abort signal for TUI cancellation. */
  signal?: AbortSignal;
  /** Do not persist changes to `~/.shadow/config.json` (preview / test mode). */
  dryRun?: boolean;
  /** Injectable test seams. Production uses Shadow's global store, vault resolver, and egress broker. */
  loadGlobal?: () => Record<string, unknown>;
  saveGlobal?: (patch: Record<string, unknown>) => void;
  resolveCredential?: typeof resolveEntryCredential;
  probe?: (opts: ProbeEndpointOptions) => Promise<EndpointProbeResult>;
  fetcher?: ProbeFetch;
}

export function normalizeEndpointUrl(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.search || url.hash || url.username || url.password) return undefined;
    if (isCloudMetadataAddress(url.hostname)) return undefined;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalBaseUrl(url.href))) {
      return undefined;
    }
    return url.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export function sameNormalizedEndpoint(a: string | undefined, b: string | undefined): boolean {
  const norm = (v: string | undefined) => (v ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** Reject control chars, raw URLs, filesystem paths, credentials, and overly long model IDs. */
export function isSafeSyncedModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MODEL_ID_LEN &&
    value === value.trim() &&
    !/[\p{Cc}\p{Cf}\\?#=<>]|:\/\/|(?:^|\s)(?:~?\/|\.\.?\/|[A-Za-z]:\/)|\.\.\/|\S+:\S+@/u.test(value) &&
    redactString(value) === value
  );
}

function detectCommonLabelPrefix(entries: readonly ModelEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  const first = entries[0]!.label.match(/^(\[[^\]\r\n]{1,64}\]\s+)/)?.[1];
  if (!first) return undefined;
  return entries.every((e) => e.label.startsWith(first)) ? first : undefined;
}

function endpointDisplayName(group: SyncEndpointGroup): string {
  if (group.group?.trim()) return group.group.trim();
  try {
    return new URL(group.baseUrl).host;
  } catch {
    return group.baseUrl;
  }
}

function matchesFilter(group: SyncEndpointGroup, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  if (group.group && group.group.toLowerCase().includes(needle)) return true;
  if (group.baseUrl.toLowerCase().includes(needle)) return true;
  try {
    if (new URL(group.baseUrl).host.toLowerCase().includes(needle)) return true;
  } catch {
    /* ignore */
  }
  return group.entries.some((e) => e.label.toLowerCase().includes(needle));
}

/** Identify unique onboarded API endpoints eligible for live `/models` catalog sync. */
export function collectSyncEndpoints(
  models: readonly ModelEntry[],
  filter?: string,
): SyncEndpointGroup[] {
  const byKey = new Map<string, SyncEndpointGroup>();
  for (const entry of models) {
    if (entry.onboarded !== true) continue;
    if (entry.disabled || entry.connection || entry.gguf || entry.mlx || entry.vllm || entry.autoModel) {
      continue;
    }
    if (entry.provider !== 'openai' && entry.provider !== 'anthropic') continue;
    const baseUrl = normalizeEndpointUrl(entry.baseUrl);
    if (!baseUrl) continue;
    const credKey = entry.credRef ?? '';
    const key = `${entry.provider}\0${baseUrl.toLowerCase()}\0${credKey}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.entries.push(entry);
      if (!existing.group && entry.group?.trim()) existing.group = entry.group.trim();
    } else {
      byKey.set(key, {
        key,
        provider: entry.provider,
        baseUrl,
        credRef: entry.credRef,
        group: entry.group?.trim() || undefined,
        representative: entry,
        entries: [entry],
      });
    }
  }
  const groups = [...byKey.values()].map((g) => ({
    ...g,
    labelPrefix: detectCommonLabelPrefix(g.entries),
  }));
  return filter?.trim() ? groups.filter((g) => matchesFilter(g, filter)) : groups;
}

function makeUniqueLabel(
  existingModels: readonly ModelEntry[],
  modelId: string,
  baseUrl: string,
  labelPrefix?: string,
): string {
  const taken = (candidate: string) =>
    existingModels.some((m) => m.label.trim().toLowerCase() === candidate.trim().toLowerCase());
  const baseLabel = labelPrefix ? `${labelPrefix}${modelId}` : modelId;
  if (!taken(baseLabel)) return baseLabel;
  let host = 'api';
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* fallback */
  }
  const stem = `${baseLabel} (${host})`;
  let candidate = stem;
  let suffix = 2;
  while (taken(candidate)) {
    candidate = `${stem} ${suffix++}`;
  }
  return candidate;
}

function isManagedMember(entry: ModelEntry, endpoint: SyncEndpointGroup): boolean {
  return (
    entry.onboarded === true &&
    !entry.disabled &&
    !entry.connection &&
    !entry.gguf &&
    !entry.mlx &&
    !entry.vllm &&
    !entry.autoModel &&
    entry.provider === endpoint.provider &&
    sameNormalizedEndpoint(entry.baseUrl, endpoint.baseUrl) &&
    (entry.credRef ?? '') === (endpoint.credRef ?? '')
  );
}

function isManualSameModel(entry: ModelEntry, endpoint: SyncEndpointGroup, modelId: string): boolean {
  return (
    entry.onboarded !== true &&
    !entry.connection &&
    entry.provider === endpoint.provider &&
    entry.model === modelId &&
    sameNormalizedEndpoint(entry.baseUrl, endpoint.baseUrl)
  );
}

/**
 * Pure reconciliation of one endpoint group against a verified live model ID list.
 *
 * - Preserves all unrelated presets and all manual (`onboarded !== true`) presets untouched.
 * - Keeps still-present onboarded presets with their existing labels and custom fields.
 * - Removes retired onboarded presets and adds newly hosted ones in the group's slot.
 * - Repairs `lastModel` if it pointed to a retired preset from this group.
 */
export function reconcileEndpointModels(
  models: readonly ModelEntry[],
  endpoint: SyncEndpointGroup,
  liveModelIds: readonly string[],
  lastModel?: string,
): {
  models: ModelEntry[];
  added: string[];
  removed: string[];
  lastModel: string | undefined;
  changed: boolean;
} {
  const sanitized = [...new Set(liveModelIds.filter(isSafeSyncedModelId))].slice(0, MAX_SYNCED_MODELS);
  if (sanitized.length === 0) {
    return { models: [...models], added: [], removed: [], lastModel, changed: false };
  }
  const liveSet = new Set(sanitized);

  // Locate where this group lives so replacements stay in the same section of config.json.
  const firstGroupIdx = models.findIndex((m) => isManagedMember(m, endpoint));
  const managedBefore = models.filter((m) => isManagedMember(m, endpoint));
  const managedById = new Map<string, ModelEntry>();
  for (const m of managedBefore) {
    if (!managedById.has(m.model)) managedById.set(m.model, m);
  }

  const removedEntries = managedBefore.filter((m) => !liveSet.has(m.model));
  const removed = removedEntries.map((m) => m.model);
  const removedLabels = new Set(removedEntries.map((m) => m.label));

  // Build the non-group remainder first so label collision checks see all surviving entries.
  const outside = models.filter((m) => !isManagedMember(m, endpoint));
  const rebuiltGroup: ModelEntry[] = [];
  const added: string[] = [];
  const template = endpoint.representative;

  for (const modelId of sanitized) {
    const existingManaged = managedById.get(modelId);
    if (existingManaged) {
      rebuiltGroup.push(existingManaged);
      continue;
    }
    // Never shadow or take ownership of a user's hand-written preset for the same model/endpoint.
    if (outside.some((m) => isManualSameModel(m, endpoint, modelId))) {
      continue;
    }
    const label = makeUniqueLabel(
      [...outside, ...rebuiltGroup],
      modelId,
      endpoint.baseUrl,
      endpoint.labelPrefix,
    );
    const created: ModelEntry = {
      label,
      provider: endpoint.provider,
      model: modelId,
      baseUrl: template.baseUrl ?? endpoint.baseUrl,
      ...(template.selfHosted === true ? { selfHosted: true } : {}),
      ...(template.idleTimeoutMs != null ? { idleTimeoutMs: template.idleTimeoutMs } : {}),
      ...(template.firstByteTimeoutMs != null ? { firstByteTimeoutMs: template.firstByteTimeoutMs } : {}),
      ...(template.streamRetries != null ? { streamRetries: template.streamRetries } : {}),
      onboarded: true,
      ...(endpoint.group ? { group: endpoint.group } : {}),
      ...(endpoint.credRef ? { credRef: endpoint.credRef } : {}),
      ...(template.apiKey ? { apiKey: template.apiKey } : {}),
      ...(template.authToken ? { authToken: template.authToken } : {}),
    };
    rebuiltGroup.push(created);
    added.push(modelId);
  }

  // Re-insert the reconciled group at its original position.
  const insertAt = firstGroupIdx >= 0 ? Math.min(firstGroupIdx, outside.length) : outside.length;
  const nextModels = [
    ...outside.slice(0, insertAt),
    ...rebuiltGroup,
    ...outside.slice(insertAt),
  ];

  // If lastModel pointed to a retired preset from this endpoint, fall back to the first live one.
  let nextLastModel = lastModel;
  if (lastModel && removedLabels.has(lastModel) && rebuiltGroup.length > 0) {
    nextLastModel = rebuiltGroup[0]!.label;
  }

  // Only treat as changed when models were added/removed or lastModel moved (preserving order
  // changes alone isn't needed unless entries actually changed).
  const changed = added.length > 0 || removed.length > 0 || nextLastModel !== lastModel;
  return {
    models: changed ? nextModels : [...models],
    added,
    removed,
    lastModel: nextLastModel,
    changed,
  };
}

/** Probe every matching onboarded API endpoint and reconcile `~/.shadow/config.json`. */
export async function syncModelCatalogs(
  options: SyncModelCatalogsOptions = {},
): Promise<ModelSyncReport> {
  const readGlobal = options.loadGlobal ?? loadGlobalConfig;
  const writeGlobal = options.saveGlobal ?? saveGlobalConfig;
  const resolveCred = options.resolveCredential ?? resolveEntryCredential;
  const runProbe = options.probe ?? probeModelEndpoint;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const offline = Boolean(options.offline) || isOfflineMode();

  const globalCfg = readGlobal();
  let currentModels: ModelEntry[] = Array.isArray(globalCfg.models)
    ? [...(globalCfg.models as ModelEntry[])]
    : [];
  const initialLastModel = typeof globalCfg.lastModel === 'string' ? globalCfg.lastModel : undefined;
  let currentLastModel = initialLastModel;

  const endpoints = collectSyncEndpoints(currentModels, options.filter);
  const outcomes: EndpointSyncOutcome[] = [];
  let anyChanged = false;

  for (const endpoint of endpoints) {
    const name = endpointDisplayName(endpoint);
    if (offline && !isLocalBaseUrl(endpoint.baseUrl)) {
      outcomes.push({
        endpoint: name,
        group: endpoint.group,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        status: 'skipped',
        added: [],
        removed: [],
        total: endpoint.entries.length,
        error: 'skipped in offline mode',
      });
      continue;
    }

    // Strict per-endpoint credential lookup: never fall back to a provider-wide key for a custom URL.
    const rep = endpoint.representative;
    const hasScopedCred = Boolean(rep.credRef || rep.apiKey || rep.authToken);
    let apiKey: string | undefined;
    let authToken: string | undefined;
    if (hasScopedCred) {
      const cred = resolveCred(rep, { vaultIsLocked: vaultExists() && !vaultUnlocked() });
      if (!cred.ok) {
        outcomes.push({
          endpoint: name,
          group: endpoint.group,
          provider: endpoint.provider,
          baseUrl: endpoint.baseUrl,
          status: 'error',
          added: [],
          removed: [],
          total: endpoint.entries.length,
          error: `credential slot "${cred.slot}" is ${cred.reason === 'locked' ? 'locked' : 'missing'}`,
        });
        continue;
      }
      apiKey = cred.apiKey;
      authToken = cred.authToken;
    }

    let result: EndpointProbeResult;
    try {
      result = await runProbe({
        adapter: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        apiKey,
        authToken,
        timeoutMs,
        signal: options.signal,
        fetcher: options.fetcher,
      });
    } catch (err) {
      outcomes.push({
        endpoint: name,
        group: endpoint.group,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        status: 'error',
        added: [],
        removed: [],
        total: endpoint.entries.length,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!result.ok || result.source !== 'live') {
      outcomes.push({
        endpoint: name,
        group: endpoint.group,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        status: 'error',
        added: [],
        removed: [],
        total: endpoint.entries.length,
        error: result.error ?? 'endpoint did not return a live model catalog',
      });
      continue;
    }

    const safeIds = [...new Set(result.models.filter(isSafeSyncedModelId))].slice(0, MAX_SYNCED_MODELS);
    if (safeIds.length === 0) {
      outcomes.push({
        endpoint: name,
        group: endpoint.group,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        status: 'error',
        added: [],
        removed: [],
        total: endpoint.entries.length,
        error: 'endpoint returned no usable model IDs; leaving existing presets unchanged',
      });
      continue;
    }

    const reconciled = reconcileEndpointModels(currentModels, endpoint, safeIds, currentLastModel);
    if (reconciled.changed) {
      currentModels = reconciled.models;
      currentLastModel = reconciled.lastModel;
      anyChanged = true;
      outcomes.push({
        endpoint: name,
        group: endpoint.group,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        status: 'synced',
        added: reconciled.added,
        removed: reconciled.removed,
        total: safeIds.length,
      });
    } else {
      outcomes.push({
        endpoint: name,
        group: endpoint.group,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        status: 'unchanged',
        added: [],
        removed: [],
        total: safeIds.length,
      });
    }
  }

  const lastModelUpdated = currentLastModel !== initialLastModel;
  if (anyChanged && !options.dryRun) {
    const patch: Record<string, unknown> = { models: currentModels };
    if (lastModelUpdated) patch.lastModel = currentLastModel;
    writeGlobal(patch);
  }

  return {
    outcomes,
    changed: anyChanged,
    models: currentModels,
    lastModel: currentLastModel,
    lastModelUpdated,
  };
}

/** Format a compact, human-readable summary of a `ModelSyncReport` for CLI or TUI output. */
export function formatModelSyncLines(report: ModelSyncReport, filter?: string): string[] {
  if (report.outcomes.length === 0) {
    return [
      filter?.trim()
        ? `No onboarded API endpoints matched "${filter.trim()}".`
        : 'No onboarded API endpoints with a live /models URL are configured. Run `shadow onboard` first.',
    ];
  }
  const lines: string[] = [];
  for (const o of report.outcomes) {
    if (o.status === 'synced') {
      const parts: string[] = [];
      if (o.added.length) parts.push(`+${o.added.length} added (${o.added.join(', ')})`);
      if (o.removed.length) parts.push(`-${o.removed.length} removed (${o.removed.join(', ')})`);
      lines.push(`✓ ${o.endpoint}: synced (${o.total} live) — ${parts.join('; ')}`);
    } else if (o.status === 'unchanged') {
      lines.push(`✓ ${o.endpoint}: up to date (${o.total} live)`);
    } else if (o.status === 'skipped') {
      lines.push(`– ${o.endpoint}: ${o.error ?? 'skipped'}`);
    } else {
      lines.push(`✗ ${o.endpoint}: ${o.error ?? 'sync failed'} (existing presets kept)`);
    }
  }
  if (report.lastModelUpdated && report.lastModel) {
    lines.push(`  Updated lastModel → ${report.lastModel}`);
  }
  return lines;
}

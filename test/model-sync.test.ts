import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isolateHome, assertStoreIsolated } from './helpers/isolateHome.js';

const isolated = isolateHome('model-sync');
const store = await import('../src/state/globalStore.js');
assertStoreIsolated(store.GLOBAL_DIR, isolated.home);

const { loadConfig } = await import('../src/config.js');
const {
  applyBootModelSync,
  collectSyncEndpoints,
  formatModelSyncLines,
  isSafeSyncedModelId,
  reconcileEndpointModels,
  syncModelCatalogs,
} = await import('../src/config/modelSync.js');
const { probeModelEndpoint } = await import('../src/onboard/probe.js');
const { runModelCommand } = await import('../src/cli/cliCommands.js');
const { buildPrivacyReport } = await import('../src/doctor/privacy.js');
const { resolveArgCompletions } = await import('../src/tui/slashCatalog.js');
import type { ModelEntry } from '../src/config.js';

after(() => rmSync(isolated.home, { recursive: true, force: true }));

const BF_BASE = 'https://blackfrostai.com/api/v1';
const BF_CRED = 'onboard-openai-47c55c2101ee8b2fe40d';

function makeBlackfrostModels(): ModelEntry[] {
  return [
    {
      label: '[Ascent Local] Dark-Frost-35B',
      provider: 'openai',
      model: 'Dark-Frost-35B-FP8',
      baseUrl: 'http://127.0.0.1:18081/v1',
      selfHosted: true,
      onboarded: true,
      group: 'ASUS Ascent Local',
      credRef: 'onboard-openai-local',
    },
    {
      label: '[Blackfrost API] DeepSeek-V4.1-Flash',
      provider: 'openai',
      model: 'DeepSeek-V4.1-Flash-1214-Derisked',
      baseUrl: BF_BASE,
      onboarded: true,
      group: 'Blackfrost API',
      credRef: BF_CRED,
    },
    {
      label: '[Blackfrost API] GLM-5.3-Red',
      provider: 'openai',
      model: 'glm-5.3-red',
      baseUrl: BF_BASE,
      onboarded: true,
      group: 'Blackfrost API',
      credRef: BF_CRED,
    },
  ];
}

test('collectSyncEndpoints groups onboarded API presets and skips local/manual/disabled/unsafe entries', () => {
  const models: ModelEntry[] = [
    ...makeBlackfrostModels(),
    // Manual preset on the same endpoint — must not create or join a managed group.
    { label: 'my-pinned-bf', provider: 'openai', model: 'PermaFrost', baseUrl: BF_BASE },
    // Disabled onboarded preset — skipped.
    { label: 'old-disabled', provider: 'openai', model: 'old', baseUrl: 'https://api.example.com/v1', onboarded: true, disabled: true },
    // autoModel single-model box — skipped (already probes on boot).
    { label: 'lan-auto', provider: 'openai', model: 'm', baseUrl: 'http://10.0.0.2:8000/v1', onboarded: true, autoModel: true },
    // GGUF preset — skipped.
    { label: 'local-gguf', provider: 'openai', model: 'x.gguf', gguf: '/tmp/x.gguf', onboarded: true },
    // Cloud metadata IP — rejected.
    { label: 'meta', provider: 'openai', model: 'm', baseUrl: 'http://169.254.169.254/v1', onboarded: true },
    // Plain HTTP on non-local host — rejected.
    { label: 'insecure-http', provider: 'openai', model: 'm', baseUrl: 'http://example.com/v1', onboarded: true },
  ];

  const all = collectSyncEndpoints(models);
  assert.equal(all.length, 2);
  const bf = all.find((e) => e.baseUrl === BF_BASE)!;
  assert.ok(bf);
  assert.equal(bf.entries.length, 2);
  assert.equal(bf.group, 'Blackfrost API');
  assert.equal(bf.labelPrefix, '[Blackfrost API] ');

  // Filter matches group name, host, URL, or preset label.
  assert.equal(collectSyncEndpoints(models, 'blackfrost').length, 1);
  assert.equal(collectSyncEndpoints(models, '127.0.0.1').length, 1);
  assert.equal(collectSyncEndpoints(models, 'no-such-provider').length, 0);
});

test('reconcileEndpointModels adds new models, removes retired ones, preserves prefix & manual presets, and repairs lastModel', () => {
  const models: ModelEntry[] = [
    ...makeBlackfrostModels(),
    // Hand-written preset for a model that is also returned by live /models:
    {
      label: 'Custom Cyber-Frost',
      provider: 'openai',
      model: 'Cyber-Frost-3.8',
      baseUrl: BF_BASE,
      group: 'Custom',
    },
  ];
  const [endpoint] = collectSyncEndpoints(models, 'blackfrost');
  assert.ok(endpoint);

  const res = reconcileEndpointModels(
    models,
    endpoint,
    ['DeepFreeze-1214-FP8', 'glm-5.3-red', 'GLM-5.4-DERISKED', 'Cyber-Frost-3.8'],
    '[Blackfrost API] DeepSeek-V4.1-Flash',
  );

  assert.equal(res.changed, true);
  assert.deepEqual(res.added, ['DeepFreeze-1214-FP8', 'GLM-5.4-DERISKED']);
  assert.deepEqual(res.removed, ['DeepSeek-V4.1-Flash-1214-Derisked']);

  // Existing label for surviving preset is preserved verbatim.
  assert.ok(res.models.some((m) => m.label === '[Blackfrost API] GLM-5.3-Red' && m.model === 'glm-5.3-red'));
  // Newly added presets inherit the endpoint's bracketed prefix, group, and credRef.
  const addedPreset = res.models.find((m) => m.model === 'GLM-5.4-DERISKED')!;
  assert.equal(addedPreset.label, '[Blackfrost API] GLM-5.4-DERISKED');
  assert.equal(addedPreset.group, 'Blackfrost API');
  assert.equal(addedPreset.credRef, BF_CRED);
  assert.equal(addedPreset.onboarded, true);

  // Manual preset for Cyber-Frost-3.8 survived untouched and was not duplicated.
  assert.equal(res.models.filter((m) => m.model === 'Cyber-Frost-3.8').length, 1);
  assert.equal(res.models.find((m) => m.model === 'Cyber-Frost-3.8')?.label, 'Custom Cyber-Frost');

  // Unrelated local preset survived untouched.
  assert.ok(res.models.some((m) => m.label === '[Ascent Local] Dark-Frost-35B'));

  // Retired lastModel recovered to the first active model in the synced endpoint.
  assert.equal(res.lastModel, '[Blackfrost API] DeepFreeze-1214-FP8');
});

test('syncModelCatalogs persists changes, skips writes when unchanged, and fails closed on errors', async () => {
  let stored: Record<string, unknown> = {
    models: makeBlackfrostModels(),
    lastModel: '[Blackfrost API] GLM-5.3-Red',
  };
  let saveCount = 0;

  // 1. Live sync updates Blackfrost models and writes once.
  const synced = await syncModelCatalogs({
    filter: 'blackfrost',
    loadGlobal: () => stored,
    saveGlobal: (patch) => {
      saveCount++;
      stored = { ...stored, ...patch };
    },
    resolveCredential: () => ({ ok: true, apiKey: 'bf-test-key', source: 'credRef' }),
    probe: async (opts) => {
      assert.equal(opts.apiKey, 'bf-test-key');
      assert.equal(opts.baseUrl, BF_BASE);
      return {
        ok: true,
        source: 'live',
        compatibility: 'openai',
        hosting: 'hosted',
        baseUrl: BF_BASE,
        models: ['DeepFreeze-1214-FP8', 'glm-5.3-red', 'GLM-5.4-DERISKED'],
      };
    },
  });

  assert.equal(synced.changed, true);
  assert.equal(saveCount, 1);
  assert.equal(synced.outcomes[0]?.status, 'synced');
  assert.equal(synced.lastModelUpdated, false);

  // 2. Re-running with the same live catalog is a no-op (no write).
  const unchanged = await syncModelCatalogs({
    filter: 'blackfrost',
    loadGlobal: () => stored,
    saveGlobal: () => {
      saveCount++;
    },
    resolveCredential: () => ({ ok: true, apiKey: 'bf-test-key', source: 'credRef' }),
    probe: async () => ({
      ok: true,
      source: 'live',
      compatibility: 'openai',
      hosting: 'hosted',
      baseUrl: BF_BASE,
      models: ['DeepFreeze-1214-FP8', 'glm-5.3-red', 'GLM-5.4-DERISKED'],
    }),
  });
  assert.equal(unchanged.changed, false);
  assert.equal(saveCount, 1);
  assert.equal(unchanged.outcomes[0]?.status, 'unchanged');

  // 3. Network failure / curated fallback / empty list NEVER wipes existing presets.
  for (const badResult of [
    { ok: false, source: 'none' as const, compatibility: 'openai' as const, hosting: 'unknown' as const, models: [], error: 'timeout' },
    { ok: true, source: 'curated' as const, compatibility: 'openai' as const, hosting: 'hosted' as const, models: ['fallback-only'] },
    { ok: true, source: 'live' as const, compatibility: 'openai' as const, hosting: 'hosted' as const, models: [] },
  ]) {
    const beforeCount = (stored.models as ModelEntry[]).length;
    const failed = await syncModelCatalogs({
      filter: 'blackfrost',
      loadGlobal: () => stored,
      saveGlobal: () => {
        saveCount++;
      },
      resolveCredential: () => ({ ok: true, apiKey: 'bf-test-key', source: 'credRef' }),
      probe: async () => badResult,
    });
    assert.equal(failed.changed, false);
    assert.equal(failed.outcomes[0]?.status, 'error');
    assert.equal(saveCount, 1);
    assert.equal((stored.models as ModelEntry[]).length, beforeCount);
  }
});

test('syncModelCatalogs skips remote endpoints under offline mode and rejects unsafe model IDs', async () => {
  assert.equal(isSafeSyncedModelId('GLM-5.4-DERISKED'), true);
  assert.equal(isSafeSyncedModelId('vendor/model-v1'), true);
  assert.equal(isSafeSyncedModelId('https://evil.example/model'), false);
  assert.equal(isSafeSyncedModelId('../etc/passwd'), false);
  assert.equal(isSafeSyncedModelId('bad\nmodel'), false);

  const probedUrls: string[] = [];
  const report = await syncModelCatalogs({
    offline: true,
    loadGlobal: () => ({ models: makeBlackfrostModels() }),
    saveGlobal: () => {},
    resolveCredential: () => ({ ok: true, apiKey: 'k', source: 'credRef' }),
    probe: async (opts) => {
      probedUrls.push(opts.baseUrl ?? '');
      return {
        ok: true,
        source: 'live',
        compatibility: 'openai',
        hosting: 'self-hosted',
        baseUrl: opts.baseUrl,
        models: ['Dark-Frost-35B-FP8'],
      };
    },
  });

  // Only the local 127.0.0.1 endpoint was probed; remote blackfrostai.com was skipped offline.
  assert.deepEqual(probedUrls, ['http://127.0.0.1:18081/v1']);
  const bfOutcome = report.outcomes.find((o) => o.baseUrl === BF_BASE);
  assert.equal(bfOutcome?.status, 'skipped');
  assert.match(bfOutcome?.error ?? '', /offline/i);
});

test('CLI `shadow model sync`, slash completion, project untrusted stripping, and privacy doctor integration', async (t) => {
  // 1. CLI `shadow model sync` prints summary and persists updates.
  store.saveGlobalConfig({ models: makeBlackfrostModels(), lastModel: '[Blackfrost API] GLM-5.3-Red' });
  const out: string[] = [];
  const err: string[] = [];
  const code = await runModelCommand(
    ['sync', 'blackfrost'],
    isolated.home,
    async () => {},
    (s) => out.push(s),
    (s) => err.push(s),
    {
      resolveCredential: () => ({ ok: true, apiKey: 'test-key', source: 'credRef' }),
      probe: async () => ({
        ok: true,
        source: 'live',
        compatibility: 'openai',
        hosting: 'hosted',
        baseUrl: BF_BASE,
        models: ['glm-5.3-red', 'GLM-5.4-DERISKED'],
      }),
    },
  );
  assert.equal(code, 0);
  assert.equal(err.length, 0);
  assert.match(out.join(''), /Blackfrost API: synced/);
  assert.match(out.join(''), /GLM-5\.4-DERISKED/);
  assert.ok(formatModelSyncLines({ outcomes: [], changed: false, models: [], lastModelUpdated: false }, 'nope')[0]?.includes('nope'));

  // 2. `/model` slash completion exposes `sync`.
  const ctx = {
    cfg: { provider: 'mock', model: 'm', models: [] } as never,
    workspaceRoot: isolated.home,
    sessions: [],
    turns: [],
    extraRoots: [],
  };
  assert.ok(resolveArgCompletions('/model', 'sy', ctx).some((c) => c.value === 'sync'));

  // 3. Untrusted project `shadow.config.json` cannot opt in to `autoSyncModels`.
  const projectDir = mkdtempSync(join(tmpdir(), 'shadow-untrusted-sync-'));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  writeFileSync(join(projectDir, 'shadow.config.json'), JSON.stringify({ autoSyncModels: true }), 'utf8');
  const loaded = loadConfig(projectDir, {});
  assert.equal(loaded.autoSyncModels, false, 'project shadow.config.json must not enable autoSyncModels');

  // 4. Privacy doctor accurately reports `Model catalog auto-sync` (default off, opt-in on, offline off).
  const env = { offline: false, credStore: 'vault' as const, keychainAvailable: true };
  const defaultReport = buildPrivacyReport({ provider: 'openai', baseUrl: BF_BASE }, env);
  const defaultRow = defaultReport.egress.find((e) => e.name === 'Model catalog auto-sync');
  assert.ok(defaultRow);
  assert.equal(defaultRow.active, false);

  const enabledReport = buildPrivacyReport({ provider: 'openai', baseUrl: BF_BASE, autoSyncModels: true }, env);
  const enabledRow = enabledReport.egress.find((e) => e.name === 'Model catalog auto-sync');
  assert.equal(enabledRow?.active, true);
  assert.ok(enabledReport.warnings.some((w) => w.includes('autoSyncModels')));

  const offlineReport = buildPrivacyReport(
    { provider: 'openai', baseUrl: BF_BASE, autoSyncModels: true },
    { ...env, offline: true },
  );
  assert.equal(offlineReport.egress.find((e) => e.name === 'Model catalog auto-sync')?.active, false);
});

test('preserves live presets beyond the 256-model cap and caps only new additions (Codex P1 #1)', async () => {
  const models: ModelEntry[] = [
    {
      label: 'My Pinned 260',
      provider: 'openai',
      model: 'model-260',
      baseUrl: BF_BASE,
      onboarded: true,
      group: 'Blackfrost API',
      credRef: BF_CRED,
      idleTimeoutMs: 42_000,
    },
  ];
  const liveCatalog = Array.from({ length: 270 }, (_, i) => `model-${i + 1}`);
  let saved: Record<string, unknown> = { models, lastModel: 'My Pinned 260' };

  const report = await syncModelCatalogs({
    filter: 'blackfrost',
    loadGlobal: () => saved,
    saveGlobal: (patch) => {
      saved = { ...saved, ...patch };
    },
    resolveCredential: () => ({ ok: true, apiKey: 'k', source: 'credRef' }),
    probe: async () => ({
      ok: true,
      source: 'live',
      compatibility: 'openai',
      hosting: 'hosted',
      baseUrl: BF_BASE,
      models: liveCatalog,
    }),
  });

  assert.equal(report.outcomes[0]?.status, 'synced');
  assert.deepEqual(report.outcomes[0]?.removed, []);
  assert.equal(report.lastModel, 'My Pinned 260');
  assert.equal(report.lastModelUpdated, false);
  const pinned = report.models.find((m) => m.model === 'model-260');
  assert.ok(pinned, 'existing preset at position 260 must be preserved');
  assert.equal(pinned?.label, 'My Pinned 260');
  assert.equal(pinned?.idleTimeoutMs, 42_000);
  // Total managed entries for the endpoint capped at 256 (1 surviving + 255 new).
  assert.equal(report.models.length, 256);
});

test('paginated /models responses via probeModelEndpoint skip destructive removals (Codex P1 #2)', async () => {
  const models = makeBlackfrostModels();
  let saved: Record<string, unknown> = { models, lastModel: '[Blackfrost API] GLM-5.3-Red' };

  // Page 1 advertises `has_more: true` and only lists one brand-new model — existing presets on
  // later pages must NOT be deleted.
  const pagedFetcher = async () =>
    new Response(
      JSON.stringify({
        object: 'list',
        data: [{ id: 'GLM-5.4-DERISKED' }],
        has_more: true,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const probed = await probeModelEndpoint({
    adapter: 'openai',
    baseUrl: BF_BASE,
    apiKey: 'k',
    fetcher: pagedFetcher,
  });
  assert.equal(probed.ok, true);
  assert.equal(probed.hasMore, true);

  const report = await syncModelCatalogs({
    filter: 'blackfrost',
    loadGlobal: () => saved,
    saveGlobal: (patch) => {
      saved = { ...saved, ...patch };
    },
    resolveCredential: () => ({ ok: true, apiKey: 'k', source: 'credRef' }),
    fetcher: pagedFetcher,
  });

  assert.equal(report.outcomes[0]?.status, 'synced');
  assert.equal(report.outcomes[0]?.partial, true);
  assert.deepEqual(report.outcomes[0]?.added, ['GLM-5.4-DERISKED']);
  assert.deepEqual(report.outcomes[0]?.removed, []);
  // Both pre-existing Blackfrost presets survive because the catalog is paginated.
  assert.ok(report.models.some((m) => m.model === 'DeepSeek-V4.1-Flash-1214-Derisked'));
  assert.ok(report.models.some((m) => m.model === 'glm-5.3-red'));
  assert.ok(report.models.some((m) => m.model === 'GLM-5.4-DERISKED'));
  assert.match(formatModelSyncLines(report).join('\n'), /partial catalog/);

  // HTTP Link header rel="next" also flags hasMore.
  const linkProbed = await probeModelEndpoint({
    adapter: 'openai',
    baseUrl: BF_BASE,
    apiKey: 'k',
    fetcher: async () =>
      new Response(JSON.stringify({ data: [{ id: 'm1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json', link: '<https://blackfrostai.com/api/v1/models?page=2>; rel="next"' },
      }),
  });
  assert.equal(linkProbed.hasMore, true);
});

test('does not recreate disabled onboarded presets as enabled duplicates (Codex P2 #3)', () => {
  const models: ModelEntry[] = [
    ...makeBlackfrostModels(),
    {
      label: '[Blackfrost API] Disabled-Model',
      provider: 'openai',
      model: 'Disabled-Model',
      baseUrl: BF_BASE,
      onboarded: true,
      disabled: true,
      group: 'Blackfrost API',
      credRef: BF_CRED,
    },
  ];
  const [endpoint] = collectSyncEndpoints(models, 'blackfrost');
  assert.ok(endpoint);

  const res = reconcileEndpointModels(
    models,
    endpoint,
    ['DeepSeek-V4.1-Flash-1214-Derisked', 'glm-5.3-red', 'Disabled-Model'],
    '[Blackfrost API] GLM-5.3-Red',
  );

  assert.equal(res.changed, false);
  assert.deepEqual(res.added, []);
  const matching = res.models.filter((m) => m.model === 'Disabled-Model');
  assert.equal(matching.length, 1);
  assert.equal(matching[0]?.disabled, true);
});

test('reserves surviving custom labels before naming additions earlier in catalog (Codex P2 #5)', () => {
  const models: ModelEntry[] = [
    {
      label: 'new',
      provider: 'openai',
      model: 'old',
      baseUrl: BF_BASE,
      onboarded: true,
      credRef: BF_CRED,
    },
  ];
  const [endpoint] = collectSyncEndpoints(models, 'blackfrost');
  assert.ok(endpoint);

  const res = reconcileEndpointModels(models, endpoint, ['new', 'old'], 'new');
  assert.equal(res.changed, true);
  const labels = res.models.map((m) => m.label.toLowerCase());
  assert.equal(new Set(labels).size, labels.length, 'all labels must remain unique');
  assert.equal(res.models.find((m) => m.model === 'old')?.label, 'new');
  assert.equal(res.models.find((m) => m.model === 'new')?.label, 'new (blackfrostai.com)');
});

test('repairs lastModel to an enabled manual survivor or clears it when no managed replacements exist (Codex P2 #6)', () => {
  const models: ModelEntry[] = [
    {
      label: '[Blackfrost API] Retired-One',
      provider: 'openai',
      model: 'Retired-One',
      baseUrl: BF_BASE,
      onboarded: true,
      group: 'Blackfrost API',
      credRef: BF_CRED,
    },
    {
      label: 'Manual Live Replacement',
      provider: 'openai',
      model: 'Live-Model',
      baseUrl: BF_BASE,
      group: 'Blackfrost API',
    },
  ];
  const [endpoint] = collectSyncEndpoints(models, 'blackfrost');
  assert.ok(endpoint);

  const res = reconcileEndpointModels(models, endpoint, ['Live-Model'], '[Blackfrost API] Retired-One');
  assert.equal(res.changed, true);
  assert.equal(res.lastModel, 'Manual Live Replacement');

  // When the only remaining preset on the endpoint is disabled, clear lastModel instead of dangling.
  const disabledOnly: ModelEntry[] = [
    models[0]!,
    { ...models[1]!, disabled: true },
  ];
  const [ep2] = collectSyncEndpoints(disabledOnly, 'blackfrost');
  assert.ok(ep2);
  const res2 = reconcileEndpointModels(disabledOnly, ep2, ['Live-Model'], '[Blackfrost API] Retired-One');
  assert.equal(res2.changed, true);
  assert.equal(res2.lastModel, undefined);
});

test('applyBootModelSync retargets recalled active preset when retired and preserves explicit overrides (Codex P2 #4)', () => {
  const baseCfg = loadConfig(isolated.home, {});
  const retiredEntry: ModelEntry = {
    label: '[Blackfrost API] Retired',
    provider: 'openai',
    model: 'Retired-Model',
    baseUrl: BF_BASE,
    onboarded: true,
    group: 'Blackfrost API',
    credRef: BF_CRED,
  };
  const replacementEntry: ModelEntry = {
    label: '[Blackfrost API] Fresh',
    provider: 'openai',
    model: 'Fresh-Model',
    baseUrl: BF_BASE,
    onboarded: true,
    group: 'Blackfrost API',
    credRef: BF_CRED,
  };
  const report = {
    outcomes: [
      {
        endpoint: 'Blackfrost API',
        group: 'Blackfrost API',
        provider: 'openai' as const,
        baseUrl: BF_BASE,
        status: 'synced' as const,
        added: ['Fresh-Model'],
        removed: ['Retired-Model'],
        total: 1,
      },
    ],
    changed: true,
    models: [replacementEntry],
    lastModel: '[Blackfrost API] Fresh',
    lastModelUpdated: true,
  };

  // Recalled session (lastPicked set): active cfg.model & lastPicked move to Fresh-Model.
  const recalledCfg = { ...baseCfg, provider: 'openai' as const, model: 'Retired-Model', baseUrl: BF_BASE, lastModel: retiredEntry.label };
  const appliedRecalled = applyBootModelSync(recalledCfg, retiredEntry, report);
  assert.equal(appliedRecalled.cfg.model, 'Fresh-Model');
  assert.equal(appliedRecalled.cfg.lastModel, '[Blackfrost API] Fresh');
  assert.equal(appliedRecalled.lastPicked?.label, '[Blackfrost API] Fresh');

  // Explicit CLI/env override (lastPicked undefined): active cfg.model stays pinned to explicit choice.
  const pinnedCfg = { ...baseCfg, provider: 'openai' as const, model: 'Explicit-CLI-Model', baseUrl: BF_BASE };
  const appliedPinned = applyBootModelSync(pinnedCfg, undefined, report);
  assert.equal(appliedPinned.cfg.model, 'Explicit-CLI-Model');
  assert.equal(appliedPinned.lastPicked, undefined);
  assert.equal(appliedPinned.cfg.models.length, 1);
});

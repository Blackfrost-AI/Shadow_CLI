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
  collectSyncEndpoints,
  formatModelSyncLines,
  isSafeSyncedModelId,
  reconcileEndpointModels,
  syncModelCatalogs,
} = await import('../src/config/modelSync.js');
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

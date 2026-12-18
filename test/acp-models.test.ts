import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpModelChoices, refreshAcpModels, safeModelText } from '../src/acp/modelCatalog.js';
import { ModelEntrySchema, type ModelEntry } from '../src/config.js';
import type { ProbeFetch } from '../src/onboard/probe.js';
import { createAcpServer } from '../src/acp/server.js';
import { createSessionRegistry } from '../src/web/registry.js';

function sandbox(t: TestContext) {
  const home = process.env.HOME;
  const root = mkdtempSync(join(tmpdir(), 'shadow-acp-catalog-'));
  process.env.HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}
const preset = (extra: Partial<ModelEntry> = {}) => ModelEntrySchema.parse({
  provider: 'openai', model: 'qwen/large', label: 'Studio Mac', baseUrl: 'https://custom.invalid/tenant/v1',
  ...extra,
});
const catalog = (...ids: string[]): ProbeFetch => async () =>
  new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 });

test('picker exposes only model and endpoint display labels, with a safe provider service name', () => {
  const presets = [
    preset({ apiKey: 'private-demo', authToken: 'private-demo', credRef: 'hidden-slot' }),
    preset({ label: 'Gateway', baseUrl: 'https://openrouter.ai/api/v1' }),
    preset({ label: 'Qwen Max', baseUrl: 'https://api.qwen.example.invalid/v1' }),
    preset({ label: 'Office', group: 'Research', baseUrl: 'http://127.0.0.1:8000/v1' }),
    preset({ label: 'Laptop', group: 'https://private.invalid', baseUrl: 'http://127.0.0.1:8000/v1' }),
    preset({ label: 'Hidden', disabled: true }),
    preset({ label: 'https://foo:private-demo@custom.invalid/v1', model: '/Users/private-demo/model.gguf' }),
  ];
  const options = acpModelChoices(presets).map(choice => choice.option);
  assert.equal(options.length, 6);
  assert.deepEqual(options[0], {
    name: 'qwen/large', value: 'Studio Mac',
    _meta: { shadowEndpoint: 'Studio Mac', shadowProvider: 'OpenAI-compatible' },
  });
  assert.deepEqual(options.map(o => o._meta.shadowProvider),
    ['OpenAI-compatible', 'OpenRouter', 'Qwen', 'Research', 'Local', 'OpenAI-compatible']);
  assert.doesNotMatch(JSON.stringify(options), /hidden-slot|private-demo|Users|invalid|tenant|https?:/);
  assert.notEqual(options[0]!.value, options[1]!.value);
  assert.equal(options[0]!.name, options[1]!.name);
  assert.ok(options.every(o => safeModelText(o.value) && safeModelText(o.name)));
});

test('specific refresh only GETs the saved catalog, persists model IDs privately, and binds variants to the route', async t => {
  const root = sandbox(t);
  const entry = preset({ apiKey: 'private-demo-credential', capabilities: { vision: true } });
  const second = preset({ label: 'Office', baseUrl: 'https://second.invalid/v1' });
  const presets = [entry, second];
  const options = { cached: true };
  const calls: { url: string; init: RequestInit }[] = [];
  assert.equal(acpModelChoices(presets, options).length, 2);
  const result = await refreshAcpModels(presets, entry.label, async (url, init) => {
    calls.push({ url, init });
    return catalog('qwen/large', 'qwen/small', 'qwen/small', 'qwen:4b', 'private-demo-credential',
      'https://hide.invalid', '/Users/private/model', 'bad?token=1')(url, init);
  });
  assert.deepEqual(result, { ok: true, count: 3 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://custom.invalid/tenant/v1/models');
  assert.equal(calls[0]?.init.method, 'GET');
  assert.equal(calls[0]?.init.redirect, 'error');
  assert.equal(calls[0]?.init.body, undefined);
  const dir = join(root, '.shadow', 'acp-models');
  const file = join(dir, readdirSync(dir)[0]!);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private|invalid|tenant|token|Studio/);
  const choices = acpModelChoices(presets, options);
  assert.equal(choices.length, 4);
  const route = choices.find(c => c.option.name === 'qwen/small')!;
  assert.match(route.option.value, /^shadow-model-[a-f0-9]{64}$/);
  assert.ok(safeModelText(route.option.value));
  assert.equal(route.entry.model, 'qwen/small');
  assert.equal(route.entry.baseUrl, entry.baseUrl);
  assert.equal(route.entry.apiKey, entry.apiKey);
  assert.equal(route.entry.capabilities, undefined);
  assert.deepEqual(route.option._meta, choices[0]?.option._meta);
  assert.equal(acpModelChoices([{ ...entry, baseUrl: second.baseUrl }], options).length, 1);
  assert.equal(acpModelChoices([{ ...entry, credRef: 'other' }], options).length, 1);
  await refreshAcpModels(presets, entry.label, catalog('qwen:4b', 'qwen/small'));
  await refreshAcpModels(presets, second.label, catalog('qwen/small'));
  const same = acpModelChoices(presets, options).filter(c => c.entry.model === 'qwen/small');
  assert.equal(same.find(c => c.entry.baseUrl === entry.baseUrl)?.option.value, route.option.value);
  assert.notEqual(same.find(c => c.entry.baseUrl === second.baseUrl)?.option.value, route.option.value);
});

test('each trusted endpoint gets picker space even with large catalogs, and unrelated observations are ignored', () => {
  const presets = [preset(), preset({ label: 'Second', baseUrl: 'https://second.invalid/v1' })];
  const observations = [...presets, preset({ baseUrl: 'https://untrusted.invalid/v1' })].map(entry => ({
    baseUrl: entry.baseUrl!, provider: entry.provider, readiness: 'ready' as const,
    observedAt: new Date().toISOString(), identity: entry.label, auth: 'none' as const,
    models: Array.from({ length: 300 }, (_, i) => ({ id: 'model-' + i })),
  }));
  const choices = acpModelChoices(presets, { observations });
  assert.equal(choices.length, 256);
  assert.equal(new Set(choices.map(choice => choice.option.value)).size, 256);
  assert.deepEqual(choices.slice(0, 2).map(c => c.option.value), ['Studio Mac', 'Second']);
  for (const entry of presets) {
    assert.equal(choices.filter(c => c.entry.baseUrl === entry.baseUrl).length, 128);
  }
});

test('unknown, unsafe and unsupported refresh targets skip discovery, unsuccessful responses stay private', async t => {
  sandbox(t);
  let requested = 0;
  const fail: ProbeFetch = async () => { requested++; throw new Error('https://private.invalid/private-key'); };
  for (const entry of [
    preset({ disabled: true }), preset({ connection: { kind: 'chatgpt', profileId: 'hidden' } }),
    preset({ gguf: '/private/model' }), preset({ baseUrl: 'https://x:private@host.invalid' }),
    preset({ baseUrl: 'http://outside.invalid' }), preset({ baseUrl: 'https://169.254.169.254/' }),
    preset({ baseUrl: 'https://example.invalid/?key=private' }),
  ]) assert.equal((await refreshAcpModels([entry], entry.label, fail)).ok, false);
  assert.equal((await refreshAcpModels([preset()], 'https://custom.invalid', fail)).ok, false);
  assert.equal((await refreshAcpModels([preset(), preset()], 'Studio Mac', fail)).ok, false);
  assert.equal(requested, 0);
  const result = await refreshAcpModels([preset()], 'Studio Mac', fail);
  assert.equal(result.ok, false);
  assert.ok(requested > 0);
  assert.doesNotMatch(JSON.stringify(result), /private|https:/);
});

test('an existing editor accepts a newly refreshed model but rejects arbitrary or ambiguous IDs', async t => {
  sandbox(t);
  const presets = [preset(), preset({ label: 'Secondary', baseUrl: 'https://second.invalid/v1' })];
  const reloadCatalog = () => acpModelChoices(presets, { cached: true });
  const registry = createSessionRegistry({
    builder: async () => { throw new Error('no agent should start'); }, runTurn: async () => {},
  });
  const server = createAcpServer({
    registry, catalog: reloadCatalog(), reloadCatalog, probe: true, version: 'test',
    bootConfig: { model: 'qwen/large', provider: 'openai', models: presets, baseUrl: presets[1]!.baseUrl },
    notify() {}, askPermission: async () => undefined,
  });
  t.after(() => server.close());
  const session = await server.handleRequest('session/new', {}) as {
    sessionId: string; configOptions: Array<{ currentValue: string; options: unknown[] }>;
  };
  assert.equal(session.configOptions[0]?.currentValue, 'Secondary');
  assert.equal(session.configOptions[0]?.options.length, 2);
  const select = (value: string) => server.handleRequest('session/set_config_option',
    { sessionId: session.sessionId, configId: 'model', value });
  await assert.rejects(select('qwen/large'), /ambiguous/);
  await assert.rejects(select('shadow-model-' + '0'.repeat(64)), /unknown/);
  await refreshAcpModels(presets, 'Secondary', catalog('qwen/small'));
  const route = reloadCatalog()[2]!;
  const changed = await select(route.option.value) as typeof session;
  assert.equal(changed.configOptions[0]?.currentValue, route.option.value);
  assert.deepEqual(changed.configOptions[0]?.options[2], route.option);
  assert.equal(registry.get(session.sessionId)?.model(), route.option.value);
  assert.equal(registry.get(session.sessionId)?.agent, null);
});

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { ProviderOptions } from '../src/provider/index.js';
import type { CompletionRequest } from '../src/provider/provider.js';
import type { ModelEntry } from '../src/config.js';
import { isolateHome, assertStoreIsolated } from './helpers/isolateHome.js';

const { home } = isolateHome('llama-thinking');
const store = await import('../src/state/globalStore.js');
assertStoreIsolated(store.GLOBAL_DIR, home);
const { discoverLocalThinking, createProvider } = await import('../src/provider/index.js');
const { buildOpenAIBody } = await import('../src/provider/openai.js');
const { loadConfig } = await import('../src/config.js');
const { createAgentSession } = await import('../src/agent/bootstrap.js');
const { ModelSwitcher } = await import('../src/app/modelSwitch.js');
const { INSTALL_DIR } = await import('../src/installDir.js');
const env = ['SHADOW_MODEL', 'SHADOW_WIRE_API', 'SHADOW_BASE_URL', 'SHADOW_PROVIDER', 'SHADOW_ALLOW_IMPORT', 'OPENAI_BASE_URL', 'OPENAI_API_KEY'];
const saved = new Map(env.map((key) => [key, process.env[key]]));
for (const key of env) delete process.env[key];
after(() => {
  for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  rmSync(home, { recursive: true, force: true });
});

const baseUrl = 'http://127.0.0.1:9931/v1';
const model = 'Qwen4-35B-A3B';
const local = (): ProviderOptions => ({ provider: 'openai', model, selfHosted: true, baseUrl });
const request: CompletionRequest = { model, effort: 'high', system: 'test', messages: [], tools: [], maxOutputTokens: 128 };
const props = { chat_template_caps: { reasoning_effort_levels: ['xhigh', 'medium', 'low', 'medium', 'unknown', 10] } };

test('llama.cpp router probes the selected model only and sends graded effort inside template kwargs', async (t) => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    if (String(url).includes('/props?')) return Response.json(props);
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const opts = { ...local(), model: 'owner/model + alias', apiKey: 'fixture-local', baseUrl: 'http://127.0.0.1:9931/router/v1/' };
  await discoverLocalThinking(opts);
  const client = createProvider(opts);
  for await (const event of client.send({ ...request, model: opts.model })) assert.notEqual(event.type, 'error');
  assert.equal(requests.length, 2);
  const url = new URL(requests[0]!.url);
  assert.equal(url.pathname, '/router/props');
  assert.equal(url.searchParams.get('model'), opts.model);
  assert.equal(url.searchParams.get('autoload'), 'false');
  assert.equal(requests[0]!.init.redirect, 'error');
  assert.equal(new Headers(requests[0]!.init.headers).get('authorization'), 'Bearer fixture-local');
  assert.deepEqual(client.selection?.effortScale, ['low', 'medium', 'xhigh']);
  const body = JSON.parse(String(requests[1]!.init.body));
  assert.equal(body.reasoning_effort, undefined);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: true, reasoning_effort: 'xhigh' });
});

test('operator overrides win, false uses none only when supported, and older templates only toggle thinking', async (t) => {
  let metadata: unknown = props;
  t.mock.method(globalThis, 'fetch', async () => Response.json(metadata));
  const body = async (capabilities?: ProviderOptions['capabilities']) => {
    const opts = { ...local(), capabilities };
    await discoverLocalThinking(opts);
    const output = buildOpenAIBody(request, model, false, opts);
    assert.equal(output.reasoning_effort, undefined, 'no top-level effort, even with a recognized family');
    return { kwargs: output.chat_template_kwargs, scale: opts.capabilities?.effortScale };
  };
  const preset = { effortScale: ['low', 'medium'] as Array<'low' | 'medium'>, vision: false };
  assert.deepEqual((await body(preset)).kwargs, { enable_thinking: true, reasoning_effort: 'medium' });
  assert.deepEqual(preset, { effortScale: ['low', 'medium'], vision: false });
  assert.deepEqual((await body({ chatTemplateEnableThinking: false })).kwargs, { enable_thinking: false });
  metadata = { chat_template_caps: { reasoning_effort_levels: ['none', 'high'] } };
  assert.deepEqual((await body({ chatTemplateEnableThinking: false })).kwargs, { enable_thinking: false, reasoning_effort: 'none' });
  metadata = { chat_template: '{% if enable_thinking %}think{% endif %}' };
  assert.deepEqual(await body(), { kwargs: { enable_thinking: true }, scale: ['medium'] });
  metadata = { chat_template_caps: { reasoning_effort_levels: [] } };
  assert.equal((await body()).kwargs, undefined);
});

test('no added remote or non-chat probes and no contract on failed or malformed metadata', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('invalid'));
  await discoverLocalThinking({ ...local(), baseUrl: 'https://remote.example.test/v1', selfHosted: true });
  await discoverLocalThinking({ ...local(), wire: 'responses' });
  await discoverLocalThinking({ ...local(), provider: 'anthropic' });
  await discoverLocalThinking(local(), { label: 'Other', provider: 'openai', model, vllm: 'other' });
  assert.equal(fetch.mock.callCount(), 0);
  const opts = local();
  await discoverLocalThinking(opts);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(opts, local());
});

test('startup, fallback and terminal switches resolve the selected template before updating policy', async (t) => {
  const controller = new AbortController();
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const target = new URL(url);
    if (target.pathname === '/v1/models') return Response.json({ data: [{ id: model, context_length: 8192 }] });
    const id = target.searchParams.get('model');
    if (target.pathname !== '/props' || !id) return new Response(null, { status: 404 });
    models.push(id);
    if (id === 'abort') controller.abort();
    if (id === 'toggle') return Response.json({ chat_template: 'enable_thinking' });
    return Response.json(props);
  });
  const entry: ModelEntry = { label: 'Local', provider: 'openai', baseUrl, model, apiKey: 'local-fixture' };
  const cfg = loadConfig(home, { provider: 'openai', baseUrl, model, models: [entry] });
  const session = await createAgentSession({ cfg, lastPicked: entry, flags: {}, cwd: home, workspaceRoot: home,
    additionalRoots: [], installDir: INSTALL_DIR, activeStyle: cfg.style, unrestricted: false,
    write: () => {}, fail(message) { throw new Error(message); }, launchLocalServer: async () => null });
  try {
    assert.deepEqual(session.provider.selection?.effortScale, ['low', 'medium', 'xhigh']);
    const original = { ...session.cfg };
    const policy = session.context.policy();
    await assert.rejects(session.activateModel({ ...entry, model: 'abort' }, controller.signal), { name: 'AbortError' });
    assert.deepEqual(session.cfg, original);
    assert.deepEqual(session.context.policy(), policy);
    const switched = await session.activateModel({ ...entry, model: 'toggle' });
    assert.deepEqual(switched.provider.selection?.effortScale, ['medium']);
    const switcher = new ModelSwitcher({ cfg: session.cfg, provider: session.provider, context: session.context,
      baseContextPolicy: policy, current: { provider: 'openai', model }, loop: null, isRunning: () => false, pushLine() {} });
    const next = await switcher.buildProvider({ ...entry, model: 'picker' });
    assert.ok(next.ok);
    assert.deepEqual(next.client.selection?.effortScale, ['low', 'medium', 'xhigh']);
    assert.deepEqual(models, [model, 'abort', 'toggle', 'picker']);
    assert.equal(entry.capabilities, undefined);
  } finally { session.bg.killAll(); session.wakeup.clear(); session.sessionLog.close(); }
});

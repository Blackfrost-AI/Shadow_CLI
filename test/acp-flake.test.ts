import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFlakeServer } from '../src/acp/flake.js';
import { acpModelChoices } from '../src/acp/modelCatalog.js';
import { ModelEntrySchema } from '../src/config.js';
import type { CompletionRequest, Provider } from '../src/provider/provider.js';

const preset = (label: string, extra = {}) => ModelEntrySchema.parse({
  label, model: 'same-wire-id', provider: 'openai', baseUrl: 'https://gateway.invalid/v1', ...extra,
});
const presets = [
  preset('A', { baseUrl: 'https://first.invalid/v1', apiKey: 'never-in-a-response' }),
  preset('B', { credRef: 'test-slot' }),
  preset('Disabled', { disabled: true }), preset('Launcher', { mlx: '/ignored' }),
  preset('Auto', { autoModel: true }), preset('Subscription', { connection: { kind: 'claude-code' } }),
];
const success: Provider['send'] = async function* () {
  yield { type: 'thinking', delta: 'internal' };
  yield { type: 'text', delta: 'Draft' };
  yield { type: 'text', delta: ' ready.' };
  yield { type: 'done', stopReason: 'end_turn' };
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-flake-'));
  const cwd = join(dir, 'project');
  const historyDirectory = join(dir, 'private');
  const db = join(historyDirectory, 'flake-history.sqlite');
  mkdirSync(cwd);
  const trust = new Set([cwd]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function connect(opts: { send?: Provider['send']; probe?: boolean; entries?: typeof presets } = {}) {
    const updates: unknown[] = [];
    const requests: CompletionRequest[] = [];
    const models: string[] = [];
    const server = createFlakeServer({
      version: 'test', probe: opts.probe, historyDirectory,
      catalog: acpModelChoices(opts.entries ?? presets),
      resolveRoot(root) {
        if (!trust.has(root)) throw new Error('untrusted');
        return root;
      },
      notify(method, params) {
        assert.equal(method, 'session/update');
        updates.push(params);
      },
      provider: async entry => {
        models.push(entry.label);
        return {
          name: 'stub', estimateTokens: () => 0,
          send(req) { requests.push(req); return (opts.send ?? success)(req); },
        };
      },
    });
    t.after(() => server.close());
    const rpc = server.handleRequest.bind(server);
    return {
      rpc, server, updates, requests, models,
      create: async () => (await rpc('session/new', { cwd, mcpServers: [] }) as { sessionId: string }).sessionId,
      set: (sessionId: string, modelId = 'B') => rpc('session/set_model', { sessionId, modelId }),
      send: (sessionId: string, text = 'Draft notes') => rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
      load: (sessionId: string, root = cwd) => rpc('session/load', { cwd: root, sessionId, mcpServers: [] }),
    };
  }
  return { dir, cwd, db, historyDirectory, trust, connect };
}

test('probe is initialize-only and lists the same static, sanitized options as live mode', async t => {
  const { connect, historyDirectory } = fixture(t);
  const probe = connect({ probe: true });
  const live = connect();
  const init = await probe.rpc('initialize', {}) as {
    agentCapabilities: { _meta: { shadowFlake: number; shadowFlakeModels: { value: string }[] } };
  };
  const meta = init.agentCapabilities._meta;
  assert.equal(meta.shadowFlake, 1);
  assert.deepEqual(meta.shadowFlakeModels.map(m => m.value), ['A', 'B']);
  assert.deepEqual(meta, (await live.rpc('initialize', {}) as typeof init).agentCapabilities._meta);
  assert.doesNotMatch(JSON.stringify(meta), /test-slot|never-in|invalid|baseUrl/);
  await assert.rejects(probe.create(), /initialize only/);
  await assert.rejects(probe.load('random'), /initialize only/);
  assert.equal(existsSync(historyDirectory), false);
  assert.deepEqual(probe.models, []);
});

test('only supplied text reaches the pinned route, and completed drafts replay in an isolated database', async t => {
  const { cwd, connect, db, trust, dir } = fixture(t);
  mkdirSync(join(cwd, '.shadow'));
  writeFileSync(join(cwd, '.shadow', 'config.json'), JSON.stringify({ systemPromptPath: 'NEVER_READ' }));
  writeFileSync(join(cwd, 'AGENTS.md'), 'UNRELATED_PROJECT_INSTRUCTIONS');
  const one = connect();
  const id = await one.create();
  assert.match(id, /^flake-/);
  await assert.rejects(one.send(id), /Select/);
  await assert.rejects(one.set(id, 'same-wire-id'), /Unknown model/);
  await one.set(id);
  const user = 'Changes\n\n* Add support for drafts';
  assert.deepEqual(await one.send(id, user), { stopReason: 'end_turn' });
  assert.deepEqual(one.models, ['B']);
  const request = one.requests[0]!;
  assert.equal(request.model, 'same-wire-id');
  assert.deepEqual(request.tools, []);
  assert.equal(request.toolChoice?.type, 'none');
  assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: user }] }]);
  assert.doesNotMatch(request.system, /NEVER_READ|UNRELATED_PROJECT|shadow-flake-/);
  assert.deepEqual(one.updates, [{ sessionId: id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Draft ready.' } } }]);
  await assert.rejects(one.set(id, 'A'), /pinned/);
  await one.server.close();
  assert.deepEqual(readdirSync(join(cwd, '.shadow')), ['config.json']);
  if (process.platform !== 'win32') assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(db).toString(), /test-slot|gateway.invalid|internal|never-in-a-response/);
  const two = connect();
  trust.add(dir);
  await assert.rejects(two.load(id, dir), /Unknown Flake/);
  await assert.rejects(two.load('deadbeef01234567'), /Invalid/);
  await assert.rejects(two.load('../../draft'), /Invalid/);
  assert.deepEqual(two.updates, []);
  const settings = await two.load(id) as { configOptions: { currentValue: string }[] };
  assert.equal(settings.configOptions[0]?.currentValue, 'B');
  assert.equal(two.updates.length, 2);
  await two.set(id);
  await two.send(id, 'Shorten it');
  assert.deepEqual(two.requests[0]!.messages.map(m => m.role), ['user', 'assistant', 'user']);
  const moved = connect({ entries: [preset('B', { baseUrl: 'https://moved.invalid/v1' })] });
  await assert.rejects(moved.load(id), /original Flake model/);
  assert.deepEqual(moved.updates, []);
});

test('rejects injected connectors, extra roots, untrusted workspaces, active tools and non-text prompts', async t => {
  const { cwd, connect, trust, db } = fixture(t);
  const editor = connect();
  for (const params of [{ cwd, mcpServers: [{}] }, { cwd, additionalDirectories: ['/'] }, { cwd: '/' }]) {
    await assert.rejects(editor.rpc('session/new', params));
  }
  const sessionId = await editor.create();
  await editor.set(sessionId);
  for (const method of ['session/list', '_shadow/work/control', 'session/set_mode', 'tools/call']) {
    await assert.rejects(editor.rpc(method, { sessionId, modeId: 'full', action: 'retry' }), /Unsupported/);
  }
  await assert.rejects(editor.rpc('session/prompt', { sessionId, prompt: [{ type: 'image' }] }), /text only/);
  trust.delete(cwd);
  await assert.rejects(editor.send(sessionId), /allowlisted/);
  assert.deepEqual(editor.requests, []);
  assert.equal(existsSync(db), false);
});

test('tool calls and incomplete or failed responses never dispatch, persist or expose partial text', async t => {
  const { connect, db } = fixture(t);
  for (const send of [
    async function* () {
      yield { type: 'text', delta: 'partial' };
      yield { type: 'tool_call', call: { id: '1', name: 'write_file', input: {} } };
    },
    async function* () { yield { type: 'error', message: 'private-provider-detail', code: 'test', recoverable: false }; },
    async function* () { yield { type: 'text', delta: 'partial' }; yield { type: 'done', stopReason: 'max_tokens' }; },
    async function* () { yield { type: 'text', delta: 'partial' }; },
  ] satisfies Provider['send'][]) {
    const editor = connect({ send });
    const id = await editor.create();
    await editor.set(id);
    await assert.rejects(editor.send(id), /complete text draft/);
    assert.equal(editor.requests.length, 1);
    assert.deepEqual(editor.updates, []);
    assert.equal(existsSync(db), false);
  }
});

test('cancel interrupts the outstanding request, overlapping turns are rejected and no draft is saved', async t => {
  const { connect, db } = fixture(t);
  const editor = connect({
    async *send({ signal }) {
      yield { type: 'text', delta: 'partial' };
      if (!signal!.aborted) await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
    },
  });
  const id = await editor.create();
  await editor.set(id);
  const result = editor.send(id);
  await assert.rejects(editor.send(id), /in progress/);
  editor.server.handleNotification('session/cancel', { sessionId: id });
  assert.deepEqual(await result, { stopReason: 'cancelled' });
  assert.deepEqual(editor.updates, []);
  assert.equal(existsSync(db), false);
});

test('stale editors cannot append to a draft continued elsewhere', async t => {
  const { connect } = fixture(t);
  const first = connect();
  const id = await first.create();
  await first.set(id);
  await first.send(id);
  const other = connect();
  await other.load(id);
  await first.send(id, 'Another edit');
  await assert.rejects(other.send(id, 'Stale edit'), /changed/);
  assert.equal(other.requests.length, 0);
});

test('redirected history store is refused before replay', { skip: process.platform === 'win32' }, async t => {
  const { connect, historyDirectory, db, dir } = fixture(t);
  mkdirSync(historyDirectory, { mode: 0o700 });
  symlinkSync(join(dir, 'unrelated'), db);
  await assert.rejects(connect().load('flake-00000000-0000-0000-0000-000000000000'), /unavailable/);
  assert.equal(existsSync(join(dir, 'unrelated')), false);
});

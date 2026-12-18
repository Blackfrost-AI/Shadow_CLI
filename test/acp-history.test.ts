import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { displayedUserRequest, findAcpSession, listAcpSessions, runWithAcpHistory } from '../src/acp/history.js';
import { createAcpServer } from '../src/acp/server.js';
import type { AgentSession } from '../src/agent/bootstrap.js';
import { Context } from '../src/agent/context.js';
import { ModelEntrySchema, type ModelEntry } from '../src/config.js';
import { resumeSession, trustLegacySession } from '../src/state/resume.js';
import { SessionLog } from '../src/state/session.js';
import { createSessionRegistry, type WebSession } from '../src/web/registry.js';

const contextOptions = { contextBudget: 10000, triggerRatio: 0.75, keepLastTurns: 2 };

function workspace(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'shadow-acp-history-')));
  const originalHome = process.env.HOME;
  const originalStore = process.env.SHADOW_SESSION_DIR;
  process.env.HOME = base;
  delete process.env.SHADOW_SESSION_DIR;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    if (originalStore === undefined) delete process.env.SHADOW_SESSION_DIR; else process.env.SHADOW_SESSION_DIR = originalStore;
    rmSync(base, { recursive: true, force: true });
  });
  const cwd = join(base, 'project');
  mkdirSync(cwd);
  return cwd;
}

function oldLog(cwd: string, text: string, verified = true) {
  const log = SessionLog.open(cwd);
  const ctx = new Context(contextOptions);
  ctx.append({ role: 'user', content: [{ type: 'text', text }] });
  ctx.append({ role: 'assistant', content: [{ type: 'text', text: 'first reply' }] });
  log.recordSnapshot(ctx, 0);
  log.close();
  if (verified) trustLegacySession(log.path);
  return log.path;
}

function client(cwd: string, probe = false) {
  const replay: string[] = [];
  const registry = createSessionRegistry({
    builder: async s => {
      const context = s.resumeSessionPath ? resumeSession(s.resumeSessionPath, contextOptions).context : new Context(contextOptions);
      const sessionLog = SessionLog.open(cwd);
      return {
        agent: {
          context, sessionLog, bg: { killAll() {} }, wakeup: { clear() {} }, cfg: {},
          activateModel: async (entry: ModelEntry) => ({
            provider: { name: entry.provider }, model: entry.model, capabilityTarget: { model: entry.model },
          }),
        } as unknown as AgentSession,
        mcp: [], jail: { workspaceRoot: cwd, additionalRoots: [] },
      };
    },
    runTurn: runWithAcpHistory(async (s, prompt) => {
      const { context, sessionLog } = s.agent!;
      sessionLog.recordEvent({ type: 'user', text: prompt });
      context.append({ role: 'user', content: [{ type: 'text', text: prompt }] });
      context.append({ role: 'assistant', content: [{ type: 'text', text: 'reply to ' + prompt }] });
      sessionLog.recordSnapshot(context, 0);
      sessionLog.close();
      // This fixture intentionally creates the pre-harness format.
      trustLegacySession(sessionLog.path);
      s.bus.emit({ type: 'stop', reason: 'end_turn', finalAnswer: '' });
    }),
  });
  const server = createAcpServer({
    registry, probe, version: 'test', initialMode: 'manual',
    bootConfig: {
      provider: 'mock', model: 'outdated',
      models: ['First', 'Second'].map(label => ModelEntrySchema.parse({ label, provider: 'mock', model: label.toLowerCase() })),
    },
    resolveJail: raw => {
      if (raw !== cwd || probe) throw new Error('unapproved project');
      return { workspaceRoot: cwd, additionalRoots: [] };
    },
    notify: (_, params) => {
      const data = params as { update?: { content?: { text?: string } } };
      if (data.update?.content?.text) replay.push(data.update.content.text);
    },
    askPermission: async () => undefined,
  });
  return {
    replay, registry,
    request: server.handleRequest.bind(server),
    load: (sessionId: string) => server.handleRequest('session/load', { cwd, sessionId, mcpServers: [] }),
    send: (sessionId: string, text: string) => server.handleRequest('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    close: () => server.close(),
  };
}

test('metadata probe can change a preview preset without a project, registry turn or history access', async t => {
  const cwd = workspace(t);
  const editor = client(cwd, true);
  const created = await editor.request('session/new', { cwd: '/', mcpServers: [] }) as { sessionId: string; modes: { currentModeId: string } };
  assert.equal(created.modes.currentModeId, 'manual');
  const changed = await editor.request('session/set_config_option', {
    sessionId: created.sessionId, configId: 'model', value: 'Second',
  }) as { configOptions: Array<{ currentValue: string; options: unknown[] }> };
  assert.equal(changed.configOptions[0]?.currentValue, 'Second');
  assert.equal(changed.configOptions[0]?.options.length, 2);
  assert.deepEqual(changed.configOptions[0]?.options[1], {
    name: 'second', value: 'Second', _meta: { shadowEndpoint: 'Second', shadowProvider: 'mock' },
  });
  await assert.rejects(editor.send(created.sessionId, 'hello'), /metadata-only/);
  await assert.rejects(editor.request('session/list', { cwd }), /metadata-only/);
  await assert.rejects(editor.load(created.sessionId), /metadata-only/);
  assert.equal(editor.registry.get(created.sessionId)?.agent, null);
  assert.equal(SessionLog.list(cwd).length, 0);
  await editor.close();
});

test('idle model switch activates the provider, stays local to this session and survives restart', async t => {
  const cwd = workspace(t);
  const editor = client(cwd);
  const id = (await editor.request('session/new', { cwd }) as { sessionId: string }).sessionId;
  const change = (value: string) => editor.request('session/set_config_option', { sessionId: id, configId: 'model', value });
  await change('First');
  await editor.send(id, 'initial context');
  await new Promise(resolve => setImmediate(resolve));
  const s = editor.registry.get(id)!;
  const initial = s.agent!;
  const pending = change('Second');
  await assert.rejects(change('First'), /between turns/);
  await pending;
  assert.equal(initial.wireModel, 'second');
  assert.equal(initial.activeModelEntry?.label, 'Second');
  assert.equal(s.model(), 'Second');
  assert.equal(listAcpSessions(cwd).sessions[0]?._meta?.modelId, 'Second');
  initial.activateModel = async () => { throw new Error('private provider detail'); };
  await assert.rejects(change('First'), /Could not activate/);
  assert.equal(s.model(), 'Second');
  assert.equal(initial.wireModel, 'second');
  await editor.close();
  const next = client(cwd);
  const resumed = await next.load(id) as { configOptions: Array<{ currentValue: string }> };
  assert.equal(resumed.configOptions[0]?.currentValue, 'Second');
  assert.deepEqual(next.replay, ['initial context', 'reply to initial context']);
  await next.close();
});

test('session/list paginates project metadata, labels unbound history and rejects foreign or partial IDs', async t => {
  const cwd = workspace(t);
  const paths = Array.from({ length: 51 }, (_, i) => oldLog(cwd, 'History item ' + i));
  const untrusted = oldLog(cwd, 'Unverified history', false);
  const id = SessionLog.sessionIdFromPath(paths[0]!);
  const foreign = join(cwd, 'other');
  mkdirSync(foreign);
  if (process.platform !== 'win32') symlinkSync(paths[0]!, join(SessionLog.sessionsDir(cwd), 'linked.jsonl'));
  const editor = client(cwd);
  const first = await editor.request('session/list', { cwd }) as ReturnType<typeof listAcpSessions>;
  assert.equal(first.sessions.length, 50);
  assert.ok(first.nextCursor);
  assert.ok(first.sessions.every(row => row.cwd === cwd && !row._meta && !!Date.parse(row.updatedAt)));
  const second = await editor.request('session/list', { cwd, cursor: first.nextCursor }) as ReturnType<typeof listAcpSessions>;
  assert.equal(second.sessions.length, 2);
  assert.equal(second.nextCursor, undefined);
  assert.equal(second.sessions[1]?._meta?.shadowTrustRequired, true);
  assert.equal(new Set([...first.sessions, ...second.sessions].map(row => row.sessionId)).size, 52);
  await assert.rejects(editor.load(SessionLog.sessionIdFromPath(untrusted)), /harness binding/);
  await assert.rejects(editor.request('session/list', { cwd: foreign }), /unapproved/);
  await assert.rejects(editor.request('session/list', { cwd, cursor: 'not-here' }), /cursor/);
  await assert.rejects(editor.load(id.slice(-10)), /unknown persisted/);
  await assert.rejects(editor.load(paths[0]!), /unknown persisted/);
  await assert.rejects(editor.load('linked'), /unknown persisted/);
  assert.equal(findAcpSession(foreign, id), undefined);
  assert.deepEqual(editor.replay, []);
  await editor.close();
});

for (const legacy of [true, false]) {
  test((legacy ? 'legacy CLI' : 'new ACP') + ' session keeps one ID and latest context through two editor restarts', async t => {
    const cwd = workspace(t);
    const path = legacy ? oldLog(cwd, 'first') : undefined;
    const original = path ? readFileSync(path) : undefined;
    const first = client(cwd);
    const id = path ? SessionLog.sessionIdFromPath(path)
      : (await first.request('session/new', { cwd }) as { sessionId: string }).sessionId;
    if (path) {
      await first.load(id);
      assert.deepEqual(first.replay, ['first', 'first reply']);
      assert.equal(SessionLog.list(cwd).length, 1);
    }
    const selected = await first.request('session/set_config_option', {
      sessionId: id, configId: 'model', value: 'Second',
    }) as { configOptions: Array<{ currentValue: string }> };
    assert.equal(selected.configOptions[0]?.currentValue, 'Second');
    await first.send(id, 'next');
    await first.close();
    const second = client(cwd);
    const head = await second.load(id) as { configOptions: Array<{ currentValue: string }> };
    assert.equal(head.configOptions[0]?.currentValue, 'Second');
    const expected = [...(legacy ? ['first', 'first reply'] : []), 'next', 'reply to next'];
    assert.deepEqual(second.replay, expected);
    await second.send(id, 'last');
    await second.close();
    const third = client(cwd);
    await third.load(id);
    assert.deepEqual(third.replay, [...expected, 'last', 'reply to last']);
    const sessions = listAcpSessions(cwd).sessions;
    assert.deepEqual(sessions.map(s => s.sessionId), [id]);
    assert.equal(sessions[0]?._meta?.modelId, 'Second');
    if (path) assert.deepEqual(readFileSync(path), original);
    await third.close();
  });
}

const desktopPrompt = (body: string) =>
  '<t3_code_instructions>\nDesktop instructions\n</t3_code_instructions>\n\n<user_request>\n' + body + '\n</user_request>';

test('history displays complete desktop requests only and preserves user-authored text verbatim', () => {
  const body = 'first line\n\n  second line\n</user_request>\nthird line';
  const envelope = desktopPrompt(body);
  assert.equal(displayedUserRequest(envelope), body);
  assert.equal(displayedUserRequest(envelope + '\n<runtime_info>test</runtime_info>'), body);
  assert.equal(displayedUserRequest(envelope + '\n\n<pull_request_linking>\nnotes\n</pull_request_linking>'), body);
  for (const raw of [body, '<user_request>\ntext\n</user_request>', 'Review this code\n' + envelope,
    envelope + '\nextra user text', envelope + '\n<runtime_info>unfinished', desktopPrompt('short').slice(0, -3)]) {
    assert.equal(displayedUserRequest(raw), raw);
  }
});

test('ACP replay hides editor instructions and recovers the title without changing stored context or assistant text', async t => {
  const cwd = workspace(t);
  const first = client(cwd);
  const id = (await first.request('session/new', { cwd }) as { sessionId: string }).sessionId;
  const body = 'Review my launch page\n\nKeep the existing layout.';
  const raw = desktopPrompt(body) + '\n<runtime_info>demo</runtime_info>\n\n<pull_request_linking>\nnotes\n</pull_request_linking>';
  await first.send(id, raw);
  await first.close();
  const saved = findAcpSession(cwd, id)!;
  const bytes = readFileSync(saved.path);
  assert.equal(listAcpSessions(cwd).sessions[0]?.title, 'Review my launch page');
  const second = client(cwd);
  await second.load(id);
  assert.deepEqual(second.replay, [body, 'reply to ' + raw]);
  assert.deepEqual(readFileSync(saved.path), bytes);
  assert.deepEqual(resumeSession(saved.path, contextOptions).context.messages()[0]?.content, [{ type: 'text', text: raw }]);
  await second.close();
  const literal = oldLog(cwd, raw);
  const plain = client(cwd);
  await plain.load(SessionLog.sessionIdFromPath(literal));
  assert.deepEqual(plain.replay, [raw, 'first reply']);
  await plain.close();
});

test('two editors cannot concurrently write a continuation or fork from its stale parent', async t => {
  const cwd = workspace(t);
  const original = oldLog(cwd, 'first');
  const fake = () => ({
    id: SessionLog.sessionIdFromPath(original), displayPath: cwd, resumeSessionPath: original,
    model: () => 'First', agent: { sessionLog: SessionLog.open(cwd), context: new Context(contextOptions) },
  }) as unknown as WebSession;
  const a = fake(), b = fake();
  const later = runWithAcpHistory(async () => { assert.fail('a second writer was admitted'); });
  const first = runWithAcpHistory(async () => {
    await assert.rejects(later(b, 'B'), /another editor/);
    a.agent!.sessionLog.recordSnapshot(a.agent!.context, 0);
    a.agent!.sessionLog.close();
  });
  await first(a, 'A');
  await assert.rejects(later(b, 'B'), /continued elsewhere/);
});

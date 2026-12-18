import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelEntry } from '../src/config.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import { isolateHome } from './helpers/isolateHome.js';

const { home } = isolateHome('model-settings');
const { loadConfig } = await import('../src/config.js');
const { AgentLoop } = await import('../src/agent/loop.js');
const { buildLoopDeps } = await import('../src/agent/loopDeps.js');
const { ToolRegistry } = await import('../src/tools/registry.js');
const { Context } = await import('../src/agent/context.js');
const { Budget } = await import('../src/agent/budget.js');
const { EventBus } = await import('../src/agent/events.js');
const { AutoApproveGate } = await import('../src/agent/approval.js');
const { createProvider } = await import('../src/provider/index.js');
const { buildOpenAIBody } = await import('../src/provider/openai.js');
const { resolveFallbackEntry } = await import('../src/provider/fallback.js');
const workspaceRoot = mkdtempSync(join(tmpdir(), 'model-selection-'));
test.after(() => {
  rmSync(workspaceRoot, { force: true, recursive: true });
  rmSync(home, { force: true, recursive: true });
});

const first: ModelEntry = {
  provider: 'openai', label: 'first', model: 'shared', baseUrl: 'http://127.0.0.1:7001/v1',
  temperature: 0, repetitionPenalty: 0.8, topP: 0.4, capabilities: { effortScale: ['low'] },
};
const second: ModelEntry = {
  provider: 'openai', label: 'second', model: 'shared', baseUrl: 'http://127.0.0.1:7002/v1',
  temperature: 1, repetitionPenalty: 1.1, presencePenalty: 0.5, capabilities: { effortScale: ['high', 'xhigh'] },
};
function adapter(entry: ModelEntry, model = entry.model) {
  return createProvider({
    provider: 'openai', model, baseUrl: entry.baseUrl, capabilities: entry.capabilities, wire: 'chat',
  }, entry);
}

function fixture(provider: Provider, model: string, models: ModelEntry[] = [first, second]) {
  const cfg = loadConfig(workspaceRoot, { provider: 'openai', model, baseUrl: provider.baseUrl });
  Object.assign(cfg, { models, effort: 'max', temperature: 0.7, topP: 0.9 });
  const context = new Context({ contextBudget: 120000, triggerRatio: 0.8, keepLastTurns: 4 });
  context.pinTask({ role: 'user', content: [{ type: 'text', text: 'hello' }] });
  return buildLoopDeps({
    cfg, provider, model, context, workspaceRoot, registry: new ToolRegistry(), bus: new EventBus(),
    gate: new AutoApproveGate(), signal: new AbortController().signal, system: 'test', streamShell: false,
    budget: new Budget({ maxIterations: 5 }, model, cfg.priceTable, Date.now()),
  });
}

test('duplicate IDs match only the selected endpoint, and detached overrides use global defaults', () => {
  const direct = {
    name: 'openai', baseUrl: second.baseUrl + '/',
    async *send() { yield { type: 'done', stopReason: 'end_turn' } as const; },
    estimateTokens: () => 1,
  };
  const selected = fixture(direct, 'shared');
  assert.equal(selected.temperature, 1);
  assert.equal(selected.repetitionPenalty, 1.1);
  assert.equal(selected.topP, 0.9);
  assert.deepEqual(selected.effortScale, ['high', 'xhigh']);
  direct.baseUrl = 'http://127.0.0.1:7003/v1';
  assert.equal(fixture(direct, 'shared').temperature, 0.7);
  const detached = createProvider({ provider: 'openai', baseUrl: first.baseUrl, model: first.model });
  assert.equal(fixture(detached, 'shared').temperature, 0.7);
});

test('preset settings follow a switch to an auto-discovered ID even when another entry shares it', async () => {
  const auto = { ...second, autoModel: true, model: 'auto', apiKey: 'fixture-only' };
  const destination = adapter(auto, 'shared');
  assert.ok(!JSON.stringify(destination.selection).includes('fixture-only'));
  const deps = fixture(adapter(first), 'shared', [first, auto]);
  assert.equal(deps.temperature, 0);
  const requests: CompletionRequest[] = [];
  destination.send = async function* (req) {
    requests.push(req);
    yield { type: 'text', delta: 'ok' };
    yield { type: 'done', stopReason: 'end_turn' };
  };
  const loop = new AgentLoop(deps, 'full');
  loop.setProvider(destination, 'shared');
  assert.equal((await loop.run()).stopReason, 'end_turn');
  const req = requests[0]!;
  const body = buildOpenAIBody(req, req.model, true, { selfHosted: true, capabilities: auto.capabilities });
  assert.equal(body.temperature, 1);
  assert.equal(body.top_p, 0.9);
  assert.equal(body.presence_penalty, 0.5);
  assert.equal(body.repetition_penalty, 1.1);
  assert.equal(body.reasoning_effort, 'xhigh');
  assert.match(req.systemVolatileSuffix!, /Operating effort: xhigh/);
  assert.equal(fixture(destination, 'shared', [first, auto]).temperature, 1);
});

for (const failure of ['frame', 'throw'] as const) {
  test(`first fallback request refreshes sampling and effort after ${failure}`, async () => {
    const primary = { ...first, model: 'auto', autoModel: true, fallback: 'second' };
    const source = adapter(primary, 'detected');
    const target = adapter(second);
    const deps = fixture(source, 'detected', [first, primary, second]);
    const requests: CompletionRequest[] = [];
    source.send = async function* (req): AsyncIterable<ProviderEvent> {
      requests.push(req);
      if (failure === 'throw') throw new Error('overloaded: busy');
      yield { type: 'error', code: 'overloaded', message: 'busy', recoverable: true };
    };
    target.send = async function* (req) {
      requests.push(req);
      yield { type: 'text', delta: 'done' };
      yield { type: 'done', stopReason: 'end_turn' };
    };
    deps.resolveFallback = async (entry) => {
      assert.equal(entry, second);
      return { provider: target, model: second.model };
    };
    assert.equal((await new AgentLoop(deps, 'full').run()).stopReason, 'end_turn');
    assert.deepEqual(requests.map((req) => [req.model, req.temperature, req.topP, req.effort]),
      [['detected', 0, 0.4, 'low'], ['shared', 1, 0.9, 'xhigh']]);
    assert.match(requests[1]!.systemVolatileSuffix!, /Operating effort: xhigh/);
    assert.doesNotMatch(requests[1]!.systemVolatileSuffix!, /Operating effort: low/);
  });
}

test('family effort applies without a declared scale and explicit local fallback never borrows another preset', () => {
  const family = adapter({ ...first, capabilities: undefined }, 'Dark-Frost-35B');
  assert.deepEqual(fixture(family, 'Dark-Frost-35B').effortScale, ['low', 'high', 'xhigh']);
  const cloud = { ...second, label: 'alternative', model: 'cloud' };
  const catalog = [{ ...first, fallback: 'alternative' }, second, cloud];
  assert.equal(resolveFallbackEntry('shared', catalog, 'alternative', {
    selfHosted: true, selection: adapter(second).selection,
  }), null);
  assert.equal(resolveFallbackEntry('shared', catalog, 'alternative', {
    selfHosted: true, selection: { label: 'second', fallback: 'missing' },
  }), null);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '../src/agent/context.js';
import { hydrateContext, serializeContext } from '../src/state/snapshot.js';
import { createProvider } from '../src/provider/index.js';
import { buildOpenAIBody, OpenAIProvider, type OpenAIBodyOptions } from '../src/provider/openai.js';
import { buildResponsesBody, ResponsesProvider } from '../src/provider/responses.js';
import {
  estimateTokensFromMessages,
  type CompletionRequest,
  type Message,
  type Provider,
  type ResponsesReasoningItem,
} from '../src/provider/provider.js';

const model = 'Qwen3-thinking';
const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });
const request = (messages: Message[], id = model): CompletionRequest =>
  ({ model: id, system: '', messages, tools: [], maxOutputTokens: 1024 });
const item = (id: string): ResponsesReasoningItem =>
  ({ id, type: 'reasoning', status: 'completed', summary: [], encrypted_content: id.repeat(150) });

// Synthetic history contains both transports' state so cross-wire overcounting is observable.
function step(id: string, text: string, source = model): Message {
  return {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'read_file', input: { path: id } }],
    providerReasoning: { model: source, field: 'reasoning_content', text },
    responsesReasoning: { model: source, items: [item(id), { ...item('pending'), status: 'in_progress' }] },
  };
}

function result(id: string): Message {
  return { role: 'user', content: [{ type: 'tool_result', toolCallId: id, ok: true, content: 'done' }] };
}

function chatFields(messages: Message[], opts: OpenAIBodyOptions, id = model): string[] {
  const body = buildOpenAIBody(request(messages, id), id, true, opts);
  return (body.messages as { reasoning_content?: string }[]).flatMap((m) => m.reasoning_content ?? []);
}

test('large discarded reasoning does not cause compaction on an otherwise short tool trajectory', async () => {
  const ctx = new Context({ contextBudget: 32_000, triggerRatio: 0.9, keepLastTurns: 12 });
  const opts = { model, selfHosted: true, reasoningRoundtrip: 'turn' as const };
  const chat = new OpenAIProvider(opts);
  const provider: Provider = {
    name: chat.name,
    estimateTokens: chat.estimateTokens.bind(chat),
    send() { throw new Error('no summary request expected'); },
  };
  ctx.pinTask(user('Work through the files.'));
  for (let i = 0; i < 8; i++) {
    const id = `step${i}`;
    const call = step(id, 'x'.repeat(51_000));
    delete call.responsesReasoning;
    ctx.append(call);
    ctx.append(result(id));
    assert.deepEqual(chatFields(ctx.messages(), opts), []);
    assert.ok(ctx.estimateTokens(provider) < 150);
    assert.equal(ctx.microcompact(provider), false);
    assert.equal(await ctx.maybeSummarize(provider, model), false);
  }
  assert.ok(estimateTokensFromMessages(ctx.messages()) > 100_000, 'the stored transcript still has all eight fields');
});

for (const mode of ['turn', 'last', 'none'] as const) {
  test(`Chat and Responses estimates match ${mode} replay across mixed tool results and human turns`, () => {
    const messages: Message[] = [
      user('previous task'), step('old', 'old reasoning'), result('old'),
      user('current task'), step('a', 'A'.repeat(800)), result('a'),
      { ...user('progress'), synthetic: true }, step('b', 'B'.repeat(1200)), result('b'),
      step('other', 'different model', 'other-model'), result('other'),
      { ...step('partial', 'incomplete'), interrupted: true }, result('partial'),
    ];
    messages[5]!.content.push({ type: 'text', text: 'background update' });
    messages[8]!.content.push({ type: 'image', mediaType: 'image/png', data: 'AAAA' });
    const selected = mode === 'turn' ? [4, 7] : mode === 'last' ? [7] : [];
    const opts = { model, selfHosted: true, reasoningRoundtrip: mode };
    const chat = new OpenAIProvider(opts);
    const responses = new ResponsesProvider(opts);
    const account = createProvider({
      provider: 'openai', model, connection: { kind: 'chatgpt', profileId: 'test' }, reasoningRoundtrip: mode,
    });
    const chatOnly = messages.map(({ role, content, providerReasoning }, i) =>
      ({ role, content, providerReasoning: selected.includes(i) ? providerReasoning : undefined }));
    const responsesOnly = messages.map(({ role, content, responsesReasoning }, i) =>
      ({ role, content, responsesReasoning: selected.includes(i) ? { model, items: [responsesReasoning!.items[0]!] } : undefined }));
    assert.deepEqual(chatFields(messages, opts), selected.map((i) => messages[i]!.providerReasoning!.text));
    const body = buildResponsesBody(request(messages), model, true, opts);
    const items = (body.input as ResponsesReasoningItem[]).filter((part) => part.type === 'reasoning');
    assert.deepEqual(items, selected.map((i) => messages[i]!.responsesReasoning!.items[0]));
    assert.equal(chat.estimateTokens(messages), estimateTokensFromMessages(chatOnly));
    assert.equal(responses.estimateTokens(messages), estimateTokensFromMessages(responsesOnly));
    assert.equal(account.estimateTokens(messages), estimateTokensFromMessages(responsesOnly));

    messages.push(user('next task'));
    const prior = mode === 'last' ? [7] : [];
    assert.deepEqual(chatFields(messages, opts), prior.map((i) => messages[i]!.providerReasoning!.text));
    const next = buildResponsesBody(request(messages), model, true, { ...opts, chatgptPlan: true });
    assert.deepEqual((next.input as ResponsesReasoningItem[]).filter((part) => part.type === 'reasoning'),
      prior.map((i) => messages[i]!.responsesReasoning!.items[0]));
    if (mode === 'none') assert.equal(next.include, undefined);
  });
}

test('last mode does not substitute older reasoning when the newest text fails the replay guard', () => {
  const messages = [user('task'), step('ok', 'healthy'), result('ok'), step('loop', 'let me just '.repeat(8)), result('loop')];
  const opts = { model, selfHosted: true, reasoningRoundtrip: 'last' as const };
  assert.deepEqual(chatFields(messages, opts), []);
  assert.equal(new OpenAIProvider(opts).estimateTokens(messages),
    estimateTokensFromMessages(messages.map(({ role, content }) => ({ role, content }))));
});

function failedResult(id: string): Message {
  return {
    role: 'user', synthetic: true,
    content: [{ type: 'tool_result', toolCallId: id, ok: false, content: 'repeated failing call (loop guard v2)' }],
  };
}

for (const mode of ['turn', 'last'] as const) {
  test(`loop guard resets optional ${mode} reasoning on the wire and in estimates, including after resume`, () => {
    const opts = { model, selfHosted: true, reasoningRoundtrip: mode };
    const provider = new OpenAIProvider(opts);
    const policy = { contextBudget: 32_000, triggerRatio: 0.9, keepLastTurns: 12 };
    const ctx = new Context(policy);
    ctx.pinTask(user('Investigate.'));
    ctx.append(step('first', 'first assumption'));
    ctx.append(failedResult('first'));
    assert.deepEqual(chatFields(ctx.messages(), opts), ['first assumption'], 'failure text alone never resets replay');
    ctx.append(step('retry', 'retry assumption'));
    ctx.append({ ...failedResult('retry'), loopGuard: true });
    const restored = hydrateContext(JSON.parse(JSON.stringify(serializeContext(ctx))), policy);
    for (const history of [ctx, restored]) {
      const messages = history.requestMessages();
      assert.equal(messages.at(-1)?.loopGuard, true);
      assert.equal(messages[1]?.providerReasoning?.text, 'first assumption', 'stored history stays intact');
      const visible = messages.map(({ role, content }) => ({ role, content }));
      assert.deepEqual(chatFields(messages, opts), []);
      assert.equal(history.estimateTokens(provider), estimateTokensFromMessages(visible));
      const wire = buildOpenAIBody(request(messages), model, true, opts);
      const tools = (wire.messages as { role: string; tool_call_id?: string }[]).filter((m) => m.role === 'tool');
      assert.deepEqual(tools.map((m) => m.tool_call_id), ['first', 'retry']);
      assert.ok(!JSON.stringify(wire).includes('loopGuard'), 'the marker stays local');

      const freshIndex = messages.length;
      history.append(step('new', 'fresh evidence'));
      history.append(result('new'));
      assert.deepEqual(chatFields(history.messages(), opts), ['fresh evidence']);
      const projected = history.messages().map(({ role, content, providerReasoning }, i) =>
        ({ role, content, providerReasoning: i === freshIndex ? providerReasoning : undefined }));
      assert.equal(history.estimateTokens(provider), estimateTokensFromMessages(projected));
    }
  });
}

test('loop guard leaves mandatory Chat Completions and opaque Responses state untouched', () => {
  const messages = [user('task'), step('required', 'required'), { ...failedResult('required'), loopGuard: true }];
  const opts = { model, capabilities: { preserveThinking: true }, reasoningRoundtrip: 'turn' as const };
  assert.deepEqual(chatFields(messages, opts), ['required']);
  const input = buildResponsesBody(request(messages), model, true, opts).input as ResponsesReasoningItem[];
  assert.deepEqual(input.filter((part) => part.type === 'reasoning'), [item('required')]);
  assert.ok(!JSON.stringify(input).includes('loopGuard'));
});

test('required reasoning contracts preserve long tool state exactly unless replay was disabled', () => {
  const profiles: [string, OpenAIBodyOptions][] = [
    ['kimi-k2-thinking', {}],
    ['qwen3.8-max', { dashScope: true }],
    ['custom', { capabilities: { preserveThinking: true } }],
    ['custom', { capabilities: { reasoningField: 'reasoning_content' } }],
  ];
  for (const [id, opts] of profiles) {
    const reasoning = 'x'.repeat(12_001);
    const call = step('tool', reasoning, id);
    delete call.responsesReasoning;
    const messages = [user('start'), call, result('tool')];
    const baseUrl = opts.dashScope ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : undefined;
    const provider = new OpenAIProvider({ model: id, baseUrl, capabilities: opts.capabilities });
    assert.deepEqual(chatFields(messages, opts, id), [reasoning]);
    assert.equal(provider.estimateTokens(messages), estimateTokensFromMessages(messages));
    assert.deepEqual(chatFields(messages, { ...opts, reasoningRoundtrip: 'none' }, id), []);
  }
});

test('same-provider fallback reselects reasoning by the live model before deciding to compact', async () => {
  const ctx = new Context({ contextBudget: 1000, triggerRatio: 0.9, keepLastTurns: 12 });
  ctx.pinTask(user('task'));
  ctx.append(step('source', 'x'.repeat(10_000)));
  ctx.append(result('source'));
  const chat = new OpenAIProvider({ model, selfHosted: true });
  const provider: Provider = {
    name: chat.name,
    estimateTokens: chat.estimateTokens.bind(chat),
    send() { throw new Error('no summary request expected'); },
  };
  assert.ok(ctx.estimateTokens(provider) > 1000);
  assert.equal(await ctx.maybeSummarize(provider, 'fallback'), false);
  assert.ok(ctx.estimateTokens(provider, 'fallback') < 100);
  assert.ok(ctx.estimateTokens(provider, model) > 1000);
});

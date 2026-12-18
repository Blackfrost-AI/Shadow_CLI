import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, test } from 'node:test';
import { isolateHome } from './helpers/isolateHome.js';
import type { ProviderEvent } from '../src/provider/provider.js';

const isolated = isolateHome('provider-terminal');
after(() => rmSync(isolated.home, { recursive: true, force: true }));
const { parseAnthropicSSE } = await import('../src/provider/anthropic.js');
const { eventsFromAnthropicMessage, eventsFromOpenAICompletion } =
  await import('../src/provider/nonStream.js');
const { parseOpenAISSE } = await import('../src/provider/openai.js');
const { eventsFromResponsesCompletion, parseResponsesSSE } =
  await import('../src/provider/responses.js');
const { streamLines, streamWithRetry } = await import('../src/provider/stream.js');
const { StreamLoopBreaker } = await import('../src/provider/streamLoopBreaker.js');

async function* frames(...objects: unknown[]): AsyncIterable<string> {
  for (const frame of objects) {
    yield 'data: ' + (frame === '[DONE]' ? frame : JSON.stringify(frame));
    yield '';
  }
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const all: ProviderEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

const call = { id: 'one', index: 0, function: { name: 'read_file', arguments: '{"path":"a"}' } };
const antCall = { type: 'tool_use', id: 'one', name: 'read_file', input: { path: 'a' } };
const responseCall = {
  type: 'function_call',
  call_id: 'one',
  name: 'read_file',
  arguments: '{"path":"a"}',
};
const chatFrame = (delta: unknown, finish_reason?: string) => ({
  choices: [{ delta, finish_reason }],
});

function assertIncomplete(events: ProviderEvent[]) {
  assert.ok(events.some((event) => event.type === 'error' && event.code.includes('incomplete')));
  assert.ok(!events.some((event) => event.type === 'tool_call'));
  assert.equal(events.filter((event) => event.type === 'usage').length, 1);
  assert.equal(events.filter((event) => event.type === 'done').length, 1);
}

test('Chat reports one tool start before thinking in the same frame, even without arguments', async () => {
  for (const args of [undefined, '', call.function.arguments]) {
    const start = { ...call, function: { name: call.function.name, arguments: args } };
    const events = await collect(
      parseOpenAISSE(
        frames(
          chatFrame({ reasoning_content: 'thinking', tool_calls: [start] }),
          chatFrame({
            tool_calls: [{ ...start, function: { name: call.function.name, arguments: '' } }],
          }),
          ...(args ? [] : [chatFrame({ tool_calls: [call] })]),
          chatFrame({}, 'tool_calls'),
        ),
      ),
    );
    assert.deepEqual(events[0], {
      type: 'tool_call_partial',
      id: call.id,
      name: call.function.name,
      jsonDelta: args ?? '',
    });
    assert.deepEqual(events[1], { type: 'thinking', delta: 'thinking' });
    assert.deepEqual(
      events.filter((e) => e.type === 'tool_call_partial').map((e) => e.jsonDelta),
      args ? [args] : ['', call.function.arguments],
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'tool_call').map((e) => e.call),
      [{ id: call.id, name: call.function.name, input: { path: 'a' } }],
    );
  }
});

test('Anthropic exposes an empty tool start immediately, with no duplicate empty preview', async () => {
  const events = await collect(
    parseAnthropicSSE(
      frames(
        { type: 'content_block_start', index: 0, content_block: { ...antCall, input: {} } },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'thinking_delta', thinking: 'thinking' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: call.function.arguments },
        },
        { type: 'message_stop' },
      ),
    ),
  );
  const start = { type: 'tool_call_partial', id: antCall.id, name: antCall.name, jsonDelta: '' };
  assert.deepEqual(events.slice(0, 3), [
    start,
    { type: 'thinking', delta: 'thinking' },
    { ...start, jsonDelta: call.function.arguments },
  ]);
  assert.equal(events.filter((e) => e.type === 'tool_call_partial').length, 2);
  assert.deepEqual(
    events.filter((e) => e.type === 'tool_call').map((e) => e.call),
    [{ id: antCall.id, name: antCall.name, input: antCall.input }],
  );
});

test('Chat marks visible text sharing a delta with thinking before the breaker can stop parsing', async () => {
  for (const delta of [
    { reasoning_content: 'thinking', content: 'answer' },
    { reasoning: 'thinking', content: 'answer' },
    { content: '<think>thinking</think>answer' },
  ]) {
    const events = await collect(parseOpenAISSE(frames(chatFrame(delta, 'stop'))));
    assert.deepEqual(events.slice(0, 2), [
      { type: 'thinking', delta: 'thinking', mixedOutput: true },
      { type: 'text', delta: 'answer' },
    ]);
  }
  const pure = await collect(
    parseOpenAISSE(
      frames(
        chatFrame({ content: '<think>thinking</think>' }),
        chatFrame({ content: 'answer' }, 'stop'),
      ),
    ),
  );
  assert.deepEqual(pure[0], { type: 'thinking', delta: 'thinking' });
});

test('a gateway returning plain Chat JSON cannot hide visible text or a tool behind thinking', async () => {
  for (const output of [{ content: 'answer' }, { tool_calls: [call] }]) {
    async function* body() {
      const message = { reasoning_content: 'thinking', ...output };
      yield JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] });
    }
    const events = await collect(parseOpenAISSE(body()));
    assert.deepEqual(events[0], { type: 'thinking', delta: 'thinking', mixedOutput: true });
    assert.equal(events.filter((e) => e.type === 'text' || e.type === 'tool_call').length, 1);
  }
});

test('a breaker on the first thinking event retains evidence of earlier tool starts and same-frame text', async (t) => {
  const thinking = 'x'.repeat(1024);
  const thought = {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'thinking_delta', thinking },
  };
  let body = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  for (const [parse, data, expected] of [
    [parseOpenAISSE, [chatFrame({ reasoning: thinking })], 'pure'],
    [parseOpenAISSE, [chatFrame({ reasoning: thinking, tool_calls: [{ index: 0 }] })], 'tool'],
    [parseOpenAISSE, [chatFrame({ content: `<think>${thinking}</think>answer` })], 'mixed'],
    [
      parseAnthropicSSE,
      [{ type: 'content_block_start', index: 0, content_block: antCall }, thought],
      'tool',
    ],
    [parseAnthropicSSE, [{ ...thought, delta: { ...thought.delta, text: 'answer' } }], 'mixed'],
  ] as const) {
    body = data.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('');
    const events = await collect(
      streamWithRetry({
        url: 'http://127.0.0.1:1/fixture',
        headers: {},
        body: {},
        parse,
      }),
    );
    assert.deepEqual(
      events.map((e) => e.type),
      expected === 'tool' ? ['tool_call_partial', 'error'] : ['error'],
    );
    const error = events.find((e) => e.type === 'error');
    assert.equal(error?.code, 'repetition_loop');
    assert.equal(error?.loopChannel, 'thinking');
    assert.equal(error?.recoverable, expected !== 'mixed');
  }
});

test('a bare EOF fails partial summaries on all three streaming adapters and retains visible text', async () => {
  const text = 'Partial summary';
  for (const events of [
    await collect(parseOpenAISSE(frames(chatFrame({ content: text })))),
    await collect(
      parseAnthropicSSE(
        frames({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        }),
      ),
    ),
    await collect(parseResponsesSSE(frames({ type: 'response.output_text.delta', delta: text }))),
  ]) {
    assertIncomplete(events);
    assert.equal(events.find((event) => event.type === 'text')?.delta, text);
  }
});

test('a bare EOF cannot promote pending or complete Chat calls', async () => {
  for (const args of ['', '{"path":', call.function.arguments]) {
    const tool_calls = [{ ...call, function: { ...call.function, arguments: args } }];
    const events = await collect(
      parseOpenAISSE(
        frames(chatFrame({ tool_calls, reasoning_content: 'partial' })),
        'fixture',
        true,
      ),
    );
    assertIncomplete(events);
    assert.ok(!events.some((event) => event.type === 'reasoning_block'));
  }
});

test('Chat accepts either a finish reason or a standalone sentinel and keeps final usage', async () => {
  for (const tail of [[chatFrame({}, 'tool_calls')], ['[DONE]']]) {
    const events = await collect(
      parseOpenAISSE(
        frames(chatFrame({ tool_calls: [call] }), ...tail, {
          choices: [],
          usage: { completion_tokens: 8 },
        }),
      ),
    );
    assert.equal(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.ok(!events.some((event) => event.type === 'error'));
    assert.equal(
      events.find((event) => event.type === 'usage')?.outputTokens,
      tail[0] === '[DONE]' ? 0 : 8,
    );
    assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'tool_use' });
  }
});

test('the sentinel finishes a Chat response even if the gateway holds the connection open', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('data: [DONE]\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const events = await collect(
    parseOpenAISSE(streamLines(body, undefined, AbortSignal.timeout(2000))),
  );
  assert.equal(cancelled, true);
  assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'end_turn' });
});

test('a Responses sentinel without a matching terminal response cannot authorize a tool', async () => {
  const events = await collect(
    parseResponsesSSE(
      frames({ type: 'response.output_item.done', output_index: 0, item: responseCall }, '[DONE]', {
        type: 'response.completed',
        response: { status: 'completed', output: [responseCall] },
      }),
    ),
  );
  assertIncomplete(events);
});

test('tool calls in plain JSON require a terminal reason or status', () => {
  for (const events of [
    [...eventsFromOpenAICompletion({ choices: [{ message: { tool_calls: [call] } }] })],
    [...eventsFromAnthropicMessage({ content: [antCall] })],
    [...eventsFromResponsesCompletion({ output: [responseCall] })],
  ]) {
    assert.ok(events.some((event) => event.type === 'error'));
    assert.ok(!events.some((event) => event.type === 'tool_call'));
  }
});

test('an explicit output cap takes precedence over tool_use across transports', async () => {
  const chat = { choices: [{ message: { tool_calls: [call] }, finish_reason: 'length' }] };
  const response = {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [responseCall],
  };
  async function* jsonBody() {
    yield JSON.stringify(chat);
  }
  for (const events of [
    [...eventsFromOpenAICompletion(chat)],
    await collect(parseOpenAISSE(jsonBody())),
    await collect(parseOpenAISSE(frames(chatFrame({ tool_calls: [call] }, 'length')))),
    [...eventsFromAnthropicMessage({ content: [antCall], stop_reason: 'max_tokens' })],
    [...eventsFromResponsesCompletion(response)],
    await collect(parseResponsesSSE(frames({ type: 'response.incomplete', response }))),
  ]) {
    assert.equal(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'max_tokens' });
  }
});

test('Chat allocates distinct fallback IDs even when both candidate IDs are already in use', async () => {
  const tool_calls = ['call_2', 'call_2_2', undefined].map((id, index) => ({ ...call, id, index }));
  for (const events of [
    [
      ...eventsFromOpenAICompletion({
        choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }],
      }),
    ],
    await collect(parseOpenAISSE(frames(chatFrame({ tool_calls }, 'tool_calls')))),
  ]) {
    const ids = events.filter((e) => e.type === 'tool_call').map((e) => e.call.id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3);
  }
});

test('the argument loop breaker tracks interleaved calls independently and releases completed calls', () => {
  const breaker = new StreamLoopBreaker();
  const delta = (id: string) =>
    breaker.observe({
      type: 'tool_call_partial',
      name: 'fixture',
      id,
      jsonDelta: '\\'.repeat(256),
    });
  assert.equal(delta('a'), null);
  assert.equal(delta('b'), null);
  breaker.observe({ type: 'tool_call', call: { id: 'b', name: 'fixture', input: {} } });
  assert.equal(delta('b'), null);
  assert.equal(delta('a')?.channel, 'tool_args');
});

test('an image payload retry reports a sanitized warning and can still succeed', async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    if (bodies.length === 1) {
      return Response.json(
        { error: { message: 'invalid image dimensions \x1b[31mBearer fixturesecret' } },
        { status: 400 },
      );
    }
    return new Response(
      'data: ' + JSON.stringify(chatFrame({ tool_calls: [call] }, 'tool_calls')) + '\n\n',
    );
  });
  const events = await collect(
    streamWithRetry({
      url: 'http://127.0.0.1:1/v1/chat/completions',
      headers: {},
      body: {
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }],
          },
        ],
      },
      parse: parseOpenAISSE,
    }),
  );
  assert.equal(bodies.length, 2);
  assert.doesNotMatch(bodies[1]!, /image_url|fixturesecret/);
  const notice = events.find((event) => event.type === 'notice');
  assert.equal(notice?.severity, 'warn');
  assert.match(notice!.body, /invalid image dimensions/);
  assert.doesNotMatch(notice!.body, /fixturesecret|\x1b/);
  assert.ok(!events.some((event) => event.type === 'error'));
  assert.equal(events.filter((event) => event.type === 'tool_call').length, 1);
  assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'tool_use' });
});

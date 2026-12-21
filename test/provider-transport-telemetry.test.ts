import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { isolateHome } from './helpers/isolateHome.js';
import type { CompletionRequest, ProviderEvent } from '../src/provider/provider.js';
import type {
  TransportTelemetryRecorder,
  TransportTelemetryResult,
} from '../src/safety/egress.js';

const isolated = isolateHome('provider-transport-telemetry');
const originalFetch = globalThis.fetch;
const servers = new Set<Server>();
const sockets = new Set<Socket>();

const {
  closeAgentsForTests,
  createTransportTelemetryRecorder,
  setEgressLogPathForTests,
  setOfflineMode,
  unknownTransportTelemetry,
} = await import('../src/safety/egress.js');
const {
  createProviderAttemptTelemetryRecorder,
  createProviderTransportTelemetryCapture,
  finalizeProviderAttemptTelemetry,
  isExactProviderTransportTelemetry,
  summarizeProviderTransportTelemetry,
} = await import('../src/provider/telemetry.js');
const { OpenAIProvider, parseOpenAISSE } = await import('../src/provider/openai.js');
const { AnthropicProvider } = await import('../src/provider/anthropic.js');
const { ResponsesProvider } = await import('../src/provider/responses.js');
const { fetchNonStreamResponse, streamWithRetry } = await import('../src/provider/stream.js');

setEgressLogPathForTests(join(isolated.home, 'egress.log'));
setOfflineMode(false);

afterEach(() => {
  globalThis.fetch = originalFetch;
  setOfflineMode(false);
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const server of servers) server.close();
  servers.clear();
});

after(async () => {
  await closeAgentsForTests();
  rmSync(isolated.home, { recursive: true, force: true });
});

interface Exchange {
  request: Buffer;
  response: Buffer;
}

async function rawServer(
  respond: (request: Buffer, attempt: number, socket: Socket) => Buffer | void,
): Promise<{ port: number; exchanges: Exchange[] }> {
  const exchanges: Exchange[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let received = Buffer.alloc(0);
    let answered = false;
    socket.on('data', (chunk: Buffer) => {
      if (answered) return;
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = Number(/content-length: (\d+)/i.exec(received.toString('latin1'))?.[1] ?? 0);
      if (received.length < headerEnd + 4 + length) return;
      answered = true;
      const request = received;
      const response = respond(request, exchanges.length, socket);
      if (response) {
        exchanges.push({ request, response });
        socket.end(response);
      } else {
        exchanges.push({ request, response: Buffer.alloc(0) });
      }
    });
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, exchanges };
}

function httpResponse(body: string, status = 200, headers: Record<string, string> = {}): Buffer {
  const head = [`HTTP/1.1 ${status} ${status === 200 ? 'OK' : 'Error'}`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '', '',
  ].join('\r\n');
  return Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(body)]);
}

const OPENAI_STREAM =
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n';

function request(model = 'test-model'): CompletionRequest {
  return {
    model,
    system: 'system',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    maxOutputTokens: 32,
  };
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const result: ProviderEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function exact(requestBytes: number, responseBytes: number): TransportTelemetryResult {
  return {
    requestBytes,
    responseBytes,
    complete: true,
    confidence: 'http1-socket-exact',
    limitation: '',
  };
}

test('OpenAI send captures exact HTTP/1.1 wire bytes against a raw socket oracle', async () => {
  const response = httpResponse(OPENAI_STREAM, 200, { 'Content-Type': 'text/event-stream' });
  const { port, exchanges } = await rawServer(() => response);
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new OpenAIProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}/v1` });

  const events = await collect(provider.send({ ...request(), transportTelemetry: capture }));
  const summary = await capture.settle();

  assert.ok(events.some((event) => event.type === 'text' && event.delta === 'ok'));
  assert.equal(exchanges.length, 1);
  assert.equal(summary.attempts.length, 1);
  const attempt = summary.attempts[0]!;
  assert.equal(attempt.complete, true, attempt.limitation);
  assert.equal(attempt.confidence, 'http1-socket-exact');
  assert.equal(attempt.requestBytes, exchanges[0]!.request.length);
  assert.equal(attempt.responseBytes, response.length);
  assert.equal(summary.allExact, true);
  assert.equal(summary.requestBytesLowerBound, exchanges[0]!.request.length);
  assert.equal(summary.responseBytesLowerBound, response.length);
  assert.equal(summary.totalBytesLowerBound, exchanges[0]!.request.length + response.length);
});

test('each retry gets a distinct recorder and exact per-attempt wire counts', async () => {
  const failure = httpResponse('{"error":{"message":"retry"}}', 500, { 'Retry-After': '0' });
  const success = httpResponse(OPENAI_STREAM, 200, { 'Content-Type': 'text/event-stream' });
  const responses = [failure, success];
  const { port, exchanges } = await rawServer((_request, attempt) => responses[attempt]!);
  const recorders: TransportTelemetryRecorder[] = [];
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 1_000,
    createRecorder: () => {
      const recorder = createTransportTelemetryRecorder();
      recorders.push(recorder);
      return recorder;
    },
  });

  const events = await collect(streamWithRetry({
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    headers: { 'content-type': 'application/json' },
    body: { model: 'test-model', messages: [], stream: true },
    parse: (lines) => parseOpenAISSE(lines, 'test-model'),
    transportTelemetry: capture,
    streamRetries: 2,
  }));
  const summary = await capture.settle();

  assert.ok(events.some((event) => event.type === 'text' && event.delta === 'ok'));
  assert.equal(recorders.length, 2);
  assert.notEqual(recorders[0], recorders[1]);
  assert.equal(summary.attempts.length, 2);
  assert.equal(exchanges.length, 2);
  for (let index = 0; index < 2; index++) {
    const attempt = summary.attempts[index]!;
    assert.equal(attempt.complete, true, attempt.limitation);
    assert.equal(attempt.confidence, 'http1-socket-exact');
    assert.equal(attempt.requestBytes, exchanges[index]!.request.length);
    assert.equal(attempt.responseBytes, responses[index]!.length);
  }
  assert.equal(summary.allExact, true);
});

test('non-stream fallback creates another recorder and preserves scripted unknown results', async () => {
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    if (fetches === 1) {
      return new Response('data: {"choices":[]}\n\n', { status: 200 });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 50 });
  const recorders: TransportTelemetryRecorder[] = [];
  const countingCapture = {
    createRecorder(): TransportTelemetryRecorder {
      const recorder = capture.createRecorder();
      recorders.push(recorder);
      return recorder;
    },
    settle: () => capture.settle(),
  };

  const events = await collect(streamWithRetry({
    url: 'http://203.0.113.1:9/v1/chat/completions',
    headers: {},
    body: { stream: true },
    parse: async function* (lines) {
      for await (const line of lines) {
        void line;
        throw new Error('scripted stream failure');
      }
      yield { type: 'done', stopReason: 'end_turn' } as ProviderEvent;
    },
    nonStreamBody: { stream: false },
    parseNonStream: function* () {
      yield { type: 'done', stopReason: 'end_turn' } as ProviderEvent;
    },
    transportTelemetry: countingCapture,
  }));
  const summary = await capture.settle();

  assert.equal(fetches, 2);
  assert.equal(recorders.length, 2);
  assert.notEqual(recorders[0], recorders[1]);
  assert.ok(events.some((event) => event.type === 'done'));
  assert.equal(summary.attempts.length, 2);
  assert.equal(summary.allExact, false);
  for (const attempt of summary.attempts) {
    assert.equal(attempt.complete, false);
    assert.equal(attempt.confidence, 'unknown');
    assert.equal(attempt.requestBytes, null);
    assert.equal(attempt.responseBytes, null);
  }
  assert.equal(summary.totalBytesLowerBound, 0);
});

test('real non-stream HTTP consumption produces an exact socket-oracle result', async () => {
  const response = httpResponse('{"ok":true}', 200, { 'Content-Type': 'application/json' });
  const { port, exchanges } = await rawServer(() => response);
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });

  const value = await fetchNonStreamResponse(
    `http://127.0.0.1:${port}/v1/chat/completions`,
    { 'content-type': 'application/json' },
    { stream: false },
    undefined,
    capture,
  );
  const summary = await capture.settle();

  assert.deepEqual(value, { ok: true });
  assert.equal(exchanges.length, 1);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, true, summary.attempts[0]!.limitation);
  assert.equal(summary.attempts[0]!.requestBytes, exchanges[0]!.request.length);
  assert.equal(summary.attempts[0]!.responseBytes, response.length);
});

test('early iterator cancellation finalizes the active real HTTP attempt as non-exact', async () => {
  const { port, exchanges } = await rawServer((_request, _attempt, socket) => {
    socket.write(
      'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 1000\r\n\r\n' + OPENAI_STREAM,
    );
  });
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new OpenAIProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}/v1` });
  const iterator = provider.send({ ...request(), transportTelemetry: capture })[Symbol.asyncIterator]();

  let sawText = false;
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value.type === 'text') {
      sawText = true;
      break;
    }
  }
  assert.equal(sawText, true);
  await iterator.return?.();
  const summary = await capture.settle();

  assert.equal(exchanges.length, 1);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.complete, false);
  assert.notEqual(summary.attempts[0]!.confidence, 'http1-socket-exact');
});

test('user abort finalizes the active real HTTP attempt without hanging settlement', async () => {
  const { port } = await rawServer((_request, _attempt, socket) => {
    socket.write(
      'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 1000\r\n\r\n' + OPENAI_STREAM,
    );
  });
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const controller = new AbortController();
  const provider = new OpenAIProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}/v1` });
  const iterator = provider.send({
    ...request(), signal: controller.signal, transportTelemetry: capture,
  })[Symbol.asyncIterator]();

  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value.type === 'text') break;
  }
  const pending = iterator.next();
  controller.abort();
  await pending;
  await iterator.return?.();
  const summary = await capture.settle();

  assert.equal(controller.signal.aborted, true);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.complete, false);
  assert.match(summary.attempts[0]!.limitation, /abort|incomplete|EOF|framing/i);
});

test('Anthropic count_tokens attaches one recorder and finalizes after JSON consumption', async () => {
  const response = httpResponse('{"input_tokens":7}', 200, { 'Content-Type': 'application/json' });
  const { port, exchanges } = await rawServer(() => response);
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new AnthropicProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}` });

  const tokens = await provider.countTokens({
    model: 'test-model',
    messages: request().messages,
    transportTelemetry: capture,
  });
  const summary = await capture.settle();

  assert.equal(tokens, 7);
  assert.equal(exchanges.length, 1);
  assert.match(exchanges[0]!.request.toString('latin1'), /\/v1\/messages\/count_tokens/);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, true, summary.attempts[0]!.limitation);
  assert.equal(summary.attempts[0]!.requestBytes, exchanges[0]!.request.length);
  assert.equal(summary.attempts[0]!.responseBytes, response.length);
});

test('Anthropic count_tokens error-body cancellation settles non-exact', async () => {
  const { port } = await rawServer((_request, _attempt, socket) => {
    socket.write('HTTP/1.1 500 Error\r\nContent-Length: 1000\r\n\r\npartial');
  });
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new AnthropicProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}` });

  const tokens = await provider.countTokens({
    model: 'test-model', messages: request().messages, transportTelemetry: capture,
  });
  const summary = await capture.settle();

  assert.ok(tokens > 0);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.complete, false);
});

test('Anthropic count_tokens abort settles its recorder and retains estimate fallback', async () => {
  const controller = new AbortController();
  const { port } = await rawServer(() => {
    setTimeout(() => controller.abort(), 10);
  });
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new AnthropicProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}` });

  const tokens = await provider.countTokens({
    model: 'test-model', messages: request().messages, signal: controller.signal, transportTelemetry: capture,
  });
  const summary = await capture.settle();

  assert.ok(tokens > 0);
  assert.equal(controller.signal.aborted, true);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.complete, false);
});

test('Responses plan parser-terminal cancellation remains non-exact', async () => {
  const body = 'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n';
  const response = httpResponse(body, 200, { 'Content-Type': 'text/event-stream' });
  const { port, exchanges } = await rawServer(() => response);
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new ResponsesProvider({ model: 'test-model', chatgptPlan: true });
  // The production constructor pins plan traffic to OpenAI. Move this instance to the raw
  // loopback oracle after construction to exercise the private sendPlan path with HTTP/1.1.
  (provider as unknown as { baseUrl: string }).baseUrl = `http://127.0.0.1:${port}/v1`;

  const iterator = provider.send({ ...request(), transportTelemetry: capture })[Symbol.asyncIterator]();
  const events: ProviderEvent[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value);
    if (events.length === 1) {
      // The first event follows the terminal frame. Let transport finalization run while the
      // consumer is paused; early-exit signaling must already have made the result non-exact.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const summary = await capture.settle();

  assert.ok(events.some((event) => event.type === 'done'));
  assert.equal(exchanges.length, 1);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.complete, false);
  assert.match(summary.attempts[0]!.limitation, /abort|incomplete|EOF|framing/i);
});

test('ordinary Responses parser-terminal exit signals unknown before a paused consumer resumes', async () => {
  const body = 'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n';
  const response = httpResponse(body, 200, { 'Content-Type': 'text/event-stream' });
  const { port, exchanges } = await rawServer(() => response);
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new ResponsesProvider({ model: 'test-model', baseUrl: `http://127.0.0.1:${port}/v1` });
  const iterator = provider.send({ ...request(), transportTelemetry: capture })[Symbol.asyncIterator]();
  const events: ProviderEvent[] = [];

  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value);
    if (events.length === 1) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const summary = await capture.settle();

  assert.ok(events.some((event) => event.type === 'done'));
  assert.equal(exchanges.length, 1);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.confidence, 'unknown');
  assert.match(summary.attempts[0]!.limitation, /parser stopped before transport EOF/);
});

test('Responses plan send can finalize exact telemetry after clean transport EOF', async () => {
  // No parser-terminal event: the adapter consumes through EOF, then reports the incomplete
  // Responses turn. Transport exactness is independent of that application-level parse error.
  const body = 'data: {"type":"response.output_text.delta","delta":"ok","item_id":"item","output_index":0,"content_index":0}\n\n';
  const response = httpResponse(body, 200, { 'Content-Type': 'text/event-stream' });
  const { port, exchanges } = await rawServer(() => response);
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 1_000 });
  const provider = new ResponsesProvider({ model: 'test-model', chatgptPlan: true });
  (provider as unknown as { baseUrl: string }).baseUrl = `http://127.0.0.1:${port}/v1`;

  const events = await collect(provider.send({ ...request(), transportTelemetry: capture }));
  const summary = await capture.settle();

  assert.ok(events.some((event) => event.type === 'error' && event.code === 'responses_stream_incomplete'));
  assert.ok(events.some((event) => event.type === 'done'));
  assert.equal(exchanges.length, 1);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.allExact, true, summary.attempts[0]!.limitation);
  assert.equal(summary.attempts[0]!.requestBytes, exchanges[0]!.request.length);
  assert.equal(summary.attempts[0]!.responseBytes, response.length);
});

test('timeout is explicit unknown, bounded, and first-result-wins over a late exact callback', async () => {
  let resolveDone!: (result: TransportTelemetryResult) => void;
  const done = new Promise<TransportTelemetryResult>((resolve) => { resolveDone = resolve; });
  let settled = false;
  const recorder: TransportTelemetryRecorder = {
    done,
    callback: (result) => {
      if (settled) return;
      settled = true;
      resolveDone(result);
    },
  };

  const started = Date.now();
  const timeout = await finalizeProviderAttemptTelemetry(recorder, 20);
  assert.ok(Date.now() - started < 500);
  assert.equal(timeout?.confidence, 'unknown');
  assert.equal(timeout?.requestBytes, null);
  assert.equal(timeout?.responseBytes, null);
  recorder.callback(exact(10, 20));
  assert.deepEqual(await done, timeout);

  const never: TransportTelemetryRecorder = {
    done: new Promise<TransportTelemetryResult>(() => {}),
    callback: () => {},
  };
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 20,
    createRecorder: () => never,
  });
  capture.createRecorder();
  const summary = await capture.settle();
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[0]!.confidence, 'unknown');
  assert.match(summary.attempts[0]!.limitation, /did not settle within 20ms/);
  assert.equal(summary.totalBytesLowerBound, 0);
});

test('capture timeout is shared with provider cleanup and repeated settlement is stable', async () => {
  let resolveDone!: (result: TransportTelemetryResult) => void;
  const done = new Promise<TransportTelemetryResult>((resolve) => { resolveDone = resolve; });
  let settled = false;
  const recorder: TransportTelemetryRecorder = {
    done,
    callback: (result) => {
      if (settled) return;
      settled = true;
      resolveDone(result);
    },
  };
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 600,
    createRecorder: () => recorder,
  });
  const registered = capture.createRecorder();

  // This is the provider cleanup call. It must use the capture's registered 600ms bound,
  // not independently impose the 250ms default before the host calls settle().
  const providerSettlement = finalizeProviderAttemptTelemetry(registered);
  setTimeout(() => recorder.callback(exact(10, 20)), 300);
  const result = await providerSettlement;
  assert.equal(result?.confidence, 'http1-socket-exact');
  assert.equal(result?.requestBytes, 10);
  assert.equal(result?.responseBytes, 20);

  const first = capture.settle();
  assert.equal(capture.settle(), first);
  const summary = await first;
  assert.equal(summary.allExact, true);
  assert.deepEqual(summary.attempts, [result]);
});

test('provider helper registers a throwing recorder factory as an explicit unknown capture attempt', async () => {
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 20,
    createRecorder: () => createTransportTelemetryRecorder(),
  });
  const exactRecorder = capture.createRecorder();
  exactRecorder.callback(exact(10, 20));
  capture.createRecorder = () => { throw new Error('forced recorder factory failure'); };

  const failed = createProviderAttemptTelemetryRecorder(capture);
  assert.ok(failed);
  assert.equal((await failed.done).confidence, 'unknown');
  const summary = await capture.settle();
  assert.equal(summary.attempts.length, 2, 'the failed factory attempt must not disappear');
  assert.equal(summary.allExact, false);
  assert.ok(summary.attempts.some((attempt) => attempt.confidence === 'unknown' && /forced recorder factory failure/.test(attempt.limitation)));
});

test('recorders created during or after settlement invalidate and join recomputed capture results', async () => {
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 20,
    createRecorder: () => createTransportTelemetryRecorder(),
  });
  const first = capture.createRecorder();
  const pending = capture.settle();
  const late = capture.createRecorder();
  first.callback(exact(10, 20));
  late.callback(exact(1, 2));

  const invalidated = await pending;
  assert.equal(invalidated.allExact, false);
  const recomputed = await capture.settle();
  assert.notEqual(recomputed, invalidated);
  assert.equal(recomputed.attempts.length, 2);
  assert.equal(recomputed.allExact, false);
  assert.ok(recomputed.attempts.every((attempt) => attempt.confidence === 'unknown'));

  const afterSettlement = capture.createRecorder();
  afterSettlement.callback(exact(3, 4));
  assert.equal(recomputed.allExact, false, 'a previously published summary must be invalidated too');
  const final = await capture.settle();
  assert.equal(final.attempts.length, 3);
  assert.equal(final.allExact, false);
});

test('undefined recorder results remain explicit unknown attempts', async () => {
  const first = createTransportTelemetryRecorder();
  const broken: TransportTelemetryRecorder = {
    callback: () => {},
    done: Promise.resolve(undefined as unknown as TransportTelemetryResult),
  };
  let creations = 0;
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 20,
    createRecorder: () => creations++ === 0 ? first : broken,
  });
  capture.createRecorder();
  capture.createRecorder();
  first.callback(exact(10, 20));

  const summary = await capture.settle();
  assert.equal(summary.attempts.length, 2, 'a broken result must not be filtered out');
  assert.equal(summary.allExact, false);
  assert.equal(summary.attempts[1]!.confidence, 'unknown');
  assert.equal(summary.attempts[1]!.requestBytes, null);
  assert.equal(summary.attempts[1]!.responseBytes, null);
});

test('empty invalidation reasons still downgrade exact results and byte bounds', async () => {
  const capture = createProviderTransportTelemetryCapture({
    timeoutMs: 20,
    createRecorder: () => createTransportTelemetryRecorder(),
  });
  const recorder = capture.createRecorder();
  recorder.callback(exact(10, 20));
  const summary = await capture.settle();
  assert.equal(summary.allExact, true);
  capture.invalidate('');
  assert.equal(summary.allExact, false);
  assert.equal(summary.totalBytesLowerBound, 0);
  assert.equal((await capture.settle()).allExact, false);
});

test('exact confidence with a nonempty limitation is never exact', () => {
  const contradictory = { ...exact(10, 20), limitation: 'truncated response' };
  assert.equal(isExactProviderTransportTelemetry(contradictory), false);
  const summary = summarizeProviderTransportTelemetry([contradictory]);
  assert.equal(summary.allExact, false);
});

test('summary exactness and lower bounds fail closed for partial, null, empty, and overflow', () => {
  const partial: TransportTelemetryResult = {
    requestBytes: 10,
    responseBytes: 20,
    complete: false,
    confidence: 'http1-socket-partial',
    limitation: 'partial',
  };
  const unknown = unknownTransportTelemetry('scripted');
  const summary = summarizeProviderTransportTelemetry([exact(1, 2), partial, unknown]);
  assert.equal(summary.allExact, false);
  assert.equal(isExactProviderTransportTelemetry(partial), false);
  assert.equal(isExactProviderTransportTelemetry(unknown), false);
  assert.equal(isExactProviderTransportTelemetry({ ...exact(1, 2), requestBytes: null }), false);
  assert.equal(summary.requestBytesLowerBound, 11);
  assert.equal(summary.responseBytesLowerBound, 22);
  assert.equal(summary.totalBytesLowerBound, 33);
  assert.equal(summarizeProviderTransportTelemetry([]).allExact, false);
  assert.equal(summarizeProviderTransportTelemetry([]).totalBytesLowerBound, 0);

  const overflow = summarizeProviderTransportTelemetry([
    exact(Number.MAX_SAFE_INTEGER, 0),
    exact(1, 0),
  ]);
  assert.equal(overflow.allExact, true);
  assert.equal(overflow.requestBytesLowerBound, null);
  assert.equal(overflow.totalBytesLowerBound, null);
});

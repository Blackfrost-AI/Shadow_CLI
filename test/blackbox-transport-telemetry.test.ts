import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeAgentsForTests,
  createTransportTelemetryRecorder,
  setEgressLogPathForTests,
  setOfflineMode,
  shadowFetch,
  unknownTransportTelemetry,
  type TransportTelemetryResult,
} from '../src/safety/egress.js';

const tmp = mkdtempSync(join(tmpdir(), 'shadow-transport-telemetry-'));
setEgressLogPathForTests(join(tmp, 'egress.log'));
const originalFetch = globalThis.fetch;
const servers = new Set<Server>();
const sockets = new Set<Socket>();

async function rawServer(onSocket: (socket: Socket) => void): Promise<number> {
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    onSocket(socket);
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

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
  rmSync(tmp, { recursive: true, force: true });
});

function options(recorder: ReturnType<typeof createTransportTelemetryRecorder>) {
  return { purpose: 'local-probe' as const, pinnedIps: ['127.0.0.1'] as string[], transportTelemetry: recorder };
}

async function terminal(recorder: ReturnType<typeof createTransportTelemetryRecorder>): Promise<TransportTelemetryResult> {
  return Promise.race([
    recorder.done,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('telemetry did not reach a terminal state')), 5_000);
      timer.unref();
    }),
  ]);
}

test('measures serialized HTTP/1.1 request and raw fixed-length response bytes against a socket oracle', async () => {
  let capturedRequest = Buffer.alloc(0);
  const rawResponse = Buffer.from(
    'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-Oracle: raw\r\n\r\nhello',
    'latin1',
  );
  const port = await rawServer((socket) => {
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = Number(/content-length: (\d+)/i.exec(received.toString('latin1'))?.[1] ?? 0);
      if (received.length < headerEnd + 4 + length) return;
      capturedRequest = received;
      socket.write(rawResponse.subarray(0, 19));
      setTimeout(() => socket.write(rawResponse.subarray(19)), 10);
    });
  });
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(
    `http://127.0.0.1:${port}/measure?q=1`,
    { method: 'POST', headers: { 'x-oracle': 'request', 'content-type': 'text/plain' }, body: 'héllo' },
    options(recorder),
  );
  assert.equal(await response.text(), 'hello');
  const result = await terminal(recorder);
  assert.ok(capturedRequest.length > 0);
  assert.equal(result.complete, true, result.limitation);
  assert.equal(result.confidence, 'http1-socket-exact');
  assert.equal(result.requestBytes, capturedRequest.length);
  assert.equal(result.responseBytes, rawResponse.length);
  assert.equal(result.limitation, '');
});

test('measures chunk framing and trailers for streamed request and response bodies', async () => {
  let capturedRequest = Buffer.alloc(0);
  const rawResponse = Buffer.from(
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: x-check\r\n\r\n' +
      '3\r\nabc\r\n2;extension=yes\r\nde\r\n0\r\nx-check: done\r\n\r\n',
    'latin1',
  );
  const port = await rawServer((socket) => {
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (!received.includes(Buffer.from('\r\n0\r\n\r\n'))) return;
      capturedRequest = received;
      socket.write(rawResponse.subarray(0, 47));
      setTimeout(() => socket.end(rawResponse.subarray(47)), 10);
    });
  });
  async function* body() {
    yield 'ab';
    yield 'cde';
  }
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(
    `http://127.0.0.1:${port}/chunked`,
    { method: 'POST', body: body(), duplex: 'half' } as unknown as RequestInit,
    options(recorder),
  );
  assert.equal(await response.text(), 'abcde');
  const result = await terminal(recorder);
  assert.ok(capturedRequest.includes(Buffer.from('transfer-encoding: chunked', 'latin1')));
  assert.equal(result.complete, true, result.limitation);
  assert.equal(result.confidence, 'http1-socket-exact');
  assert.equal(result.requestBytes, capturedRequest.length);
  assert.equal(result.responseBytes, rawResponse.length);
});

test('a global-fetch stub that ignores the dispatcher is unknown, never zero or estimated', async () => {
  globalThis.fetch = (async () => new Response('stubbed')) as typeof fetch;
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(
    'http://127.0.0.1:9/stub',
    {},
    options(recorder),
  );
  assert.equal(await response.text(), 'stubbed');
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'unknown');
  assert.equal(result.requestBytes, null);
  assert.equal(result.responseBytes, null);
  assert.match(result.limitation, /global fetch was replaced|without observable Undici dispatch/);
});

test('a truncated content-length response is partial and incomplete', async () => {
  const port = await rawServer((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nshort');
    });
  });
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(`http://127.0.0.1:${port}/truncated`, {}, options(recorder));
  await assert.rejects(response.text());
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'http1-socket-partial');
  assert.ok(result.responseBytes !== null && result.responseBytes > 0);
  assert.match(result.limitation, /incompletely|EOF|framing/);
});

test('bytes beyond the independently framed response poison exactness', async () => {
  const port = await rawServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabcEXTRA');
    });
  });
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(`http://127.0.0.1:${port}/extra`, {}, options(recorder));
  await response.text().catch(() => undefined);
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'http1-socket-partial');
  assert.match(result.limitation, /followed the framed|incompletely/);
});

test('aborting response-body consumption is incomplete and settles after fetch returned', async () => {
  const port = await rawServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial');
    });
  });
  const controller = new AbortController();
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(
    `http://127.0.0.1:${port}/abort`,
    { signal: controller.signal },
    options(recorder),
  );
  const reading = response.text();
  controller.abort();
  await assert.rejects(reading);
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'http1-socket-partial');
  assert.match(result.limitation, /aborted|incompletely/);
});

test('cancelling the Fetch response body marks telemetry incomplete through the internal controller', async () => {
  const port = await rawServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial');
    });
  });
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(`http://127.0.0.1:${port}/cancel`, {}, options(recorder));
  await response.body?.cancel();
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'http1-socket-partial');
  assert.match(result.limitation, /aborted|incompletely/);
});

test('a followed redirect cannot finalize after its first response hop', async () => {
  const port = await rawServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      const firstLine = chunk.toString('latin1').split('\r\n', 1)[0] ?? '';
      if (firstLine.includes('/start')) {
        socket.write('HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\n\r\n');
      } else if (firstLine.includes('/final')) {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
      }
    });
  });
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch(`http://127.0.0.1:${port}/start`, {}, options(recorder));
  assert.equal(await response.text(), 'ok');
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'http1-socket-partial');
  assert.match(result.limitation, /multiple dispatches|redirect/);
});

test('a delayed redirect-body teardown cannot settle or destroy the next hop', async () => {
  let notifySecondHop!: () => void;
  const secondHop = new Promise<void>((resolve) => {
    notifySecondHop = resolve;
  });
  const port = await rawServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      const firstLine = chunk.toString('latin1').split('\r\n', 1)[0] ?? '';
      if (firstLine.includes('/start')) {
        // Headers alone: Fetch retires this nonempty response internally when it follows.
        socket.write('HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 100\r\n\r\n');
      } else if (firstLine.includes('/final')) {
        notifySecondHop();
        setTimeout(() => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'), 40);
      }
    });
  });
  const recorder = createTransportTelemetryRecorder();
  let settled = false;
  void recorder.done.then(() => {
    settled = true;
  });
  const pending = shadowFetch(`http://127.0.0.1:${port}/start`, {}, options(recorder));
  await Promise.race([
    secondHop,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('second hop was not dispatched')), 2_000)),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, 'first-hop teardown settled done while hop two was pending');
  const response = await pending;
  assert.equal(await response.text(), 'ok');
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'unknown');
  assert.equal(result.requestBytes, null);
  assert.equal(result.responseBytes, null);
  assert.match(result.limitation, /multiple sockets|multiple dispatches|redirect/);
});

test('HTTPS and missing telemetry are explicitly unknown', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
  const recorder = createTransportTelemetryRecorder();
  const response = await shadowFetch('https://127.0.0.1:9/tls', {}, options(recorder));
  assert.equal(response.status, 204);
  const tls = await terminal(recorder);
  assert.equal(tls.complete, false);
  assert.equal(tls.confidence, 'unknown');
  assert.equal(tls.requestBytes, null);
  assert.equal(tls.responseBytes, null);
  assert.match(tls.limitation, /https:|TLS/);

  const missing = unknownTransportTelemetry();
  assert.deepEqual(missing, {
    requestBytes: null,
    responseBytes: null,
    complete: false,
    confidence: 'unknown',
    limitation: 'no transport telemetry was attached',
  });
});

test('a denial before dispatch still settles the recorder as unknown', async () => {
  setOfflineMode(true);
  const recorder = createTransportTelemetryRecorder();
  await assert.rejects(
    shadowFetch('http://example.com/blocked', {}, { purpose: 'provider', transportTelemetry: recorder }),
    /offline mode/,
  );
  const result = await terminal(recorder);
  assert.equal(result.complete, false);
  assert.equal(result.confidence, 'unknown');
  assert.equal(result.requestBytes, null);
  assert.equal(result.responseBytes, null);
  assert.match(result.limitation, /transport failed/);
});

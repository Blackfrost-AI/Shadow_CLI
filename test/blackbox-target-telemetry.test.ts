import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeAgentsForTests,
  setEgressLogPathForTests,
  shadowFetch,
  unknownTransportTelemetry,
  type TransportTelemetryRecorder,
  type TransportTelemetryResult,
} from '../src/safety/egress.js';
import type { CompletionRequest, Provider, ProviderEvent } from '../src/provider/provider.js';
import {
  createProviderAttemptTelemetryRecorder,
  createProviderTransportTelemetryCapture,
} from '../src/provider/telemetry.js';
import {
  BLACKBOX_VERSION,
  type BlackboxHttpInput,
  type EngagementSpec,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import { BlackboxHttpBroker, type BrokerDependencies } from '../src/security/blackbox/httpBroker.js';
import { BlackboxIdentitySessions, type BlackboxCredentialResolver } from '../src/security/blackbox/httpSession.js';
import { DurableBrokerResources } from '../src/security/blackbox/integration.js';
import { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import { BlackboxRunResources, type RootHandle } from '../src/security/blackbox/resources.js';
import type { ToolContext } from '../src/tools/types.js';
import type { BlackboxRuntimeOptions } from '../src/security/blackbox/runtime.js';
import { makeBlackboxFixture } from './blackbox-runtime.test.js';

const telemetryTmp = mkdtempSync(join(tmpdir(), 'blackbox-target-telemetry-'));
setEgressLogPathForTests(join(telemetryTmp, 'egress.log'));
after(async () => {
  await closeAgentsForTests();
  rmSync(telemetryTmp, { recursive: true, force: true });
});

/** Real cleartext HTTP/1.1 loopback transport with the production recorder contract. */
const realLoopbackFetch: NonNullable<BrokerDependencies['fetch']> = (url, init, signal, recorder) =>
  shadowFetch(url, { ...init, signal, redirect: 'manual' }, {
    purpose: 'http-probe', origin: 'user', ssrf: 'metadata',
    ...(recorder ? { transportTelemetry: recorder } : {}),
  });

async function rawLoopback(
  t: TestContext,
  onSocket: (socket: Socket) => void,
): Promise<string> {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    onSocket(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

interface Fixture {
  broker: BlackboxHttpBroker;
  input: BlackboxHttpInput;
  ctx: ToolContext;
  controller: AbortController;
  sessions: BlackboxIdentitySessions;
  resources: BlackboxRunResources;
  root: RootHandle;
}

function makeFixture(
  t: TestContext,
  options: {
    origin?: string;
    fetchImpl?: NonNullable<BrokerDependencies['fetch']>;
    maxBytes?: number;
    inflatedReservedUsage?: number;
    followRedirects?: boolean;
    maxRedirects?: number;
    resourceAdapter?: NonNullable<BrokerDependencies['resources']>;
    afterReserve?: () => void | Promise<void>;
    method?: 'GET' | 'POST';
    body?: string;
    templateHeaders?: Record<string, string>;
    credentialHandles?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    credentialResolver?: BlackboxCredentialResolver;
  } = {},
): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-target-telemetry-case-')));
  const operatorRoot = join(base, 'operator');
  const trustedEvidenceHeadPath = join(base, 'trusted', 'head.json');
  const origin = options.origin ?? 'http://target.test';
  const maxBytes = options.maxBytes ?? 10_000_000;
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const spec: EngagementSpec = policyStore.create({
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_target_telemetry',
    operatorRoot,
    targets: [{ origin, pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: [options.method ?? 'GET'],
    followRedirects: options.followRedirects ?? false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: options.maxRedirects ?? 0,
    maxRequests: 10,
    maxBytes,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 60,
    maxTokens: 1000,
    providerProfiles: ['host-only'],
    identities: [{ handle: 'identity_a', label: 'Identity A', origins: [origin], requestTemplateIds: ['get'] }],
    requestTemplates: [{
      id: 'get', method: options.method ?? 'GET', url: `${origin}/record`,
      headers: options.templateHeaders ?? {}, body: options.body, replayable: true,
    }],
    comparators: [],
    trustedEvidenceHeadPath,
  });
  const capability: RunCapability = policyStore.issueCapability({
    engagementId: spec.engagementId, maxDepth: 0, ttlMs: 60_000, now: Date.now(),
  });
  const sessions = new BlackboxIdentitySessions(capability, { credentialResolver: options.credentialResolver });
  sessions.provision(spec, options.credentialHandles ?? {});
  const evidence = new BlackboxEvidenceStore({
    operatorRoot,
    runId: capability.runId,
    engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    trustedHeadPath: trustedEvidenceHeadPath,
  });
  evidence.provisionKeys();
  const resources = new BlackboxRunResources(join(base, 'resources.sqlite'));
  t.after(() => {
    resources.close();
    rmSync(base, { recursive: true, force: true });
  });
  const root = resources.createRoot({
    runId: capability.runId,
    maxDepth: 0,
    allowDelegation: false,
    limits: {
      inputTokens: 1_000_000n,
      outputTokens: 1_000_000n,
      costMicros: 1_000_000_000n,
      requests: 10n,
      bytes: BigInt(maxBytes),
    },
  });
  const durable = new DurableBrokerResources(resources, root, { role: 'worker' });
  const brokerResources: NonNullable<BrokerDependencies['resources']> = options.inflatedReservedUsage === undefined
    ? durable
    : {
        async reserve(ctx, input) {
          const reserved = await durable.reserve(ctx, input);
          return { ...reserved, usage: { ...reserved.usage, bytes: options.inflatedReservedUsage! } };
        },
        settle: (operationId, outcome) => durable.settle(operationId, outcome),
        usage: () => durable.usage(),
      };
  const hookedResources: NonNullable<BrokerDependencies['resources']> = options.afterReserve ? {
    async reserve(ctx, input) {
      const reserved = await brokerResources.reserve(ctx, input);
      await options.afterReserve!();
      return reserved;
    },
    settle: (operationId, outcome) => brokerResources.settle(operationId, outcome),
    usage: () => brokerResources.usage(),
  } : brokerResources;
  const broker = new BlackboxHttpBroker({
    policyStore,
    sessions,
    evidence,
    resources: options.resourceAdapter ?? hookedResources,
    ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    hostBinding: { runId: capability.runId, role: 'worker', assertSessionsBound(): void {} },
  });
  const controller = new AbortController();
  const ctx = { workspaceRoot: base, signal: controller.signal, dryRun: false, log(): void {} } as ToolContext;
  return {
    broker,
    input: { capability, role: 'worker', identityHandle: 'identity_a', templateId: 'get' },
    ctx,
    controller,
    sessions,
    resources,
    root,
  };
}

test('real loopback exact socket counters settle the known request + response total without estimate double-counting', async (t) => {
  const rawResponse = Buffer.from(
    'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\nX-Oracle: raw\r\n\r\nhello',
    'latin1',
  );
  let capturedRequest = Buffer.alloc(0);
  const origin = await rawLoopback(t, (socket) => {
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (!received.includes(Buffer.from('\r\n\r\n'))) return;
      capturedRequest = received;
      socket.end(rawResponse);
    });
  });
  const f = makeFixture(t, { origin, fetchImpl: realLoopbackFetch });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.result.ok, true, JSON.stringify(call.data));
  assert.equal(call.data.bodyBytes, 5, 'evidence retains application bytes, not wire bytes');
  assert.ok(capturedRequest.length > 0);
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'known');
  assert.equal(snapshot.settled.bytes, BigInt(capturedRequest.length + rawResponse.length));
  assert.equal(snapshot.quarantineReason, null);
});

test('a real truncated loopback response settles partial socket bytes as unknown and quarantines', async (t) => {
  const origin = await rawLoopback(t, (socket) => {
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\nshort'));
  });
  const f = makeFixture(t, { origin, fetchImpl: realLoopbackFetch });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'response_read_failed');
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.ok(snapshot.settled.bytes > 0n);
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('legacy three-argument injection remains callable but missing telemetry never becomes known', async (t) => {
  let fetches = 0;
  // Deliberately no fourth parameter: this is the compatibility contract.
  const legacyFetch: NonNullable<BrokerDependencies['fetch']> = async (_url, _init, _signal) => {
    fetches++;
    return new Response('ok', { status: 200 });
  };
  const f = makeFixture(t, { fetchImpl: legacyFetch });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.result.ok, true, JSON.stringify(call.data));
  assert.equal(fetches, 1);
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('explicit unknown telemetry on fetch rejection is bounded, lower-bound, and quarantined', async (t) => {
  const started = Date.now();
  const f = makeFixture(t, {
    fetchImpl: async (_url, _init, _signal, recorder) => {
      // Test-only adapter: this is an explicit unknown result, not socket evidence.
      recorder?.callback(unknownTransportTelemetry('intentional test transport failure'));
      throw new Error('intentional test transport failure');
    },
  });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'transport_failed');
  assert.ok(Date.now() - started < 2_000, 'recorder finalization must not hang');
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('an oversized real loopback body retains a bounded preview and settles a lower bound', async (t) => {
  const bodyBytes = 2 * 1024 * 1024 + 100;
  const origin = await rawLoopback(t, (socket) => {
    socket.once('data', () => {
      socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${bodyBytes}\r\nContent-Type: application/octet-stream\r\n\r\n`);
      socket.write(Buffer.alloc(bodyBytes, 65));
    });
  });
  const f = makeFixture(t, { origin, fetchImpl: realLoopbackFetch });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'byte_limit');
  assert.equal(call.data.truncated, true);
  assert.ok(call.data.bodyBytes <= 2 * 1024 * 1024);
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.ok(snapshot.settled.bytes >= BigInt(2 * 1024 * 1024), 'received suffix/chunk bytes remain accounted');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('abort during a real unfinished loopback body cancels and finalizes without hanging', async (t) => {
  let markWritten!: () => void;
  const written = new Promise<void>((resolve) => { markWritten = resolve; });
  const origin = await rawLoopback(t, (socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial', () => markWritten());
    });
  });
  const f = makeFixture(t, { origin, fetchImpl: realLoopbackFetch });
  const started = Date.now();
  const pending = f.broker.request(f.input, f.ctx);
  await written;
  f.controller.abort();
  const call = await pending;
  assert.equal(call.data.denial?.code, 'cancelled');
  assert.ok(Date.now() - started < 2_000, 'abort and recorder finalization must be bounded');
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.requests, 1n);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('a reserved but pre-send denial settles exact zero and does not quarantine', async (t) => {
  let fetches = 0;
  const f = makeFixture(t, {
    maxBytes: 100,
    inflatedReservedUsage: 101,
    fetchImpl: async () => { fetches++; return new Response('unexpected'); },
  });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'byte_limit');
  assert.equal(call.data.socketAttempted, false);
  assert.equal(fetches, 0);
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.requests, 0n);
  assert.equal(snapshot.settled.bytes, 0n);
  assert.equal(snapshot.settled.byteConfidence, 'known');
  assert.equal(snapshot.quarantineReason, null);
});

test('redirect hops use distinct recorders and never combine their socket totals', async (t) => {
  const firstResponse = Buffer.from(
    'HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    'latin1',
  );
  const secondResponse = Buffer.from(
    'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\nX-Hop: second\r\n\r\nok',
    'latin1',
  );
  const captured = new Map<string, Buffer>();
  const origin = await rawLoopback(t, (socket) => {
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const path = /^GET (\S+) HTTP\/1\.1/.exec(received.subarray(0, headerEnd).toString('latin1'))?.[1];
      if (!path || captured.has(path)) return;
      captured.set(path, received);
      socket.end(path === '/record' ? firstResponse : secondResponse);
    });
  });
  const usage = { requests: 0, bytes: 0 };
  const settlements: Array<{ bytes: number; byteConfidence?: 'known' | 'unknown' }> = [];
  let operations = 0;
  // Test-only non-quarantining adapter: real durable quarantine would correctly
  // stop after the first non-exact 3xx hop, so this isolates per-hop attribution.
  const resourceAdapter: NonNullable<BrokerDependencies['resources']> = {
    async reserve(_ctx, input) {
      operations++;
      usage.requests++;
      usage.bytes += input.bytes;
      return { operationId: `redirect_${operations}`, usage: { ...usage } };
    },
    async settle(_operationId, outcome) {
      usage.bytes += outcome.bytes;
      settlements.push({ bytes: outcome.bytes, byteConfidence: outcome.byteConfidence });
    },
    usage: () => ({ ...usage }),
  };
  const recorders: TransportTelemetryRecorder[] = [];
  const f = makeFixture(t, {
    origin,
    followRedirects: true,
    maxRedirects: 1,
    resourceAdapter,
    fetchImpl: async (url, init, signal, recorder) => {
      assert(recorder);
      recorders.push(recorder);
      return realLoopbackFetch(url, init, signal, recorder);
    },
  });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.result.ok, true, JSON.stringify(call.data));
  assert.equal(call.data.finalStatus, 200);
  assert.equal(recorders.length, 2);
  assert.notEqual(recorders[0], recorders[1]);
  assert.equal(settlements.length, 2);
  assert.equal(settlements[0]!.byteConfidence, 'unknown', '3xx telemetry is intentionally non-exact');
  assert.equal(settlements[1]!.byteConfidence, 'known');
  const secondRequest = captured.get('/next');
  assert(secondRequest);
  assert.equal(
    settlements[1]!.bytes,
    secondRequest.length + secondResponse.length,
    'the second hop contains no first-hop request/response bytes',
  );
});

test('a reserved operation cancelled before fetch settles zero/known/none without quarantine', async (t) => {
  let markReserved!: () => void;
  let releaseReserve!: () => void;
  const reserved = new Promise<void>((resolve) => { markReserved = resolve; });
  const gate = new Promise<void>((resolve) => { releaseReserve = resolve; });
  let fetches = 0;
  const f = makeFixture(t, {
    afterReserve: async () => { markReserved(); await gate; },
    fetchImpl: async () => { fetches++; return new Response('unexpected'); },
  });
  const pending = f.broker.request(f.input, f.ctx);
  await reserved;
  f.controller.abort();
  releaseReserve();
  const call = await pending;
  assert.equal(call.data.denial?.code, 'cancelled');
  assert.equal(call.data.socketAttempted, false);
  assert.equal(fetches, 0);
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.requests, 0n);
  assert.equal(snapshot.settled.bytes, 0n);
  assert.equal(snapshot.settled.byteConfidence, 'known');
  assert.equal(snapshot.quarantineReason, null);
  assert.equal(snapshot.operations[0]?.remoteOutcome, 'none');
});

test('abort finalizes even when an injected body read never settles', async (t) => {
  let markFetch!: () => void;
  const fetching = new Promise<void>((resolve) => { markFetch = resolve; });
  const f = makeFixture(t, {
    fetchImpl: async () => {
      markFetch();
      // Test-only hostile stream: both pull and the recorder are left pending.
      return new Response(new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => undefined),
      }));
    },
  });
  const started = Date.now();
  const pending = f.broker.request(f.input, f.ctx);
  await fetching;
  f.controller.abort();
  const call = await pending;
  assert.equal(call.data.denial?.code, 'cancelled');
  assert.ok(Date.now() - started < 2_000, 'an ignored abort/read/recorder cannot hang settlement');
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('legacy omitted socket and confidence facts fail closed instead of proving zero/none', async (t) => {
  const f = makeFixture(t);
  const adapter = new DurableBrokerResources(f.resources, f.root);
  const reserved = await adapter.reserve(f.ctx, {
    kind: 'http-request', bytes: 1, templateId: 'get', identityHandle: 'identity_a',
  });
  await adapter.settle(reserved.operationId, { bytes: 0, status: 'denied' });
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.requests, 1n);
  assert.equal(snapshot.settled.bytes, 0n);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.operations[0]?.remoteOutcome, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('case-variant template and credential headers collide before resolution or fetch', async (t) => {
  let resolutions = 0;
  let cookieResolutions = 0;
  let fetches = 0;
  const credentialResolver: BlackboxCredentialResolver = {
    async resolve() { resolutions++; return Buffer.from('Bearer resolved'); },
  };
  const f = makeFixture(t, {
    templateHeaders: { authorization: 'Bearer template' },
    credentialHandles: { identity_a: { 'header:Authorization': `cred_${'2'.repeat(32)}` } },
    credentialResolver,
    fetchImpl: async () => { fetches++; return new Response('unexpected'); },
  });
  f.sessions.cookieHeader = async () => { cookieResolutions++; return ''; };
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.data.denial?.code, 'identity_session_denied');
  assert.equal(resolutions, 0);
  assert.equal(cookieResolutions, 0);
  assert.equal(fetches, 0);
});

test('an exact-name credential header deterministically replaces the template value', async (t) => {
  let resolutions = 0;
  let sentEntries: Array<[string, string]> = [];
  const credentialResolver: BlackboxCredentialResolver = {
    async resolve() { resolutions++; return Buffer.from('Bearer resolved'); },
  };
  const f = makeFixture(t, {
    templateHeaders: { Authorization: 'Bearer template' },
    credentialHandles: { identity_a: { 'header:Authorization': `cred_${'2'.repeat(32)}` } },
    credentialResolver,
    fetchImpl: async (_url, init) => {
      sentEntries = Object.entries(init.headers as Record<string, string>);
      return new Response('ok');
    },
  });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.result.ok, true, JSON.stringify(call.data));
  assert.equal(resolutions, 1);
  assert.deepEqual(sentEntries.filter(([name]) => name.toLowerCase() === 'authorization'), [
    ['Authorization', 'Bearer resolved'],
  ]);
});

test('an early POST response does not count an unproven request-body lower bound', async (t) => {
  const f = makeFixture(t, {
    method: 'POST',
    body: 'payload-not-proven-sent',
    fetchImpl: async (_url, _init, _signal, recorder) => {
      // Test-only partial adapter: no request counter was validated because the
      // simulated peer responded before the upload completed.
      recorder?.callback({
        requestBytes: null,
        responseBytes: null,
        complete: false,
        confidence: 'http1-socket-partial',
        limitation: 'intentional early-response test without socket attribution',
      });
      return new Response('early');
    },
  });
  const call = await f.broker.request(f.input, f.ctx);
  assert.equal(call.result.ok, true, JSON.stringify(call.data));
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.bytes, 5n, 'only the five received response bytes are a lower bound');
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('mixed legacy omissions cannot preserve known confidence or avoid quarantine', async (t) => {
  const outcomes = [
    { bytes: 0, status: 'denied', byteConfidence: 'known' },
    { bytes: 0, status: 'denied', socketAttempted: true },
  ] as const;
  for (const outcome of outcomes) {
    const f = makeFixture(t);
    const adapter = new DurableBrokerResources(f.resources, f.root);
    const reserved = await adapter.reserve(f.ctx, {
      kind: 'http-request', bytes: 1, templateId: 'get', identityHandle: 'identity_a',
    });
    await adapter.settle(reserved.operationId, outcome);
    const snapshot = f.resources.snapshot(f.root);
    assert.equal(snapshot.settled.requests, 1n);
    assert.equal(snapshot.settled.byteConfidence, 'unknown');
    assert.equal(snapshot.operations[0]?.remoteOutcome, 'unknown');
    assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
  }
});

test('abort finalizes when an injected fetch itself never settles', async (t) => {
  let markFetch!: () => void;
  const fetching = new Promise<void>((resolve) => { markFetch = resolve; });
  const f = makeFixture(t, {
    fetchImpl: () => {
      markFetch();
      // Test-only hostile transport: ignores both its signal and the recorder.
      return new Promise<Response>(() => undefined);
    },
  });
  const started = Date.now();
  const pending = f.broker.request(f.input, f.ctx);
  await fetching;
  f.controller.abort();
  const call = await pending;
  assert.equal(call.data.denial?.code, 'cancelled');
  assert.ok(Date.now() - started < 2_000, 'an ignoring fetch cannot hang abort settlement');
  const snapshot = f.resources.snapshot(f.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('capture invalidation downgrades an already exact settled result', async () => {
  let resolveResult!: (result: TransportTelemetryResult) => void;
  const done = new Promise<TransportTelemetryResult>((resolve) => { resolveResult = resolve; });
  const recorder: TransportTelemetryRecorder = {
    callback: (result) => resolveResult(result),
    done,
  };
  const capture = createProviderTransportTelemetryCapture({ timeoutMs: 20, createRecorder: () => recorder });
  capture.createRecorder();
  resolveResult({
    requestBytes: 10, responseBytes: 20, complete: true,
    confidence: 'http1-socket-exact', limitation: '',
  });
  const exact = await capture.settle();
  assert.equal(exact.allExact, true);

  capture.invalidate('iterator closure was not proven');
  const invalidated = await capture.settle();
  assert.equal(invalidated.allExact, false);
  assert.ok(invalidated.attempts.every((attempt) => attempt.confidence === 'unknown'));
});

test('hostile provider iterators finalize within the bound and quarantine capture actuals', async (t) => {
  for (const mode of ['hanging-next', 'rejecting-return', 'throwing-getter'] as const) {
    const client: Provider = {
      name: `hostile-${mode}`,
      allowAutomaticFallback: false,
      estimateTokens: () => 1,
      send: (request: CompletionRequest) => {
        const recorder = request.transportTelemetry?.createRecorder();
        // Test-only exact result: closure uncertainty must override it.
        recorder?.callback({
          requestBytes: 10, responseBytes: 20, complete: true,
          confidence: 'http1-socket-exact', limitation: '',
        });
        let calls = 0;
        const iterator: AsyncIterator<ProviderEvent> = {
          next: () => {
            calls++;
            if (mode === 'hanging-next') {
              return calls === 1
                ? Promise.resolve({ done: false, value: { type: 'text', delta: 'partial' } })
                : new Promise(() => undefined);
            }
            if (calls === 1) {
              return Promise.resolve({
                done: false,
                value: { type: 'error', recoverable: false, code: 'forced_stop', message: 'stop for close test' },
              });
            }
            return Promise.reject(new Error('next failed to force early close'));
          },
          return: () => mode === 'rejecting-return'
            ? Promise.reject(new Error('close failed'))
            : new Promise(() => undefined),
        };
        if (mode === 'throwing-getter') {
          Object.defineProperty(iterator, 'return', {
            configurable: true,
            get(): never { throw new Error('return getter failed'); },
          });
        }
        return { [Symbol.asyncIterator]: () => iterator };
      },
    };
    const fixture = await makeBlackboxFixture({
      configure: (options) => {
        const resolveProfile = options.resolveProfile;
        return {
          ...options,
          captureProviderTransportTelemetry: true,
          resolveProfile: async (reference, role) => {
            const profile = await resolveProfile(reference, role);
            return role === 'thinker' ? { ...profile, client } : profile;
          },
        };
      },
    });
    t.after(fixture.close);
    const started = Date.now();
    const stage = fixture.runtime.runStage('thinker', 0, { task: 'host task' }).catch(() => undefined);
    if (mode === 'hanging-next') {
      // Model a provider whose pending next() ignores abort and whose async
      // generator return() remains queued behind it. The close bound must win.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const attempts = (fixture.runtime as unknown as { activeAttempts: Map<string, AbortController> }).activeAttempts;
      for (const attempt of attempts.values()) attempt.abort();
    }
    await stage;
    assert.ok(Date.now() - started < 4_000, `${mode} cannot hang runtime finalization`);
    const runtimeOptions = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options;
    const snapshot = fixture.resources.snapshot(runtimeOptions.root);
    assert.equal(snapshot.settled.byteConfidence, 'unknown', mode);
    assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown', mode);
  }
});

test('recorder creation failures and post-settlement attempts quarantine durable provider actuals', async (t) => {
  for (const mode of ['factory-failure', 'late-recorder', 'undefined-result', 'contradictory-exact'] as const) {
    const fixture = await makeBlackboxFixture({
      configure: (options) => {
        const resolveProfile = options.resolveProfile;
        return {
          ...options,
          captureProviderTransportTelemetry: true,
          resolveProfile: async (reference, role) => {
            const profile = await resolveProfile(reference, role);
            if (role !== 'thinker') return profile;
            return {
              ...profile,
              client: {
                name: profile.client.name,
                allowAutomaticFallback: false,
                estimateTokens: (messages, model) => profile.client.estimateTokens(messages, model),
                async *send(request) {
                  const capture = request.transportTelemetry as ReturnType<typeof createProviderTransportTelemetryCapture> | undefined;
                  assert.ok(capture);
                  const first = capture.createRecorder();
                  first.callback({
                    requestBytes: 10, responseBytes: 20, complete: true,
                    confidence: 'http1-socket-exact',
                    limitation: mode === 'contradictory-exact' ? 'truncated response' : '',
                  });
                  if (mode === 'factory-failure') {
                    capture.createRecorder = () => { throw new Error('forced recorder factory failure'); };
                    createProviderAttemptTelemetryRecorder(capture);
                  } else if (mode === 'undefined-result') {
                    const originalCreate = capture.createRecorder.bind(capture);
                    capture.createRecorder = () => {
                      const recorder = originalCreate();
                      Object.defineProperty(recorder, 'done', { value: Promise.resolve(undefined) });
                      return recorder;
                    };
                    createProviderAttemptTelemetryRecorder(capture);
                  } else if (mode === 'late-recorder') {
                    const early = await capture.settle();
                    assert.equal(early.allExact, true);
                    const late = capture.createRecorder();
                    late.callback({
                      requestBytes: 1, responseBytes: 2, complete: true,
                      confidence: 'http1-socket-exact', limitation: '',
                    });
                    assert.equal(early.allExact, false, 'late creation must invalidate the published result');
                  }
                  for await (const event of profile.client.send(request)) yield event;
                },
              },
            };
          },
        };
      },
    });
    t.after(fixture.close);
    await fixture.runtime.runStage('thinker', 0, { task: 'host task' }).catch(() => undefined);
    const runtimeOptions = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options;
    const snapshot = fixture.resources.snapshot(runtimeOptions.root);
    assert.equal(snapshot.settled.byteConfidence, 'unknown', mode);
    assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown', mode);
  }
});

test('a recorder created after durable settlement downgrades the stored actual and quarantines', async (t) => {
  let createLate: (() => void) | undefined;
  const fixture = await makeBlackboxFixture({
    configure: (options) => {
      const resolveProfile = options.resolveProfile;
      return {
        ...options,
        captureProviderTransportTelemetry: true,
        resolveProfile: async (reference, role) => {
          const profile = await resolveProfile(reference, role);
          if (role !== 'thinker') return profile;
          return {
            ...profile,
            client: {
              name: profile.client.name,
              allowAutomaticFallback: false,
              estimateTokens: (messages, model) => profile.client.estimateTokens(messages, model),
              async *send(request) {
                const capture = request.transportTelemetry as ReturnType<typeof createProviderTransportTelemetryCapture> | undefined;
                assert.ok(capture);
                const first = capture.createRecorder();
                first.callback({
                  requestBytes: 10, responseBytes: 20, complete: true,
                  confidence: 'http1-socket-exact', limitation: '',
                });
                createLate = () => {
                  const late = capture.createRecorder();
                  late.callback({
                    requestBytes: 1, responseBytes: 2, complete: true,
                    confidence: 'http1-socket-exact', limitation: '',
                  });
                };
                yield* profile.client.send(request);
              },
            },
          };
        },
      };
    },
  });
  t.after(fixture.close);
  const originalSettle = fixture.resources.settle.bind(fixture.resources);
  let markSettled!: () => void;
  const settled = new Promise<void>((resolve) => { markSettled = resolve; });
  fixture.resources.settle = (lease, input) => {
    const receipt = originalSettle(lease, input);
    markSettled();
    return receipt;
  };

  const stage = fixture.runtime.runStage('thinker', 0, { task: 'host task' });
  await settled;
  assert.ok(createLate, 'the provider must expose its deferred recorder');
  createLate!();
  await stage.catch(() => undefined);

  const runtimeOptions = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options;
  const snapshot = fixture.resources.snapshot(runtimeOptions.root);
  assert.equal(snapshot.settled.byteConfidence, 'unknown');
  assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown');
});

test('missing and partial provider captures quarantine durable runtime actuals', async (t) => {
  for (const mode of ['missing', 'partial'] as const) {
    const fixture = await makeBlackboxFixture({
      configure: (options) => {
        const resolveProfile = options.resolveProfile;
        return {
          ...options,
          captureProviderTransportTelemetry: true,
          resolveProfile: async (reference, role) => {
            const profile = await resolveProfile(reference, role);
            if (mode === 'missing' || role !== 'thinker') return profile;
            return {
              ...profile,
              client: {
                name: profile.client.name,
                allowAutomaticFallback: false,
                estimateTokens: (messages, model) => profile.client.estimateTokens(messages, model),
                async *send(request) {
                  const recorder = request.transportTelemetry?.createRecorder();
                  // Test-only partial provider adapter, not socket evidence.
                  recorder?.callback({
                    requestBytes: 10, responseBytes: 20, complete: false,
                    confidence: 'http1-socket-partial', limitation: 'intentional partial provider capture',
                  });
                  for await (const event of profile.client.send(request)) yield event;
                },
              },
            };
          },
        };
      },
    });
    t.after(fixture.close);
    await fixture.runtime.runStage('thinker', 0, { task: 'host task' }).catch(() => undefined);
    const runtimeOptions = (fixture.runtime as unknown as { options: BlackboxRuntimeOptions }).options;
    const snapshot = fixture.resources.snapshot(runtimeOptions.root);
    assert.equal(snapshot.settled.byteConfidence, 'unknown', mode);
    assert.equal(snapshot.quarantineReason, 'actual_bytes_unknown', mode);
  }
});

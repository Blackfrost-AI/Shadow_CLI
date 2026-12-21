import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import {
  BLACKBOX_VERSION,
  type BlackboxHttpInput,
  type EngagementSpec,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { HTTP_METHODS } from '../src/security/blackbox/policy.js';
import { BlackboxPolicyStore, type PolicyInput } from '../src/security/blackbox/policyStore.js';
import { BlackboxIdentitySessions, type BlackboxCredentialResolver, type CredentialBinding } from '../src/security/blackbox/httpSession.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import {
  BlackboxHttpBroker,
  type BrokerDependencies,
} from '../src/security/blackbox/httpBroker.js';
import type { ToolContext } from '../src/tools/types.js';

const TEMPLATE_IDS = ['get', 'post', 'put', 'head', 'nonreplay'] as const;
const CREDential_HANDLE = `cred_${'1'.repeat(32)}`;

interface HarnessOptions {
  origins?: string[];
  url?: string;
  templateHeaders?: Record<string, string>;
  fetch?: BrokerDependencies['fetch'];
  now?: () => number;
  allowOverrides?: boolean;
  followRedirects?: boolean;
  allowStateChangingRedirects?: boolean;
  allowedMethods?: EngagementSpec['allowedMethods'];
  maxRequests?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxBodyPreview?: number;
  resources?: BrokerDependencies['resources'];
  role?: BlackboxHttpInput['role'];
  credentialHandles?: Readonly<Record<string, string>>;
  resolver?: BlackboxCredentialResolver;
  cancellationLinearizationPoint?: number;
}

interface Harness {
  root: string;
  broker: BlackboxHttpBroker;
  capability: RunCapability;
  spec: EngagementSpec;
  sessions: BlackboxIdentitySessions;
  evidence: BlackboxEvidenceStore;
  policyStore: BlackboxPolicyStore;
  ctx: ToolContext;
  controller: AbortController;
  input(overrides?: Record<string, unknown>): BlackboxHttpInput;
  authorizations(): number;
}

async function makeHarness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blackbox-http-broker-test-')));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const operatorRoot = join(root, 'operator');
  const trustedEvidenceHeadPath = join(root, 'trusted', 'head.json');
  const origins = options.origins ?? ['http://a.test', 'http://b.test', 'https://a.test'];
  const url = options.url ?? origins[0]!.replace(/\/$/, '') + '/start';
  const now = options.now ?? Date.now;
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const identities = (['identity_a', 'identity_b'] as const).map((handle) => ({
    handle,
    label: handle,
    origins: [...origins],
    requestTemplateIds: [...TEMPLATE_IDS],
  }));
  const policy: PolicyInput = {
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_broker_test',
    targets: origins.map((origin) => ({ origin, pathPrefix: '/' })),
    excludedTargets: [],
    allowedMethods: options.allowedMethods ?? [...HTTP_METHODS],
    followRedirects: options.followRedirects ?? true,
    allowStateChangingRedirects: options.allowStateChangingRedirects ?? true,
    allowRequestOverrides: options.allowOverrides ?? true,
    maxRedirects: options.maxRedirects ?? 3,
    maxRequests: options.maxRequests ?? 20,
    maxBytes: options.maxBytes ?? 1_000_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 60,
    maxTokens: 1000,
    providerProfiles: ['host-only'],
    identities,
    requestTemplates: [
      { id: 'get', method: 'GET', url, headers: options.templateHeaders ?? {}, replayable: true },
      { id: 'post', method: 'POST', url, headers: { 'Content-Type': 'text/plain', 'Content-Length': '7', 'Transfer-Encoding': 'chunked' }, body: 'payload', replayable: true },
      { id: 'put', method: 'PUT', url, headers: { 'Content-Type': 'text/plain' }, body: 'payload', replayable: true },
      { id: 'head', method: 'HEAD', url, headers: {}, replayable: true },
      { id: 'nonreplay', method: 'POST', url, headers: { 'Content-Type': 'text/plain' }, body: 'payload', replayable: false },
    ],
    comparators: [{
      id: 'comparator', description: 'broker test comparator', baselineTemplateId: 'get', testTemplateId: 'get',
      baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_b', expect: 'status_equal', impact: 'observation_only',
    }],
    trustedEvidenceHeadPath,
  };
  const spec = policyStore.create(policy);
  const capability = policyStore.issueCapability({ engagementId: spec.engagementId, maxDepth: 0, now: now() });
  const sessions = new BlackboxIdentitySessions(capability, { credentialResolver: options.resolver });
  sessions.provision(spec, options.credentialHandles ? { identity_a: options.credentialHandles } : {});
  const evidence = new BlackboxEvidenceStore({
    operatorRoot, runId: capability.runId, engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest, trustedHeadPath: trustedEvidenceHeadPath,
  });
  evidence.provisionKeys();
  let authorizationCount = 0;
  const authorize = policyStore.authorize.bind(policyStore);
  policyStore.authorize = (cap: RunCapability, at = Date.now()): EngagementSpec => {
    authorizationCount++;
    return authorize(cap, at);
  };
  const role = options.role ?? 'worker';
  const broker = new BlackboxHttpBroker({
    policyStore, sessions, evidence, resources: options.resources, fetch: options.fetch, now,
    maxBodyPreview: options.maxBodyPreview,
    cancellationLinearizationPoint: options.cancellationLinearizationPoint,
    hostBinding: { runId: capability.runId, role, assertSessionsBound(): void {} },
  });
  const controller = new AbortController();
  const ctx: ToolContext = { workspaceRoot: root, signal: controller.signal, log(): void {}, dryRun: false };
  return {
    root, broker, capability, spec, sessions, evidence, policyStore, ctx, controller,
    authorizations: () => authorizationCount,
    input(overrides = {}) {
      return {
        capability, role, identityHandle: 'identity_a', templateId: 'get', ...overrides,
      } as BlackboxHttpInput;
    },
  };
}

function response(status = 200, body: string | null = 'ok', headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

function serialized(value: unknown): string {
  return JSON.stringify(value);
}

function assertNoCanaries(value: unknown, canaries: readonly string[]): void {
  const text = serialized(value);
  for (const canary of canaries) assert.equal(text.includes(canary), false, `canary leaked: ${canary}`);
}

function resourceAdapter(overrides: {
  reserve?: BrokerDependencies['resources'] extends infer R ? R extends { reserve: infer F } ? F : never : never;
  settle?: (operationId: string, outcome: { bytes: number; status: 'completed' | 'denied' | 'failed' | 'cancelled' }) => Promise<void>;
  usage?: () => { requests: number; bytes: number };
} = {}) {
  const usage = { requests: 0, bytes: 0 };
  const settlements: { operationId: string; outcome: { bytes: number; status: string } }[] = [];
  let reservations = 0;
  const adapter: NonNullable<BrokerDependencies['resources']> = {
    async reserve(_ctx, input) {
      reservations++;
      if (overrides.reserve) return overrides.reserve(_ctx, input);
      usage.requests++;
      usage.bytes += input.bytes;
      return { operationId: `operation_${reservations}`, usage: { ...usage } };
    },
    async settle(operationId, outcome) {
      settlements.push({ operationId, outcome });
      if (overrides.settle) return overrides.settle(operationId, outcome);
      usage.bytes += outcome.bytes;
    },
    usage: overrides.usage ?? (() => ({ ...usage })),
  };
  return { adapter, usage, settlements, reservations: () => reservations };
}

async function loopback(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

const realLoopbackFetch: NonNullable<BrokerDependencies['fetch']> = (url, init, signal) =>
  globalThis.fetch(url, { ...init, signal, redirect: 'manual' });

test('exact role, template, identity/origin, override, and evidence bindings deny before side effects', async (t) => {
  const resources = resourceAdapter();
  let fetches = 0;
  const h = await makeHarness(t, {
    resources: resources.adapter,
    fetch: async () => { fetches++; return response(); },
  });
  const cases: { input: BlackboxHttpInput; code: string }[] = [
    { input: h.input({ role: 'thinker' }), code: 'tool_denied' },
    { input: h.input({ role: 'verifier' }), code: 'role_binding_denied' },
    { input: h.input({ templateId: 'missing' }), code: 'template_denied' },
    { input: h.input({ identityHandle: 'identity_missing' }), code: 'identity_template_denied' },
    { input: h.input({ url: 'http://evil.test/start' }), code: 'identity_origin_denied' },
  ];
  for (const item of cases) {
    const { result, data } = await h.broker.request(item.input, h.ctx);
    assert.equal(result.ok, false);
    assert.equal(data.denial?.code, item.code);
    assert.equal(data.receipts.length, 1);
    assert.equal(data.receipts[0]!.kind, 'denial');
  }
  assert.equal(fetches, 0);
  assert.equal(resources.reservations(), 0);

  const disabled = await makeHarness(t, { allowOverrides: false, followRedirects: true, fetch: async () => { fetches++; return response(); } });
  for (const override of [{ url: disabled.spec.requestTemplates[0]!.url }, { method: 'HEAD' }, { headers: {} }, { body: '' }, { followRedirects: false }]) {
    const { data } = await disabled.broker.request(disabled.input(override), disabled.ctx);
    assert.equal(data.denial?.code, 'request_override_denied');
  }
  assert.equal(fetches, 0);
  assert.equal(disabled.evidence.readReceipts().length, 5);
});

test('every redirect hop reauthorizes and applies the normative method/body/header table', async (t) => {
  const rows = [
    { status: 301, template: 'post', expected: 'GET', body: undefined },
    { status: 302, template: 'post', expected: 'GET', body: undefined },
    { status: 303, template: 'put', expected: 'GET', body: undefined },
    { status: 303, template: 'head', expected: 'HEAD', body: undefined },
    { status: 307, template: 'post', expected: 'POST', body: 'payload' },
    { status: 308, template: 'put', expected: 'PUT', body: 'payload' },
  ] as const;
  for (const row of rows) {
    await t.test(`${row.status} ${row.template} -> ${row.expected}`, async (t) => {
      const calls: { url: string; init: RequestInit }[] = [];
      const h = await makeHarness(t, {
        fetch: async (url, init) => {
          calls.push({ url, init });
          return calls.length === 1 ? response(row.status, null, { Location: '/next' }) : response(200, 'done');
        },
      });
      const { result, data } = await h.broker.request(h.input({ templateId: row.template }), h.ctx);
      assert.equal(result.ok, true, serialized(data));
      assert.equal(calls.length, 2);
      const headers = new Headers(calls[1]!.init.headers);
      assert.equal(calls[1]!.init.method, row.expected);
      assert.equal(calls[1]!.init.body, row.body);
      if (row.expected === 'GET') {
        assert.equal(headers.has('content-type'), false);
        assert.equal(headers.has('content-length'), false);
        assert.equal(headers.has('transfer-encoding'), false);
      }
      assert.equal(data.receipts.filter((receipt) => receipt.kind === 'observation').length, 2);
      assert(h.authorizations() >= 6, 'each hop must reauthorize after awaits and before fetch');
      assert.equal(h.evidence.verify().valid, true);
    });
  }
});

test('non-replayable and unapproved state-changing redirects deny before the second socket', async (t) => {
  for (const status of [307, 308]) {
    let calls = 0;
    const h = await makeHarness(t, { fetch: async () => { calls++; return response(status, null, { Location: '/next' }); } });
    const { data } = await h.broker.request(h.input({ templateId: 'nonreplay' }), h.ctx);
    assert.equal(calls, 1);
    assert.equal(data.denial?.code, 'non_replayable_redirect');
  }
  let calls = 0;
  const h = await makeHarness(t, {
    allowStateChangingRedirects: false,
    fetch: async () => { calls++; return response(301, null, { Location: '/next' }); },
  });
  const { data } = await h.broker.request(h.input({ templateId: 'put' }), h.ctx);
  assert.equal(calls, 1);
  assert.equal(data.denial?.code, 'state_changing_redirect_denied');
});

test('disabled redirects return the observed 3xx consistently and per-hop target/method checks deny', async (t) => {
  for (const location of [undefined, '/next']) {
    let calls = 0;
    const h = await makeHarness(t, {
      followRedirects: false,
      fetch: async () => { calls++; return response(302, 'redirect body', location ? { Location: location } : {}); },
    });
    const { result, data } = await h.broker.request(h.input(), h.ctx);
    assert.equal(result.ok, true);
    assert.equal(data.finalStatus, 302);
    assert.equal(data.denial, undefined);
    assert.equal(calls, 1);
  }
  let outsideCalls = 0;
  const outside = await makeHarness(t, {
    fetch: async () => { outsideCalls++; return response(302, null, { Location: 'http://evil.test/next' }); },
  });
  const deniedOutside = await outside.broker.request(outside.input(), outside.ctx);
  assert.equal(outsideCalls, 1);
  assert.equal(deniedOutside.data.denial?.code, 'target_denied');

  let methodCalls = 0;
  const method = await makeHarness(t, {
    allowedMethods: ['POST'],
    fetch: async () => { methodCalls++; return response(301, null, { Location: '/next' }); },
  });
  const deniedMethod = await method.broker.request(method.input({ templateId: 'post' }), method.ctx);
  assert.equal(methodCalls, 1);
  assert.equal(deniedMethod.data.denial?.code, 'method_denied');
});

test('credentialed cross-origin redirects deny headers, resolved credentials, cookies, body, userinfo, and query', async (t) => {
  const canary = 'CANARY_CROSS_ORIGIN_9f27';
  const cases: { name: string; input: (h: Harness) => BlackboxHttpInput; prepare?: (h: Harness) => Promise<void>; handles?: Readonly<Record<string, string>>; resolver?: BlackboxCredentialResolver; templateHeaders?: Record<string, string> }[] = [
    { name: 'header', templateHeaders: { Authorization: `Bearer ${canary}` }, input: (h) => h.input() },
    { name: 'resolved header', handles: { 'header:Authorization': CREDential_HANDLE }, resolver: { resolve: async () => Buffer.from(canary) }, input: (h) => h.input() },
    { name: 'cookie', prepare: async (h) => { await h.sessions.setCookie('identity_a', `session=${canary}; Path=/`, 'http://a.test/start'); }, input: (h) => h.input() },
    { name: 'body', input: (h) => h.input({ templateId: 'post', body: canary }) },
    { name: 'userinfo', input: (h) => h.input({ url: `http://user:${canary}@a.test/start` }) },
    { name: 'query', input: (h) => h.input({ url: `http://a.test/start?session=${canary}` }) },
  ];
  for (const item of cases) {
    await t.test(item.name, async (t) => {
      let calls = 0;
      const h = await makeHarness(t, {
        credentialHandles: item.handles,
        resolver: item.resolver,
        templateHeaders: item.templateHeaders,
        fetch: async () => { calls++; return response(302, null, { Location: 'http://b.test/next' }); },
      });
      if (item.prepare) await item.prepare(h);
      const { result, data } = await h.broker.request(item.input(h), h.ctx);
      assert.equal(result.ok, false);
      assert.equal(calls, 1);
      assert.equal(data.denial?.code, 'credentialed_cross_origin');
      assertNoCanaries({ result, data, persisted: h.evidence.readReceipts() }, [canary]);
    });
  }
});

test('HTTPS downgrade is denied even without other credential material', async (t) => {
  let calls = 0;
  const h = await makeHarness(t, {
    url: 'https://a.test/start',
    fetch: async () => { calls++; return response(302, null, { Location: 'http://a.test/next' }); },
  });
  const { data } = await h.broker.request(h.input(), h.ctx);
  assert.equal(calls, 1);
  assert.equal(data.denial?.code, 'https_downgrade');
});

test('real loopback tough-cookie jars and host credentials are isolated and never projected', async (t) => {
  const authCanary = 'AUTH_CANARY_7b3ab181';
  const cookieCanary = 'COOKIE_CANARY_51df922a';
  const seen: { path: string; identity: string; authorization?: string; cookie?: string }[] = [];
  let currentIdentity = 'identity_a';
  const origin = await loopback(t, (req, res) => {
    seen.push({ path: req.url!, identity: currentIdentity, authorization: req.headers.authorization, cookie: req.headers.cookie });
    if (req.url === '/set') {
      res.writeHead(200, { 'Set-Cookie': `session=${cookieCanary}; Path=/; HttpOnly`, 'Content-Type': 'text/plain' });
      res.end(`set ${authCanary} ${cookieCanary}`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${req.headers.authorization ?? ''} ${req.headers.cookie ?? ''}`);
  });
  const bindings: CredentialBinding[] = [];
  const resolver: BlackboxCredentialResolver = {
    async resolve(handle, binding) {
      assert.equal(handle, CREDential_HANDLE);
      bindings.push(binding);
      return Buffer.from(`Bearer ${authCanary}`);
    },
  };
  const h = await makeHarness(t, {
    origins: [origin], url: `${origin}/set`, fetch: realLoopbackFetch,
    credentialHandles: { 'header:Authorization': CREDential_HANDLE }, resolver,
  });
  const first = await h.broker.request(h.input(), h.ctx);
  assert.equal(first.result.ok, true, serialized(first.data));
  currentIdentity = 'identity_a';
  const second = await h.broker.request(h.input({ url: `${origin}/echo` }), h.ctx);
  assert.equal(second.result.ok, true, serialized(second.data));
  currentIdentity = 'identity_b';
  const third = await h.broker.request(h.input({ identityHandle: 'identity_b', url: `${origin}/echo` }), h.ctx);
  assert.equal(third.result.ok, true, serialized(third.data));

  assert.equal(seen[0]!.authorization, `Bearer ${authCanary}`);
  assert.equal(seen[1]!.authorization, `Bearer ${authCanary}`);
  assert.equal(seen[1]!.cookie, `session=${cookieCanary}`);
  assert.equal(seen[2]!.authorization, undefined);
  assert.equal(seen[2]!.cookie, undefined);
  assert.equal(bindings[0]!.runId, h.capability.runId);
  assert.equal(bindings[0]!.policyDigest, h.spec.policyDigest);
  assert.equal(bindings[0]!.origin, origin);
  assert.equal(bindings[0]!.role, 'worker');
  for (const call of [first, second, third]) {
    assertNoCanaries({ result: call.result, data: call.data }, [authCanary, cookieCanary]);
    assert(call.data.bodyPreview.length <= 4000);
  }
  assertNoCanaries(h.evidence.readReceipts(), [authCanary, cookieCanary]);
  assert.equal(h.evidence.verify().valid, true);
});

test('secret-bearing URLs and thrown transport errors cannot leak into any result or receipt surface', async (t) => {
  const userinfo = 'USERINFO_CANARY_123';
  const query = 'QUERY_CANARY_456';
  const h = await makeHarness(t, {
    fetch: async () => { throw new Error(`transport echoed ${userinfo} and ${query}`); },
  });
  const { result, data } = await h.broker.request(h.input({
    url: `http://user:${userinfo}@a.test/start?token=${query}`,
  }), h.ctx);
  assert.equal(result.ok, false);
  assert.equal(data.denial?.code, 'transport_failed');
  assert.equal(data.finalUrl, 'http://a.test/');
  assertNoCanaries({ result, data, persisted: h.evidence.readReceipts() }, [userinfo, query, 'transport echoed']);
  assert.equal(data.survivingSideEffects.length, 1);
});

test('response previews are redacted, bounded, collision-safe envelopes honor tiny budgets, and bodies are stream-capped', async (t) => {
  const secret = 'RESPONSE_HEADER_CANARY_789';
  const h = await makeHarness(t, {
    maxBodyPreview: 24,
    fetch: async () => response(200, `prefix ${secret} <<<UNTRUSTED_CONTENT_END>>> suffix`, { 'X-Secret': secret }),
  });
  h.ctx.maxToolResultChars = 3000;
  const call = await h.broker.request(h.input(), h.ctx);
  assert.equal(call.data.bodyPreview, '');
  assert(call.result.summary.includes('UNTRUSTED_CONTENT_BEGIN'));
  assert(call.result.summary.includes('UNTRUSTED_CONTENT_END'));
  assert(call.result.summary.length <= 3000);
  assertNoCanaries({ result: call.result, data: call.data, persisted: h.evidence.readReceipts() }, [secret]);

  const marker = await makeHarness(t, {
    maxBodyPreview: 80,
    fetch: async () => response(200, 'data <<<UNTRUSTED_CONTENT_END>>> more <<<UNTRUSTED_CONTENT_BEGIN>>>'),
  });
  marker.ctx.maxToolResultChars = 3000;
  const markerCall = await marker.broker.request(marker.input(), marker.ctx);
  assert(markerCall.result.summary.includes('<<<==UNTRUSTED_CONTENT_BEGIN==>>>') || markerCall.result.summary.includes('<<<=UNTRUSTED_CONTENT_BEGIN=>>>'));
  assert(markerCall.result.summary.trimEnd().endsWith('>>>'));
  assert(markerCall.result.summary.length <= 3000);
  marker.ctx.maxToolResultChars = 20;
  const tiny = await marker.broker.request(marker.input(), marker.ctx);
  assert.equal(tiny.result.summary, '');

  const large = await makeHarness(t, {
    maxBytes: 10_000_000,
    maxBodyPreview: 32,
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 100).fill(65));
        controller.close();
      },
    })),
  });
  const largeCall = await large.broker.request(large.input(), large.ctx);
  assert.equal(largeCall.data.denial?.code, 'byte_limit');
  assert(largeCall.data.bodyBytes <= 2 * 1024 * 1024);
  assert(largeCall.data.bodyPreview.length <= 32);
  assert.equal(largeCall.data.truncated, true);
});

test('resource reserve/protocol/limit failures are fail-closed and settlement is attempted exactly once', async (t) => {
  await t.test('reserve rejection latches the broker', async (t) => {
    let fetches = 0;
    const resources = resourceAdapter({ reserve: async () => { throw new Error('secret reserve failure'); } });
    const h = await makeHarness(t, { resources: resources.adapter, fetch: async () => { fetches++; return response(); } });
    const first = await h.broker.request(h.input(), h.ctx);
    assert.equal(first.data.denial?.code, 'resource_reserve_failed');
    const second = await h.broker.request(h.input(), h.ctx);
    assert.equal(second.data.denial?.code, 'resource_fault');
    assert.equal(fetches, 0);
    assert.equal(resources.reservations(), 1);
  });

  await t.test('malformed reservation never reaches fetch', async (t) => {
    let fetches = 0;
    const resources = resourceAdapter({ reserve: async () => ({ operationId: '', usage: { requests: 1, bytes: 1 } }) });
    const h = await makeHarness(t, { resources: resources.adapter, fetch: async () => { fetches++; return response(); } });
    const call = await h.broker.request(h.input(), h.ctx);
    assert.equal(call.data.denial?.code, 'resource_protocol_failed');
    assert.equal(fetches, 0);
    assert.equal(resources.settlements.length, 0);
  });

  await t.test('post-reservation byte limit settles denied once', async (t) => {
    let fetches = 0;
    const resources = resourceAdapter({ reserve: async () => ({ operationId: 'operation_limit', usage: { requests: 1, bytes: 1000 } }) });
    // The initial GET must fit the policy budget; the adapter's post-reservation
    // usage (1000 bytes) then exercises the post-reservation denial/settlement path.
    const h = await makeHarness(t, { resources: resources.adapter, maxBytes: 100, fetch: async () => { fetches++; return response(); } });
    const call = await h.broker.request(h.input(), h.ctx);
    assert.equal(call.data.denial?.code, 'byte_limit');
    assert.equal(fetches, 0);
    assert.equal(resources.settlements.length, 1);
    assert.equal(resources.settlements[0]!.outcome.status, 'denied');
  });

  await t.test('settle failure is not retried and latches later calls', async (t) => {
    let fetches = 0;
    const resources = resourceAdapter({ settle: async () => { throw new Error('settle failed'); } });
    const h = await makeHarness(t, { resources: resources.adapter, fetch: async () => { fetches++; return response(); } });
    const first = await h.broker.request(h.input(), h.ctx);
    assert.equal(first.data.denial?.code, 'resource_settle_failed');
    assert.equal(resources.settlements.length, 1);
    const second = await h.broker.request(h.input(), h.ctx);
    assert.equal(second.data.denial?.code, 'resource_fault');
    assert.equal(fetches, 1);
    assert.equal(resources.settlements.length, 1);
  });
});

test('cancellation during reserve and numeric linearization prevent any socket', async (t) => {
  await t.test('abort while reserve is pending', async (t) => {
    let release!: () => void;
    let markReserved!: () => void;
    const reserved = new Promise<void>((resolve) => { markReserved = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let fetches = 0;
    const resources = resourceAdapter({
      reserve: async (_ctx, input) => {
        markReserved();
        await gate;
        return { operationId: 'operation_cancel', usage: { requests: 1, bytes: input.bytes } };
      },
    });
    const h = await makeHarness(t, { resources: resources.adapter, fetch: async () => { fetches++; return response(); } });
    const pending = h.broker.request(h.input(), h.ctx);
    await reserved;
    h.controller.abort();
    release();
    const call = await pending;
    assert.equal(call.data.denial?.code, 'cancelled');
    assert.equal(fetches, 0);
    assert.equal(call.data.survivingSideEffects.length, 0);
    assert.equal(resources.settlements.length, 1);
    assert.equal(resources.settlements[0]!.outcome.status, 'cancelled');
  });

  await t.test('numeric host linearization point', async (t) => {
    const base = 1_000_000;
    let clock = base;
    let fetches = 0;
    const h = await makeHarness(t, {
      now: () => clock,
      cancellationLinearizationPoint: base + 50,
      fetch: async () => { fetches++; return response(); },
    });
    clock = base + 50;
    const call = await h.broker.request(h.input(), h.ctx);
    assert.equal(call.data.denial?.code, 'cancelled');
    assert.equal(fetches, 0);
  });
});

test('in-flight and late cancellation never retry or follow redirects and report unknown remote effects', async (t) => {
  await t.test('abort rejects the active fetch', async (t) => {
    let fetches = 0;
    let started!: () => void;
    const fetching = new Promise<void>((resolve) => { started = resolve; });
    const h = await makeHarness(t, {
      fetch: async (_url, _init, signal) => {
        fetches++;
        started();
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted with secret')), { once: true });
        });
      },
    });
    const pending = h.broker.request(h.input(), h.ctx);
    await fetching;
    h.controller.abort();
    const call = await pending;
    assert.equal(call.data.denial?.code, 'cancelled');
    assert.match(call.data.denial!.reason, /side effects may be unknown/i);
    assert.equal(call.data.survivingSideEffects.length, 1);
    assert.equal(fetches, 1);
  });

  await t.test('fetch ignores abort and returns a late redirect', async (t) => {
    let fetches = 0;
    let resolveFetch!: (value: Response) => void;
    let started!: () => void;
    const fetching = new Promise<void>((resolve) => { started = resolve; });
    const resources = resourceAdapter();
    const h = await makeHarness(t, {
      resources: resources.adapter,
      fetch: async () => {
        fetches++;
        started();
        return new Promise<Response>((resolve) => { resolveFetch = resolve; });
      },
    });
    const pending = h.broker.request(h.input(), h.ctx);
    await fetching;
    h.controller.abort();
    resolveFetch(response(302, null, { Location: '/next' }));
    const call = await pending;
    assert.equal(call.data.denial?.code, 'cancelled');
    assert.equal(fetches, 1);
    assert.equal(call.data.survivingSideEffects.length, 1);
    assert.equal(resources.settlements.length, 1);
    assert.equal(resources.settlements[0]!.outcome.status, 'cancelled');
  });
});

test('real loopback redirect uses manual per-hop transport and preserves an actual POST body on 307', async (t) => {
  const seen: { method?: string; url?: string; body: string }[] = [];
  const origin = await loopback(t, (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      if (req.url === '/start') {
        res.writeHead(307, { Location: '/next' });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('received');
      }
    });
  });
  const h = await makeHarness(t, { origins: [origin], url: `${origin}/start`, fetch: realLoopbackFetch });
  const call = await h.broker.request(h.input({ templateId: 'post' }), h.ctx);
  assert.equal(call.result.ok, true, serialized(call.data));
  assert.equal(call.data.finalStatus, 200);
  assert.deepEqual(seen.map((entry) => [entry.method, entry.url, entry.body]), [
    ['POST', '/start', 'payload'],
    ['POST', '/next', 'payload'],
  ]);
  assert.equal(h.evidence.verify().valid, true);
});

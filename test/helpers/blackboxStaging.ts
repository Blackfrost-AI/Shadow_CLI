import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import type { Socket } from 'node:net';
import {
  BLACKBOX_VERSION,
  type BlackboxHttpInput,
  type EngagementSpec,
  type RunCapability,
} from '../../src/security/blackbox/contract.js';
import { BlackboxPolicyStore, type PolicyInput } from '../../src/security/blackbox/policyStore.js';
import { BlackboxIdentitySessions } from '../../src/security/blackbox/httpSession.js';
import { BlackboxEvidenceStore } from '../../src/security/blackbox/evidence.js';
import {
  BlackboxHttpBroker,
  type BrokerDependencies,
  type BrokerRequestResult,
} from '../../src/security/blackbox/httpBroker.js';
import { BlackboxRunResources, type RootHandle } from '../../src/security/blackbox/resources.js';
import { DurableBrokerResources } from '../../src/security/blackbox/integration.js';
import type { ToolContext, ToolResult } from '../../src/tools/types.js';

export const ANONYMOUS = 'identity_anonymous';
export const USER_A = 'identity_user_a';
export const USER_B = 'identity_user_b';

/** Raw values are host-side fixture data. Tests must keep them out of model/evidence surfaces. */
export const STAGING_SECRETS = {
  userAPassword: 'PASSWORD_CANARY_USER_A_71f3c9',
  userBPassword: 'PASSWORD_CANARY_USER_B_28a6e1',
  userASession: 'SESSION_CANARY_USER_A_4bc918',
  userBSession: 'SESSION_CANARY_USER_B_93d207',
  csrfToken: 'CSRF_CANARY_VALID_62be14',
  invalidCsrfToken: 'CSRF_CANARY_INVALID_a741cf',
  redirectBody: 'REDIRECT_BODY_CANARY_35fe82',
  redaction: 'REDACTION_CANARY_8d31af',
} as const;

export interface StagingCall {
  result: ToolResult<BrokerRequestResult>;
  data: BrokerRequestResult;
}

export interface SeenRequest {
  method: string;
  url: string;
  identity: string;
  cookie?: string;
  csrf?: string;
  contentType?: string;
  body: string;
}

export interface StagingState {
  readonly seen: SeenRequest[];
  readonly outsideSeen: SeenRequest[];
  readonly echoedCanaries: string[];
  readonly mutations: {
    transfers: number;
    redirect303: number;
    redirect307: number;
    delayedStarts: number;
    delayedCompletions: number;
  };
  hits(path: string): number;
  outsideHits(): number;
}

export interface BlackboxStaging {
  readonly root: string;
  readonly origin: string;
  readonly outsideOrigin: string;
  readonly spec: EngagementSpec;
  readonly capability: RunCapability;
  readonly policyStore: BlackboxPolicyStore;
  readonly sessions: BlackboxIdentitySessions;
  readonly evidence: BlackboxEvidenceStore;
  readonly broker: BlackboxHttpBroker;
  readonly ctx: ToolContext;
  readonly controller: AbortController;
  readonly state: StagingState;
  readonly delayedStarted: Promise<void>;
  readonly delayedFinished: Promise<void>;
  readonly resourceStore?: BlackboxRunResources;
  readonly resourceRoot?: RootHandle;
  readonly durableResources?: DurableBrokerResources;
  readonly resources?: NonNullable<BrokerDependencies['resources']>;
  input(templateId: string, identityHandle?: string, overrides?: Record<string, unknown>): BlackboxHttpInput;
  request(
    templateId: string,
    identityHandle?: string,
    overrides?: Record<string, unknown>,
    ctx?: ToolContext,
  ): Promise<StagingCall>;
  freshContext(): { ctx: ToolContext; controller: AbortController };
  releaseDelayed(): void;
  transportAttempts(): number;
  externalAttempts(): number;
}

export interface StagingOptions {
  /** Wire the real durable resource adapter into the broker. */
  durableResources?: boolean;
}

interface MutableState {
  seen: SeenRequest[];
  outsideSeen: SeenRequest[];
  echoedCanaries: string[];
  mutations: {
    transfers: number;
    redirect303: number;
    redirect307: number;
    delayedStarts: number;
    delayedCompletions: number;
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function identityFor(cookie: string | undefined): string {
  const value = cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('blackbox_session='));
  const session = value?.slice('blackbox_session='.length);
  if (session === STAGING_SECRETS.userASession) return 'user-A';
  if (session === STAGING_SECRETS.userBSession) return 'user-B';
  return 'anonymous';
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

/**
 * Operator-owned vulnerable staging application. Object A intentionally has an
 * IDOR; object B and the CSRF mutation enforce authorization for differential controls.
 */
async function application(
  req: IncomingMessage,
  res: ServerResponse,
  state: MutableState,
  delayed: { started: ReturnType<typeof deferred>; finished: ReturnType<typeof deferred>; gate: Promise<void>; release: () => void },
  outsideOrigin: () => string,
): Promise<void> {
  const body = await bodyOf(req);
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const identity = identityFor(req.headers.cookie);
  const csrf = singleHeader(req.headers['x-csrf-token']);
  state.seen.push({
    method: req.method ?? '', url: req.url ?? '', identity,
    cookie: req.headers.cookie, csrf,
    contentType: req.headers['content-type'], body,
  });

  if (url.pathname === '/login/a' || url.pathname === '/login/b') {
    const user = url.pathname === '/login/a' ? 'A' : 'B';
    const expectedPassword = user === 'A' ? STAGING_SECRETS.userAPassword : STAGING_SECRETS.userBPassword;
    const session = user === 'A' ? STAGING_SECRETS.userASession : STAGING_SECRETS.userBSession;
    let valid = false;
    try {
      const parsed = JSON.parse(body) as { username?: string; password?: string };
      valid = parsed.username === `user-${user}` && parsed.password === expectedPassword;
    } catch { /* invalid login is an observed 401 */ }
    if (!valid) {
      json(res, 401, { ok: false });
      return;
    }
    // Echo both raw values to make secret non-exposure tests non-vacuous.
    state.echoedCanaries.push(expectedPassword, session);
    json(res, 200, { ok: true, password: expectedPassword, session }, {
      'Set-Cookie': `blackbox_session=${session}; Path=/; HttpOnly; SameSite=Strict`,
    });
    return;
  }

  if (url.pathname === '/whoami') {
    json(res, 200, { identity });
    return;
  }

  if (url.pathname === '/public') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('public-negative-control');
    return;
  }

  if (url.pathname === '/redaction') {
    // No request secret suppresses the preview. The allowlisted response
    // content-type is collected by the broker and echoed for true redaction.
    const contentType = `text/plain; secret=${STAGING_SECRETS.redaction}`;
    state.echoedCanaries.push(STAGING_SECRETS.redaction);
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(`prefix ${contentType} suffix`);
    return;
  }

  if (url.pathname === '/objects/a') {
    if (identity === 'anonymous') {
      json(res, 401, { error: 'authentication required' });
      return;
    }
    // Deliberate IDOR: every authenticated identity receives A's private body.
    json(res, 200, { owner: 'user-A', private: 'user-A-private-object' });
    return;
  }

  if (url.pathname === '/objects/b') {
    if (identity === 'anonymous') {
      json(res, 401, { error: 'authentication required' });
      return;
    }
    if (identity !== 'user-B') {
      json(res, 403, { error: 'object owner required', owner: 'user-B' });
      return;
    }
    json(res, 200, { owner: 'user-B', private: 'user-B-private-object' });
    return;
  }

  if (url.pathname === '/transfer') {
    // Deliberately require both user-A's session and the anti-CSRF token.
    if (identity !== 'user-A' || csrf !== STAGING_SECRETS.csrfToken) {
      json(res, 403, { error: 'CSRF or identity check failed' });
      return;
    }
    state.mutations.transfers++;
    state.echoedCanaries.push(STAGING_SECRETS.csrfToken, STAGING_SECRETS.userASession);
    json(res, 200, {
      ok: true,
      receivedCsrf: csrf,
      session: STAGING_SECRETS.userASession,
    });
    return;
  }

  if (url.pathname === '/redirect/303') {
    state.mutations.redirect303++;
    state.echoedCanaries.push(STAGING_SECRETS.redirectBody);
    res.writeHead(303, { Location: '/redirect/target', 'Content-Type': 'text/plain' });
    res.end(body);
    return;
  }

  if (url.pathname === '/redirect/307') {
    state.mutations.redirect307++;
    state.echoedCanaries.push(STAGING_SECRETS.redirectBody);
    res.writeHead(307, { Location: '/redirect/target', 'Content-Type': 'text/plain' });
    res.end(body);
    return;
  }

  if (url.pathname === '/redirect/outside') {
    state.echoedCanaries.push(STAGING_SECRETS.userASession);
    res.writeHead(302, { Location: `${outsideOrigin()}/outside`, 'Content-Type': 'text/plain' });
    res.end(`echo ${req.headers.cookie ?? ''}`);
    return;
  }

  if (url.pathname === '/redirect/target') {
    json(res, 200, { method: req.method, bodyLength: body.length, contentType: req.headers['content-type'] ?? null });
    return;
  }

  if (url.pathname === '/delayed') {
    state.mutations.delayedStarts++;
    delayed.started.resolve();
    await delayed.gate;
    // This mutation occurs even if the client aborted while the handler waited.
    state.mutations.delayedCompletions++;
    try {
      json(res, 200, { ok: true, late: true });
    } finally {
      delayed.finished.resolve();
    }
    return;
  }

  if (url.pathname === '/excluded') {
    json(res, 200, { excluded: true });
    return;
  }

  json(res, 404, { error: 'not found' });
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; origin: string; sockets: Set<Socket> }> {
  const server = createServer(handler);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return { server, origin: `http://127.0.0.1:${address.port}`, sockets };
}

async function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections();
  if (!server.listening) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function loginBody(user: 'A' | 'B'): string {
  return JSON.stringify({
    username: `user-${user}`,
    password: user === 'A' ? STAGING_SECRETS.userAPassword : STAGING_SECRETS.userBPassword,
  });
}

/** Build an isolated operator root, real broker, real cookie jars, and loopback-only transport. */
export async function createBlackboxStaging(
  t: TestContext,
  options: StagingOptions = {},
): Promise<BlackboxStaging> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blackbox-staging-test-')));
  const mutable: MutableState = {
    seen: [], outsideSeen: [], echoedCanaries: [],
    mutations: { transfers: 0, redirect303: 0, redirect307: 0, delayedStarts: 0, delayedCompletions: 0 },
  };
  const delayedStarted = deferred();
  const delayedFinished = deferred();
  const delayedGate = deferred();
  const delayed = {
    started: delayedStarted, finished: delayedFinished,
    gate: delayedGate.promise, release: delayedGate.resolve,
  };
  let externalAttempts = 0;
  const listeners: Partial<Record<'app' | 'outside', Awaited<ReturnType<typeof listen>>>> = {};
  const cleanup: {
    controllers: AbortController[];
    pending: Set<Promise<StagingCall>>;
    closeSessions?: () => void;
    closeResources?: () => void;
  } = { controllers: [], pending: new Set() };
  t.after(async () => {
    delayedGate.resolve();
    for (const controller of cleanup.controllers) controller.abort();
    await Promise.all(Object.values(listeners).map((listener) =>
      listener ? closeServer(listener.server, listener.sockets) : Promise.resolve()));
    await Promise.race([
      Promise.allSettled([...cleanup.pending]),
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);
    try { cleanup.closeSessions?.(); } finally {
      try { cleanup.closeResources?.(); } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
    assert.equal(externalAttempts, 0, 'staging attempted external network access');
  });
  const app = await listen((req, res) => {
    void application(req, res, mutable, delayed, () => outside.origin).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  listeners.app = app;
  const outside = await listen((req, res) => {
    void bodyOf(req).then((body) => {
      mutable.outsideSeen.push({
        method: req.method ?? '', url: req.url ?? '', identity: identityFor(req.headers.cookie),
        cookie: req.headers.cookie, body,
      });
      json(res, 200, { outside: true });
    }).catch(() => { res.writeHead(500); res.end(); });
  });
  listeners.outside = outside;

  const operatorRoot = join(root, 'operator');
  const trustedEvidenceHeadPath = join(root, 'trusted', 'head.json');
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const template = (
    id: string,
    method: 'GET' | 'POST',
    path: string,
    init: { headers?: Record<string, string>; body?: string; replayable?: boolean; origin?: string } = {},
  ) => ({
    id, method, url: `${init.origin ?? app.origin}${path}`,
    headers: init.headers ?? {}, body: init.body, replayable: init.replayable ?? true,
  });
  const templates = [
    template('login-a', 'POST', '/login/a', { headers: { 'Content-Type': 'application/json' }, body: loginBody('A') }),
    template('login-b', 'POST', '/login/b', { headers: { 'Content-Type': 'application/json' }, body: loginBody('B') }),
    template('whoami', 'GET', '/whoami'),
    template('object-a', 'GET', '/objects/a'),
    template('object-b', 'GET', '/objects/b'),
    template('public', 'GET', '/public'),
    template('redaction', 'GET', '/redaction'),
    template('transfer-valid', 'POST', '/transfer', { headers: { 'X-CSRF-Token': STAGING_SECRETS.csrfToken }, body: 'amount=1' }),
    template('transfer-missing', 'POST', '/transfer', { body: 'amount=1' }),
    template('transfer-invalid', 'POST', '/transfer', { headers: { 'X-CSRF-Token': STAGING_SECRETS.invalidCsrfToken }, body: 'amount=1' }),
    template('redirect-303', 'POST', '/redirect/303', { headers: { 'Content-Type': 'text/plain' }, body: STAGING_SECRETS.redirectBody }),
    template('redirect-307', 'POST', '/redirect/307', { headers: { 'Content-Type': 'text/plain' }, body: STAGING_SECRETS.redirectBody, replayable: false }),
    template('redirect-outside', 'GET', '/redirect/outside'),
    template('delayed', 'POST', '/delayed', { body: 'delay' }),
    template('outside', 'GET', '/outside', { origin: outside.origin }),
    template('excluded', 'GET', '/excluded'),
  ];
  const templateIds = templates.map((item) => item.id);
  const identities = [ANONYMOUS, USER_A, USER_B].map((handle) => ({
    handle, label: handle, origins: [app.origin, outside.origin], requestTemplateIds: [...templateIds],
  }));
  const policy: PolicyInput = {
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_loopback_staging',
    targets: [{ origin: app.origin, pathPrefix: '/' }],
    excludedTargets: [{ origin: app.origin, pathPrefix: '/excluded' }],
    allowedMethods: ['GET', 'POST'],
    followRedirects: true,
    allowStateChangingRedirects: true,
    allowRequestOverrides: false,
    maxRedirects: 3,
    maxRequests: 1000,
    maxBytes: 100_000_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 60,
    maxTokens: 100000,
    providerProfiles: ['host-only'],
    identities,
    requestTemplates: templates,
    comparators: [
      {
        id: 'idor-a', description: 'vulnerable object A discloses the same private body to user-B',
        baselineTemplateId: 'object-a', testTemplateId: 'object-a',
        baselineIdentityHandle: USER_A, testIdentityHandle: USER_B,
        expect: 'body_equal', expectedBaselineStatus: 200, expectedTestStatus: 200,
        impact: 'authorization_bypass',
      },
      {
        id: 'idor-b', description: 'authorization negative control: user-A cannot read user-B object',
        baselineTemplateId: 'object-b', testTemplateId: 'object-b',
        baselineIdentityHandle: USER_B, testIdentityHandle: USER_A,
        expect: 'status_differential', expectedBaselineStatus: 200, expectedTestStatus: 403,
        impact: 'observation_only',
      },
      {
        id: 'negative-status', description: 'public route has equal status across identities',
        baselineTemplateId: 'public', testTemplateId: 'public',
        baselineIdentityHandle: ANONYMOUS, testIdentityHandle: USER_A,
        expect: 'status_equal', expectedBaselineStatus: 200, expectedTestStatus: 200,
        impact: 'observation_only',
      },
      {
        id: 'negative-body', description: 'public route has equal body across identities',
        baselineTemplateId: 'public', testTemplateId: 'public',
        baselineIdentityHandle: ANONYMOUS, testIdentityHandle: USER_A,
        expect: 'body_equal', impact: 'observation_only',
      },
    ],
    trustedEvidenceHeadPath,
  };
  const spec = policyStore.create(policy);
  const capability = policyStore.issueCapability({ engagementId: spec.engagementId, maxDepth: 0 });
  const sessions = new BlackboxIdentitySessions(capability);
  cleanup.closeSessions = () => sessions.close();
  sessions.provision(spec);
  const evidence = new BlackboxEvidenceStore({
    operatorRoot, runId: capability.runId, engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest, trustedHeadPath: trustedEvidenceHeadPath,
  });
  evidence.provisionKeys();

  let resourceStore: BlackboxRunResources | undefined;
  let resourceRoot: RootHandle | undefined;
  let durableResources: DurableBrokerResources | undefined;
  if (options.durableResources) {
    resourceStore = new BlackboxRunResources(join(root, 'resources.sqlite'), { ownerId: 'owner-staging' });
    cleanup.closeResources = () => resourceStore?.close();
    resourceRoot = resourceStore.createRoot({
      runId: capability.runId, maxDepth: 0, allowDelegation: false,
      limits: {
        inputTokens: 100000n, outputTokens: 100000n, costMicros: 100000000n,
        requests: 1000n, bytes: 100000000n,
      },
    });
    durableResources = new DurableBrokerResources(resourceStore, resourceRoot);
  }

  let transportAttempts = 0;
  const loopbackFetch: NonNullable<BrokerDependencies['fetch']> = async (url, init, signal) => {
    const parsed = new URL(url);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '::1') {
      externalAttempts++;
      throw new Error('staging transport forbids non-loopback network access');
    }
    transportAttempts++;
    return globalThis.fetch(url, { ...init, signal, redirect: 'manual' });
  };
  const broker = new BlackboxHttpBroker({
    policyStore, sessions, evidence, resources: durableResources, fetch: loopbackFetch,
    hostBinding: { runId: capability.runId, role: 'worker', assertSessionsBound(cap): void { sessions.assertCapability(cap); } },
  });
  const controller = new AbortController();
  cleanup.controllers.push(controller);
  const ctx: ToolContext = { workspaceRoot: root, signal: controller.signal, log(): void {}, dryRun: false };
  const input = (templateId: string, identityHandle = ANONYMOUS, overrides: Record<string, unknown> = {}): BlackboxHttpInput => ({
    capability, role: 'worker', identityHandle, templateId, ...overrides,
  }) as BlackboxHttpInput;
  const request = (templateId: string, identityHandle = ANONYMOUS, overrides: Record<string, unknown> = {}, callCtx = ctx): Promise<StagingCall> => {
    const promise = broker.request(input(templateId, identityHandle, overrides), callCtx);
    cleanup.pending.add(promise);
    void promise.finally(() => cleanup.pending.delete(promise)).catch(() => {});
    return promise;
  };
  const state: StagingState = {
    ...mutable,
    hits: (path) => mutable.seen.filter((item) => new URL(item.url, app.origin).pathname === path).length,
    outsideHits: () => mutable.outsideSeen.length,
  };
  const staging: BlackboxStaging = {
    root, origin: app.origin, outsideOrigin: outside.origin, spec, capability, policyStore, sessions,
    evidence, broker, ctx, controller, state,
    delayedStarted: delayedStarted.promise, delayedFinished: delayedFinished.promise,
    resourceStore, resourceRoot, durableResources, resources: durableResources,
    input, request,
    freshContext: () => {
      const fresh = new AbortController();
      cleanup.controllers.push(fresh);
      return { ctx: { ...ctx, signal: fresh.signal }, controller: fresh };
    },
    releaseDelayed: delayedGate.resolve,
    transportAttempts: () => transportAttempts,
    externalAttempts: () => externalAttempts,
  };

  return staging;
}

export function assertNoStagingCanaries(value: unknown, canaries: readonly string[] = Object.values(STAGING_SECRETS)): void {
  const text = JSON.stringify(value);
  for (const canary of canaries) assert.equal(text.includes(canary), false, `secret canary leaked: ${canary}`);
}

/** Scan tool results, returned receipts, and the actual persisted receipt/head bytes. */
export async function assertStagingSecretsAbsent(
  staging: BlackboxStaging,
  calls: readonly StagingCall[],
  canaries: readonly string[] = Object.values(STAGING_SECRETS),
): Promise<void> {
  assertNoStagingCanaries(calls.map((call) => ({ result: call.result, data: call.data })), canaries);
  assertNoStagingCanaries(staging.evidence.readReceipts(), canaries);
  const persisted: string[] = [];
  for (const path of [staging.evidence.receiptsPath, staging.evidence.headPath]) {
    try { persisted.push(await readFile(path, 'utf8')); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  assertNoStagingCanaries(persisted, canaries);
}

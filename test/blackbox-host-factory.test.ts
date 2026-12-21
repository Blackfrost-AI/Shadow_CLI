import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { Budget } from '../src/agent/budget.js';
import { makeConductorDispatcher } from '../src/agent/conductorDispatcher.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import {
  blackboxResultSchema,
  type BlackboxResult,
  type EngagementSpec,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { BlackboxEvidenceStore } from '../src/security/blackbox/evidence.js';
import {
  makeBlackboxHostHandlerWithAdapters,
  type BlackboxHostFactoryDeps,
  type BlackboxHostRuntime,
  type BlackboxProvisionedRun,
} from '../src/security/blackbox/hostFactory.js';
import { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import { BlackboxRunResources, zeroUsage } from '../src/security/blackbox/resources.js';
import type { BlackboxRuntimeOptions } from '../src/security/blackbox/runtime.js';
import type { Tool, ToolContext, ToolResult } from '../src/tools/types.js';
import { ok } from '../src/tools/types.js';

const NOW = Date.now();
const ctx = {
  workspaceRoot: '/unused', signal: new AbortController().signal, dryRun: false, log: () => {},
} as ToolContext;

function capability(char = 'a'): RunCapability {
  return {
    version: 'blackbox-v1', runId: `run_${char.repeat(32)}`, engagementId: 'engagement_host_test',
    policyGeneration: 3, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
    issuedAt: 1, expiresAt: NOW + 60_000, maxDepth: 0, publicKeyId: 'key', signature: 'aa',
  };
}

function specFor(cap: RunCapability): EngagementSpec {
  return {
    version: 'blackbox-v1', engagementId: cap.engagementId, operatorRoot: '/operator',
    policyGeneration: cap.policyGeneration, policyDigest: cap.policyDigest,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }], excludedTargets: [],
    allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false,
    allowRequestOverrides: false, maxRedirects: 0, maxRequests: 10, maxBytes: 10000,
    maxRounds: 1, maxDepth: 0, maxWallClockSec: 60, maxTokens: 1000,
    providerProfiles: ['thinker-approved', 'worker-approved', 'verifier-approved'],
    identities: [{ handle: 'identity_a', label: 'A', origins: ['https://target.test'], requestTemplateIds: ['baseline', 'test'] }],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: 'https://target.test/baseline', headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: 'https://target.test/test', headers: {}, replayable: true },
    ],
    comparators: [{
      id: 'cmp_host', description: 'host comparator', baselineTemplateId: 'baseline', testTemplateId: 'test',
      baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a', expect: 'status_differential', impact: 'observation_only',
    }],
    trustedEvidenceHeadPath: '/trusted/head.json',
  };
}

const roleProfiles = {
  thinker: 'thinker-approved', worker: 'worker-approved', verifier: 'verifier-approved',
} as const;

function envelope(cap = capability(), comparatorIds = ['cmp_host']) {
  return { version: 'blackbox-v1' as const, capability: cap, task: 'host task', comparatorIds };
}

function unusedData(): BlackboxHostFactoryDeps['data'] {
  const unexpected = async (): Promise<never> => { throw new Error('unexpected data adapter call'); };
  return {
    submitClaim: unexpected, projectReceipts: unexpected, projectClaims: unexpected,
    preflightComparator: unexpected, resolveComparator: unexpected,
  };
}

function fakeDeps(cap = capability()): BlackboxHostFactoryDeps {
  const spec = specFor(cap);
  return {
    policyStore: { authorize: () => spec } as unknown as BlackboxPolicyStore,
    roleProfiles,
    resolveProfile: async (): Promise<never> => { throw new Error('unexpected profile resolution'); },
    data: unusedData(),
    accounting: { estimate: () => zeroUsage(), actual: () => zeroUsage() },
    provisionRun: async () => undefined,
  };
}

function legacyFixture() {
  const calls: ConductorInput[] = [];
  const legacy = {
    name: 'conductor', description: 'legacy', risk: 'read', inputSchema: z.any(),
    run: async (input: ConductorInput): Promise<ToolResult<ConductorResult>> => {
      calls.push(input);
      return ok('conductor', 'read', 0, 'legacy', {} as ConductorResult);
    },
  } as Tool<ConductorInput, ConductorResult>;
  return { legacy, calls };
}

function unusedAdapters() {
  let creates = 0;
  let runs = 0;
  return {
    adapters: {
      createRuntime: async (): Promise<BlackboxHostRuntime> => { creates++; throw new Error('unexpected runtime creation'); },
      runConductor: async (): Promise<BlackboxResult> => { runs++; throw new Error('unexpected conductor call'); },
    },
    counts: () => ({ creates, runs }),
  };
}

test('missing factory, identity, provider, and provisioning dependencies fail closed before runtime creation', async () => {
  const cases: Array<{ name: string; mutate: (deps: BlackboxHostFactoryDeps) => void; input?: ReturnType<typeof envelope> }> = [
    { name: 'policy', mutate: (deps) => { deps.policyStore = undefined as unknown as BlackboxPolicyStore; } },
    { name: 'data', mutate: (deps) => { deps.data = undefined as unknown as BlackboxHostFactoryDeps['data']; } },
    { name: 'accounting', mutate: (deps) => { deps.accounting = undefined as unknown as BlackboxHostFactoryDeps['accounting']; } },
    { name: 'provider mapping', mutate: (deps) => { deps.roleProfiles = { ...roleProfiles, worker: 'model-selected' }; } },
    { name: 'identities', mutate: (deps) => {
      const spec = specFor(capability());
      (spec as { identities: unknown[] }).identities = [];
      deps.policyStore = { authorize: () => spec } as unknown as BlackboxPolicyStore;
    } },
    { name: 'provisioned root', mutate: (deps) => { deps.provisionRun = async () => undefined; } },
  ];
  for (const item of cases) {
    const deps = fakeDeps();
    item.mutate(deps);
    const { adapters, counts } = unusedAdapters();
    const handler = makeBlackboxHostHandlerWithAdapters(deps, adapters);
    const result = await handler(item.input ?? envelope(), ctx);
    assert.equal(result.ok, false, item.name);
    assert.equal(result.error?.code, 'blackbox_unavailable', item.name);
    assert.deepEqual(counts(), { creates: 0, runs: 0 }, item.name);
    assert.equal(JSON.stringify(result).includes('unexpected'), false, item.name);
  }
});

test('capability authentication and comparator selection happen before provisioning and never fall back', async () => {
  for (const mode of ['capability', 'comparator'] as const) {
    const cap = capability(mode === 'capability' ? 'a' : 'b');
    const deps = fakeDeps(cap);
    let provisions = 0;
    deps.provisionRun = async () => { provisions++; return undefined; };
    if (mode === 'capability') {
      deps.policyStore = { authorize: () => { throw new Error('secret adapter detail'); } } as unknown as BlackboxPolicyStore;
    }
    const { adapters, counts } = unusedAdapters();
    const { legacy, calls } = legacyFixture();
    const dispatcher = makeConductorDispatcher({
      legacy,
      blackbox: makeBlackboxHostHandlerWithAdapters(deps, adapters),
    });
    const result = await dispatcher.run(envelope(cap, mode === 'comparator' ? ['model-selected'] : ['cmp_host']), ctx);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, mode === 'capability' ? 'capability_denied' : 'comparator_denied');
    assert.equal(result.summary.includes('secret adapter detail'), false);
    assert.equal(provisions, 0);
    assert.equal(calls.length, 0);
    assert.deepEqual(counts(), { creates: 0, runs: 0 });
  }
});

test('dry-run and versionless/legacy dispatch never invoke hardened provisioning', async () => {
  const deps = fakeDeps();
  let authorizations = 0;
  let provisions = 0;
  const originalAuthorize = deps.policyStore.authorize.bind(deps.policyStore);
  deps.policyStore.authorize = ((...args: Parameters<BlackboxPolicyStore['authorize']>) => {
    authorizations++;
    return originalAuthorize(...args);
  }) as BlackboxPolicyStore['authorize'];
  deps.provisionRun = async () => { provisions++; return undefined; };
  const handler = makeBlackboxHostHandlerWithAdapters(deps, unusedAdapters().adapters);
  const dry = await handler(envelope(), { ...ctx, dryRun: true });
  assert.equal(dry.error?.code, 'dry_run_denied');
  assert.equal(authorizations, 0);

  const { legacy, calls } = legacyFixture();
  const dispatcher = makeConductorDispatcher({ legacy, blackbox: handler });
  assert.equal((await dispatcher.run({ prompt: 'versionless' }, ctx)).ok, true);
  assert.equal((await dispatcher.run({ version: 'legacy-v1', prompt: 'explicit' }, ctx)).ok, true);
  assert.deepEqual(calls.map((input) => input.prompt), ['versionless', 'explicit']);
  assert.equal(provisions, 0);
});

test('cross-run resource root is rejected and provisioned cleanup still runs', async () => {
  const cap = capability('d');
  const deps = fakeDeps(cap);
  let closes = 0;
  const other = capability('e');
  const provisioned = {
    evidence: { runId: cap.runId, engagementId: cap.engagementId, policyGeneration: cap.policyGeneration, policyDigest: cap.policyDigest },
    resources: { snapshot: () => { throw new Error('must not reach snapshot'); } },
    root: { rootId: 'root_cross', runId: other.runId, rootSecret: 'secret' },
    rootBudget: {},
    close: () => { closes++; },
  } as unknown as BlackboxProvisionedRun;
  deps.provisionRun = async () => provisioned;
  const { adapters, counts } = unusedAdapters();
  const result = await makeBlackboxHostHandlerWithAdapters(deps, adapters)(envelope(cap), ctx);
  assert.equal(result.error?.code, 'binding_denied');
  assert.equal(closes, 1);
  assert.deepEqual(counts(), { creates: 0, runs: 0 });
});

interface RealFixture {
  deps: BlackboxHostFactoryDeps;
  cap: RunCapability;
  spec: EngagementSpec;
  options: () => BlackboxRuntimeOptions | undefined;
  captureOptions: (options: BlackboxRuntimeOptions) => void;
  closes: () => number;
}

function realFixture(t: { after: (fn: () => void) => void }, provisionKeys = true): RealFixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-host-factory-test-')));
  const operatorRoot = join(base, 'operator');
  const policyStore = new BlackboxPolicyStore(operatorRoot);
  const spec = policyStore.create({
    version: 'blackbox-v1', engagementId: 'engagement_host_test', operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }], excludedTargets: [],
    allowedMethods: ['GET'], followRedirects: false, allowStateChangingRedirects: false,
    allowRequestOverrides: false, maxRedirects: 0, maxRequests: 20, maxBytes: 100000,
    maxRounds: 1, maxDepth: 0, maxWallClockSec: 60, maxTokens: 100000,
    providerProfiles: Object.values(roleProfiles),
    identities: [{ handle: 'identity_a', label: 'Identity A', origins: ['https://target.test'], requestTemplateIds: ['baseline', 'test'] }],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: 'https://target.test/baseline', headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: 'https://target.test/test', headers: {}, replayable: true },
    ],
    comparators: [{ id: 'cmp_host', description: 'Host comparator', baselineTemplateId: 'baseline', testTemplateId: 'test', baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a', expect: 'status_differential', impact: 'observation_only' }],
    trustedEvidenceHeadPath: join(base, 'trusted', 'head.json'),
  });
  const cap = policyStore.issueCapability({ engagementId: spec.engagementId, maxDepth: 0 });
  const evidence = new BlackboxEvidenceStore({
    operatorRoot, runId: cap.runId, engagementId: spec.engagementId,
    policyGeneration: spec.policyGeneration, policyDigest: spec.policyDigest,
    trustedHeadPath: spec.trustedEvidenceHeadPath,
  });
  if (provisionKeys) evidence.provisionKeys();
  const resources = new BlackboxRunResources(join(base, 'resources.db'));
  const root = resources.createRoot({
    runId: cap.runId, maxDepth: 0, allowDelegation: false,
    limits: { inputTokens: 1000000n, outputTokens: 1000000n, costMicros: 1000000000n, requests: 1000n, bytes: 10000000n },
  });
  const rootBudget = new Budget({ maxIterations: 0 }, 'shared', {}, Date.now());
  let options: BlackboxRuntimeOptions | undefined;
  let closes = 0;
  const deps = fakeDeps(cap);
  deps.policyStore = policyStore;
  deps.provisionRun = async (input) => {
    assert.equal(input.capability.runId, cap.runId);
    assert.deepEqual(input.comparatorIds, ['cmp_host']);
    return {
      evidence, resources, root, rootBudget,
      close: () => { closes++; },
    };
  };
  t.after(() => {
    resources.close();
    rmSync(base, { recursive: true, force: true });
  });
  return { deps, cap, spec, options: () => options, captureOptions: (captured) => { options = captured; }, closes: () => closes };
}

function fakeAdapters(fixture: RealFixture, mutateResult?: (result: BlackboxResult) => BlackboxResult) {
  let creates = 0;
  let runs = 0;
  let runtimeCloses = 0;
  const adapters = {
    createRuntime: async (options: BlackboxRuntimeOptions): Promise<BlackboxHostRuntime> => {
      creates++;
      fixture.captureOptions(options);
      assert.equal(options.capability.runId, fixture.cap.runId);
      assert.equal(options.root.runId, fixture.cap.runId);
      assert.equal(options.evidence.runId, fixture.cap.runId);
      assert.equal(options.data, fixture.deps.data);
      assert.equal(options.accounting, fixture.deps.accounting);
      return { spec: fixture.spec, close: () => { runtimeCloses++; } };
    },
    runConductor: async (_runtime: BlackboxHostRuntime, input: { comparatorIds: readonly string[] }): Promise<BlackboxResult> => {
      runs++;
      assert.deepEqual(input.comparatorIds, ['cmp_host']);
      const options = fixture.options()!;
      const verification = options.evidence.verify();
      assert.equal(verification.valid, true);
      const result: BlackboxResult = {
        version: 'blackbox-v1', runId: fixture.cap.runId, engagementId: fixture.spec.engagementId,
        policyGeneration: fixture.spec.policyGeneration, policyDigest: fixture.spec.policyDigest,
        executionStatus: 'completed', verificationStatus: 'not_requested',
        findingIds: [], claimIds: [], receiptIds: options.evidence.readReceipts().map((receipt) => receipt.receiptId),
        evidenceHead: verification.head,
        roster: (Object.keys(roleProfiles) as Array<keyof typeof roleProfiles>).map((role) => ({
          role, providerProfile: roleProfiles[role], provider: 'fake', model: `model-${role}`,
        })),
        denials: [],
        resourceUsage: { requests: 0, bytes: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, costConfidence: 'known', survivingSideEffects: [] },
        answer: 'target-answer-canary',
      };
      return mutateResult ? mutateResult(result) : result;
    },
  };
  return { adapters, counts: () => ({ creates, runs, runtimeCloses }) };
}

test('successful fake runtime returns a canonical bound BlackboxResult with summaryOnly and cleans up', async (t) => {
  const fixture = realFixture(t);
  const { adapters, counts } = fakeAdapters(fixture);
  const handler = makeBlackboxHostHandlerWithAdapters(fixture.deps, adapters);
  const result = await handler(envelope(fixture.cap), ctx);
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.summaryOnly, true);
  assert.equal(result.summary.includes('target-answer-canary'), false);
  const data = blackboxResultSchema.parse(result.data);
  assert.equal(data.runId, fixture.cap.runId);
  assert.equal(data.policyDigest, fixture.spec.policyDigest);
  assert.deepEqual(data.roster.map((entry) => entry.providerProfile), Object.values(roleProfiles));
  assert.deepEqual(counts(), { creates: 1, runs: 1, runtimeCloses: 1 });
  assert.equal(fixture.closes(), 1);

  const replay = await handler(envelope(fixture.cap), ctx);
  assert.equal(replay.error?.code, 'capability_denied');
  assert.deepEqual(counts(), { creates: 1, runs: 1, runtimeCloses: 1 });
  assert.equal(fixture.closes(), 1);
});

test('missing evidence keys and cross-run fake results fail closed with cleanup', async (t) => {
  const missingKeys = realFixture(t, false);
  const missingAdapters = fakeAdapters(missingKeys);
  const unavailable = await makeBlackboxHostHandlerWithAdapters(missingKeys.deps, missingAdapters.adapters)(envelope(missingKeys.cap), ctx);
  assert.equal(unavailable.error?.code, 'blackbox_unavailable');
  assert.deepEqual(missingAdapters.counts(), { creates: 0, runs: 0, runtimeCloses: 0 });
  assert.equal(missingKeys.closes(), 1);

  const crossRun = realFixture(t);
  const crossAdapters = fakeAdapters(crossRun, (result) => ({ ...result, runId: capability('f').runId }));
  const invalid = await makeBlackboxHostHandlerWithAdapters(crossRun.deps, crossAdapters.adapters)(envelope(crossRun.cap), ctx);
  assert.equal(invalid.error?.code, 'invalid_blackbox_result');
  assert.equal(invalid.data, undefined);
  assert.deepEqual(crossAdapters.counts(), { creates: 1, runs: 1, runtimeCloses: 1 });
  assert.equal(crossRun.closes(), 1);
});

test('main is embeddable without import side effects while direct CLI startup is preserved', () => {
  const nodeArgs = ['--import', 'tsx/esm'] as const;
  const imported = execFileSync(process.execPath, [
    ...nodeArgs, '--input-type=module', '--eval',
    "process.argv = [process.execPath, 'host', '--json']; const module = await import('./src/index.ts'); process.stdout.write(typeof module.main);",
  ], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(imported.trim(), 'function');
  const direct = execFileSync(process.execPath, [...nodeArgs, 'src/index.ts', '--version'], {
    cwd: process.cwd(), encoding: 'utf8',
  });
  assert.match(direct, /^shadow \d+\./);
});

test('durable host replay returns the first validated result without a second runtime or cleanup', async (t) => {
  const fixture = realFixture(t);
  const { adapters, counts } = fakeAdapters(fixture);
  const provisioned = await fixture.deps.provisionRun({
    capability: fixture.cap,
    spec: fixture.spec,
    comparatorIds: ['cmp_host'],
    ctx,
    now: Date.now(),
  });
  assert.ok(provisioned);
  let outcomeCalls = 0;
  let legacyCalls = 0;
  const cached: BlackboxResult[] = [];
  fixture.deps.provisionRun = async () => { legacyCalls++; throw new Error('legacy provisioning must not run'); };
  fixture.deps.provisionRunOutcome = async () => {
    outcomeCalls++;
    if (outcomeCalls === 1) return { kind: 'provisioned', run: provisioned };
    assert.ok(cached[0]);
    return { kind: 'replay', result: cached[0]! };
  };
  const handler = makeBlackboxHostHandlerWithAdapters(fixture.deps, adapters);
  const first = await handler(envelope(fixture.cap), ctx);
  assert.equal(first.ok, true, first.summary);
  cached.push(blackboxResultSchema.parse(first.data));
  const replay = await handler(envelope(fixture.cap), ctx);
  assert.equal(replay.ok, true, replay.summary);
  assert.deepEqual(blackboxResultSchema.parse(replay.data), cached[0]);
  assert.equal(outcomeCalls, 2);
  assert.equal(legacyCalls, 0);
  assert.deepEqual(counts(), { creates: 1, runs: 1, runtimeCloses: 1 });
  assert.equal(fixture.closes(), 1);
});

test('durable completion supplies the validated result before cleanup finalizes the registry', async (t) => {
  const fixture = realFixture(t);
  const provisioned = await fixture.deps.provisionRun({
    capability: fixture.cap,
    spec: fixture.spec,
    comparatorIds: ['cmp_host'],
    ctx,
    now: Date.now(),
  });
  assert.ok(provisioned);
  const events: string[] = [];
  const complete = provisioned.complete?.bind(provisioned);
  provisioned.complete = (result) => {
    events.push('complete');
    return complete?.(result);
  };
  const close = provisioned.close?.bind(provisioned);
  provisioned.close = () => {
    events.push('close');
    return close?.();
  };
  fixture.deps.provisionRunOutcome = async () => ({ kind: 'provisioned', run: provisioned });
  const { adapters } = fakeAdapters(fixture);
  const createRuntime = adapters.createRuntime;
  adapters.createRuntime = async (options) => {
    const runtime = await createRuntime(options);
    const closeRuntime = runtime.close.bind(runtime);
    runtime.close = () => {
      events.push('runtimeClose');
      return closeRuntime();
    };
    return runtime;
  };
  const result = await makeBlackboxHostHandlerWithAdapters(fixture.deps, adapters)(envelope(fixture.cap), ctx);
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(events, ['runtimeClose', 'complete', 'close']);
});

test('direct Bun startup preserves the compiled-binary execution marker', (t) => {
  const direct = spawnSync('bun', ['src/index.ts', '--version'], {
    cwd: process.cwd(), encoding: 'utf8',
  });
  if ((direct.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    t.skip('Bun is not installed');
    return;
  }
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^shadow \d+\./);
});

test('durable replay returns the identical cached result before provisioning or runtime work', async () => {
  const cap = capability('9');
  const spec = specFor(cap);
  const cached: BlackboxResult = {
    version: 'blackbox-v1', runId: cap.runId, engagementId: cap.engagementId,
    policyGeneration: cap.policyGeneration, policyDigest: cap.policyDigest,
    executionStatus: 'completed', verificationStatus: 'not_requested',
    findingIds: [], claimIds: [], receiptIds: [], roster: [], denials: [],
    resourceUsage: {
      requests: 0, bytes: 0, inputTokens: 0, outputTokens: 0,
      costUSD: 0, costConfidence: 'known', survivingSideEffects: [],
    },
    answer: 'durable cached answer',
  };
  const deps = fakeDeps(cap);
  let legacyCalls = 0;
  let receivedTask: string | undefined;
  let receivedRequest: unknown;
  deps.provisionRun = async () => { legacyCalls++; throw new Error('legacy provisioning must not run'); };
  deps.provisionRunOutcome = async (input) => {
    receivedTask = input.task;
    receivedRequest = input.request;
    return { kind: 'replay', result: cached };
  };
  const { adapters, counts } = unusedAdapters();
  const result = await makeBlackboxHostHandlerWithAdapters(deps, adapters)(envelope(cap), ctx);
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(blackboxResultSchema.parse(result.data), cached);
  assert.equal(legacyCalls, 0);
  assert.deepEqual(counts(), { creates: 0, runs: 0 });
  assert.equal(receivedTask, 'host task');
  assert.deepEqual(receivedRequest, { task: 'host task', comparatorIds: ['cmp_host'] });
  assert.equal(spec.engagementId, cap.engagementId);
});

test('durable provisioning rejection never invokes legacy fallback or runtime creation', async () => {
  const cap = capability('8');
  const deps = fakeDeps(cap);
  let legacyCalls = 0;
  deps.provisionRun = async () => { legacyCalls++; throw new Error('legacy fallback must not run'); };
  deps.provisionRunOutcome = async () => {
    throw Object.assign(new Error('secret recovery detail'), { code: 'capability_denied' });
  };
  const { adapters, counts } = unusedAdapters();
  const result = await makeBlackboxHostHandlerWithAdapters(deps, adapters)(envelope(cap), ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'capability_denied');
  assert.equal(JSON.stringify(result).includes('secret recovery detail'), false);
  assert.equal(legacyCalls, 0);
  assert.deepEqual(counts(), { creates: 0, runs: 0 });
});

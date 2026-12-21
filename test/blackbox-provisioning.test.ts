import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Budget } from '../src/agent/budget.js';
import { makeConductorDispatcher } from '../src/agent/conductorDispatcher.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import type { ResolvedModelProfile } from '../src/agent/modelProfiles.js';
import {
  canonicalJson,
  resolveBlackboxClaimHeadPath,
  resolveBlackboxEvidenceHeadPath,
  sha256,
  signedHeadSchema,
  type BlackboxResult,
  type EngagementSpec,
  type RunCapability,
} from '../src/security/blackbox/contract.js';
import { signedClaimHeadSchema } from '../src/security/blackbox/claims.js';
import {
  BlackboxProductionProvisioner,
  BlackboxProvisioningError,
  makeBlackboxProductionHostHandler,
  type BlackboxProductionProvisioningOptions,
} from '../src/security/blackbox/provisioning.js';
import type { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import {
  openProductionTrust,
  provisionProductionTrust,
  type ProductionTrustComposition,
} from '../src/security/blackbox/productionTrust.js';
import { zeroUsage } from '../src/security/blackbox/resources.js';
import type { BlackboxRole } from '../src/security/blackbox/roles.js';
import { BlackboxRunRegistry } from '../src/security/blackbox/runRegistry.js';
import { BlackboxRuntime } from '../src/security/blackbox/runtime.js';
import type { Tool, ToolContext, ToolResult } from '../src/tools/types.js';

const roleProfiles = {
  thinker: 'thinker-approved',
  worker: 'worker-approved',
  verifier: 'verifier-approved',
} as const;

function temporaryDirectory(t: { after: (fn: () => void) => void }): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-provisioning-test-')));
  // Crash helpers are spawned as standalone .ts files. Outside the repository
  // they need an explicit ESM package scope for top-level await.
  writeFileSync(join(base, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function profile(reference: string, role: BlackboxRole): ResolvedModelProfile {
  return {
    profile: reference,
    provider: 'provisioning-test',
    model: `model-${role}`,
    fingerprint: `fingerprint-${role}`,
    client: {
      name: 'provisioning-test',
      estimateTokens: () => 1,
      async *send() { /* no provider traffic in provisioning tests */ },
    },
    policy: { contextBudget: 100_000, triggerRatio: 0.95, keepLastTurns: 6 },
    maxOutputTokens: 128,
  };
}

interface Fixture {
  base: string;
  operatorRoot: string;
  trustedRoot: string;
  workspaceRoot: string;
  keyRoot: string;
  productionTrust: ProductionTrustComposition;
  policyStore: BlackboxPolicyStore;
  spec: EngagementSpec;
  options: BlackboxProductionProvisioningOptions;
  input: (capability: RunCapability) => Parameters<BlackboxProductionProvisioner['provisionRun']>[0];
  capability: () => RunCapability;
  credentialCloses: () => number;
  reopen: () => void;
}

function fixture(t: { after: (fn: () => void) => void }, options: {
  exactPaths?: boolean;
  provisionCredentials?: BlackboxProductionProvisioningOptions['provisionCredentials'];
} = {}): Fixture {
  const base = temporaryDirectory(t);
  const workspaceRoot = join(base, 'workspace');
  const operatorRoot = join(base, 'operator');
  const trustRoot = join(base, 'anchor-trust');
  const keyRoot = join(base, 'key');
  const pinRoot = join(base, 'pin');
  const trustedRoot = join(base, 'heads');
  const now = () => Date.now();
  const productionTrust = provisionProductionTrust({
    workspaceRoot,
    operatorRoot,
    trustRoot,
    keyRoot,
    pinRoot,
    epochId: sha256(canonicalJson({ fixture: base })),
    now,
  });
  const policyStore = productionTrust.createPolicyStore();
  const spec = policyStore.create({
    version: 'blackbox-v1',
    engagementId: 'engagement_production_provisioning',
    operatorRoot,
    targets: [{ origin: 'https://target.test', pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 20,
    maxBytes: 100_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 300,
    maxTokens: 1000,
    maxCostUSD: 5,
    providerProfiles: Object.values(roleProfiles),
    identities: [{
      handle: 'identity_a', label: 'Identity A', origins: ['https://target.test'],
      requestTemplateIds: ['baseline', 'test'],
    }],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: 'https://target.test/baseline', headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: 'https://target.test/test', headers: {}, replayable: true },
    ],
    comparators: [{
      id: 'cmp', description: 'Host comparator', baselineTemplateId: 'baseline', testTemplateId: 'test',
      baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_a',
      expect: 'status_differential', impact: 'observation_only',
    }],
    trustedEvidenceHeadPath: options.exactPaths
      ? join(trustedRoot, 'evidence-head.json')
      : join(trustedRoot, 'evidence', '{runId}', 'head.json'),
    trustedClaimHeadPath: options.exactPaths
      ? join(trustedRoot, 'claim-head.json')
      : join(trustedRoot, 'claims', '{runId}', 'head.json'),
  });
  let credentialCloses = 0;
  const provisionCredentials = options.provisionCredentials ?? (async () => ({
    close: () => { credentialCloses++; },
  }));
  const provisioningOptions: BlackboxProductionProvisioningOptions = {
    policyStore,
    productionTrust,
    roleProfiles,
    resolveProfile: async (reference, role) => profile(reference, role),
    accounting: { estimate: () => zeroUsage(), actual: () => zeroUsage() },
    provisionCredentials,
    registryPath: join(base, 'registry', 'runs.sqlite'),
    resourceDirectory: join(base, 'resources'),
    workspaceRoot,
    now,
  };
  const ctx = {
    workspaceRoot,
    signal: new AbortController().signal,
    dryRun: false,
    log: () => {},
    rootBudget: new Budget({ maxIterations: 0 }, 'host', {}, Date.now()),
  } as ToolContext;
  const f: Fixture = {
    base, operatorRoot, trustedRoot, workspaceRoot, keyRoot, productionTrust, policyStore, spec,
    options: provisioningOptions,
    capability: () => f.policyStore.issueCapability({
      engagementId: spec.engagementId,
      maxDepth: 0,
      ttlMs: 120_000,
      now: Date.now(),
    }),
    credentialCloses: () => credentialCloses,
    input: (cap) => ({
      capability: cap,
      spec: f.policyStore.authorize(cap, Date.now()),
      comparatorIds: ['cmp'],
      ctx,
      now: Date.now(),
    }),
    reopen: () => {
      const reopened = openProductionTrust({ keyRoot, now });
      const reopenedPolicyStore = reopened.createPolicyStore();
      f.productionTrust = reopened;
      f.policyStore = reopenedPolicyStore;
      provisioningOptions.productionTrust = reopened;
      provisioningOptions.policyStore = reopenedPolicyStore;
    },
  };
  return f;
}

type ProvisionedRun = Awaited<ReturnType<BlackboxProductionProvisioner['provisionRun']>>;

async function closeRun(run: ProvisionedRun): Promise<void> {
  if (!run.close) throw new Error('production run cleanup is required');
  await run.close();
}

async function completeRun(run: ProvisionedRun): Promise<void> {
  if (!run.complete) throw new Error('production run completion is required');
  await run.complete();
}

function readHeads(f: Fixture, capability: RunCapability) {
  const evidencePath = resolveBlackboxEvidenceHeadPath(f.spec, capability.runId, true);
  const claimPath = resolveBlackboxClaimHeadPath(f.spec, capability.runId, true)!;
  return {
    evidencePath,
    claimPath,
    evidence: signedHeadSchema.parse(JSON.parse(readFileSync(evidencePath, 'utf8'))),
    claim: signedClaimHeadSchema.parse(JSON.parse(readFileSync(claimPath, 'utf8'))),
  };
}

test('request-aware provisioning durably replays and requires explicit recovery for unfinished runs', async (t) => {
  const f = fixture(t);
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const cap = f.capability();
  const base = f.input(cap);
  const request = { task: 'durable task', comparatorIds: base.comparatorIds };
  const input = { ...base, task: request.task, request };
  let resolutions = 0;
  const resolveProfile = f.options.resolveProfile;
  f.options.resolveProfile = async (reference, role) => {
    resolutions++;
    return resolveProfile(reference, role);
  };

  const first = await provisioner.provisionRunOutcome(input);
  assert.equal(first.kind, 'provisioned');
  if (first.kind !== 'provisioned') return;
  const result: BlackboxResult = {
    version: 'blackbox-v1', runId: cap.runId, engagementId: f.spec.engagementId,
    policyGeneration: f.spec.policyGeneration, policyDigest: f.spec.policyDigest,
    executionStatus: 'completed', verificationStatus: 'not_requested',
    findingIds: [], claimIds: [], receiptIds: [], roster: [], denials: [],
    resourceUsage: {
      requests: 0, bytes: 0, inputTokens: 0, outputTokens: 0,
      costUSD: 0, costConfidence: 'known', survivingSideEffects: [],
    },
    answer: 'durable replay answer',
  };
  await first.run.complete?.(result);
  await closeRun(first.run);
  const resolutionsAfterFirst = resolutions;
  const closesAfterFirst = f.credentialCloses();

  const replay = await provisioner.provisionRunOutcome(input);
  assert.equal(replay.kind, 'replay');
  if (replay.kind !== 'replay') return;
  assert.deepEqual(replay.result, result);
  assert.equal(resolutions, resolutionsAfterFirst, 'replay must not resolve profiles again');
  assert.equal(f.credentialCloses(), closesAfterFirst, 'replay must not provision credentials again');

  await assert.rejects(
    provisioner.provisionRunOutcome({
      ...input,
      task: 'different task',
      request: { ...request, task: 'different task' },
    }),
    /replay binding mismatch/i,
  );

  const unfinishedCap = f.capability();
  const unfinishedBase = f.input(unfinishedCap);
  const unfinishedRequest = { task: 'unfinished task', comparatorIds: unfinishedBase.comparatorIds };
  const unfinishedInput = { ...unfinishedBase, task: unfinishedRequest.task, request: unfinishedRequest };
  const registry = new BlackboxRunRegistry(f.options.registryPath!);
  registry.claimRequest(unfinishedCap, unfinishedRequest, Date.now());
  registry.close();
  await assert.rejects(
    provisioner.provisionRunOutcome(unfinishedInput),
    /explicit operator recovery/i,
  );

  const resumed = await provisioner.resumeRunOutcome(unfinishedInput, {
    phase: 'provisioning',
    proof: 'idempotent_provisioning',
    evidenceHash: sha256('explicit operator resume'),
  });
  assert.equal(resumed.kind, 'provisioned');
  if (resumed.kind === 'provisioned') await closeRun(resumed.run);
});

test('post-operation recovery denial preserves the durable registry row', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const base = f.input(capability);
  const request = { task: 'single-use recovery task', comparatorIds: base.comparatorIds };
  const input = { ...base, task: request.task, request };
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const outcome = await provisioner.provisionRunOutcome(input);
  assert.equal(outcome.kind, 'provisioned');
  if (outcome.kind !== 'provisioned') return;
  const run = outcome.run;
  const lease = run.resources.issueOperation(run.root);
  run.resources.reserve(lease, {
    role: 'worker', depth: 0, kind: 'http',
    estimate: { ...zeroUsage(), requests: 1n, bytes: 1n },
    requestHash: sha256('post-operation-recovery'),
  });
  run.resources.settle(lease, {
    actual: { ...zeroUsage(), requests: 1n, bytes: 1n, byteConfidence: 'known' },
    evidenceHash: sha256('post-operation-settlement'),
    remoteOutcome: 'completed',
  });
  // Do not call complete(): closing an uncompleted run records a durable
  // noncompleted outcome after real operation history, which is the recovery
  // boundary under test. Completed runs instead replay and are not resumable.
  await closeRun(run);
  const before = new DatabaseSync(f.options.registryPath!);
  const beforeRow = before.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId);
  before.close();

  await assert.rejects(provisioner.resumeRunOutcome(input, {
    phase: 'uncertain', proof: 'operator_confirmed', evidenceHash: sha256('post-operation recovery authorization'),
  }), /single-use|explicit operator recovery|capability/i);
  const after = new DatabaseSync(f.options.registryPath!);
  const afterRow = after.prepare('SELECT * FROM runs WHERE run_id=?').get(capability.runId);
  after.close();
  assert.deepEqual(afterRow, beforeRow);
});

test('request task/comparator disagreement is rejected before any production side effect', async (t) => {
  const f = fixture(t);
  let resolutions = 0;
  let credentials = 0;
  const resolveProfile = f.options.resolveProfile;
  f.options.resolveProfile = async (reference, role) => {
    resolutions++;
    return resolveProfile(reference, role);
  };
  f.options.provisionCredentials = async () => {
    credentials++;
    return { close: () => {} };
  };
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const capability = f.capability();
  const base = f.input(capability);
  const request = { task: 'canonical task', comparatorIds: ['cmp'] };

  await assert.rejects(
    provisioner.provisionRunOutcome({ ...base, task: 'substituted task', request }),
    (error: unknown) => error instanceof BlackboxProvisioningError && error.code === 'capability_denied',
  );
  await assert.rejects(
    provisioner.provisionRunOutcome({
      ...base,
      task: request.task,
      request: { ...request, comparatorIds: ['substituted'] },
    }),
    (error: unknown) => error instanceof BlackboxProvisioningError && error.code === 'capability_denied',
  );
  assert.equal(resolutions, 0);
  assert.equal(credentials, 0);
  assert.equal(existsSync(f.options.registryPath!), false, 'mismatch is rejected before durable registry creation');
});

test('unknown settled byte confidence prevents durable completion and replay', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const base = f.input(capability);
  const request = { task: 'quarantine task', comparatorIds: base.comparatorIds };
  const input = { ...base, task: request.task, request };
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const outcome = await provisioner.provisionRunOutcome(input);
  assert.equal(outcome.kind, 'provisioned');
  if (outcome.kind !== 'provisioned') return;
  const run = outcome.run;
  const lease = run.resources.issueOperation(run.root);
  run.resources.reserve(lease, {
    role: 'worker', depth: 0, kind: 'http',
    estimate: { ...zeroUsage(), requests: 1n, bytes: 1n },
    requestHash: sha256('unknown-byte-regression'),
  });
  const settlement = run.resources.settle(lease, {
    actual: { ...zeroUsage(), requests: 1n, bytes: 2n, byteConfidence: 'unknown' },
    evidenceHash: sha256('unknown-byte-settlement'),
    remoteOutcome: 'unknown',
  });
  assert.equal(settlement.withinCeilings, false);
  assert.equal(run.resources.snapshot(run.root).quarantineReason, 'actual_bytes_unknown');

  await run.complete?.({
    version: 'blackbox-v1', runId: capability.runId, engagementId: f.spec.engagementId,
    policyGeneration: f.spec.policyGeneration, policyDigest: f.spec.policyDigest,
    executionStatus: 'completed', verificationStatus: 'not_requested',
    findingIds: [], claimIds: [], receiptIds: [], roster: [], denials: [],
    resourceUsage: {
      requests: 1, bytes: 2, inputTokens: 0, outputTokens: 0,
      costUSD: 0, costConfidence: 'known', survivingSideEffects: [lease.operationId],
    },
    answer: 'must not durably complete with unknown bytes',
  });
  await assert.rejects(closeRun(run), /quarantine|active operations/i);
  const db = new DatabaseSync(f.options.registryPath!);
  const row = db.prepare('SELECT state,result_json FROM runs WHERE run_id=?').get(capability.runId) as unknown as {
    state: string;
    result_json: string | null;
  };
  db.close();
  assert.notEqual(row.state, 'completed');
  assert.equal(row.result_json, null);
  // Quarantine cleanup intentionally retains the registry/resource handles for
  // explicit recovery. No automatic retry or successful replay is permitted.
  await assert.rejects(provisioner.provisionRunOutcome(input), /database is locked|explicit operator recovery/i);
  const replayDb = new DatabaseSync(f.options.registryPath!);
  const replayRow = replayDb.prepare('SELECT state,result_json FROM runs WHERE run_id=?').get(capability.runId) as unknown as {
    state: string;
    result_json: string | null;
  };
  replayDb.close();
  assert.equal(replayRow.state, row.state);
  assert.equal(replayRow.result_json, null);
});

test('two sequential production runs use unique signed heads and roots without policy rotation', async (t) => {
  const f = fixture(t);
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const firstCapability = f.capability();
  const first = await provisioner.provisionRun(f.input(firstCapability));
  const firstHeads = readHeads(f, firstCapability);
  assert.equal(firstHeads.evidence.runId, firstCapability.runId);
  assert.equal(firstHeads.claim.runId, firstCapability.runId);
  assert.equal(first.evidence.verifySnapshot(Date.now()).head.sequence, -1);
  assert.equal(first.resources.snapshot(first.root).limits.requests, 20n);
  assert.equal(first.resources.snapshot(first.root).limits.inputTokens, 500n);
  assert.equal(first.resources.snapshot(first.root).limits.outputTokens, 500n);

  // Real runtime creation accepts the same resolved template path and shared references.
  const runtime = await BlackboxRuntime.create({
    policyStore: f.policyStore,
    capability: firstCapability,
    roleProfiles,
    resolveProfile: first.resolveProfile!,
    data: provisioner.data,
    accounting: f.options.accounting,
    evidence: first.evidence,
    resources: first.resources,
    root: first.root,
    rootBudget: first.rootBudget,
    evidenceReferences: first.evidenceReferences,
  });
  assert.equal(runtime.spec.policyDigest, f.spec.policyDigest);
  runtime.close();
  await closeRun(first);

  const secondCapability = f.capability();
  const second = await provisioner.provisionRun(f.input(secondCapability));
  const secondHeads = readHeads(f, secondCapability);
  assert.notEqual(first.root.rootId, second.root.rootId);
  assert.notEqual(firstHeads.evidencePath, secondHeads.evidencePath);
  assert.notEqual(firstHeads.claimPath, secondHeads.claimPath);
  assert.notEqual(canonicalJson(firstHeads.evidence), canonicalJson(secondHeads.evidence));
  assert.notEqual(canonicalJson(firstHeads.claim), canonicalJson(secondHeads.claim));
  assert.notEqual(firstHeads.evidence.signature, secondHeads.evidence.signature);
  assert.notEqual(firstHeads.claim.signature, secondHeads.claim.signature);
  assert.equal(f.policyStore.current().policyGeneration, f.spec.policyGeneration);
  assert.equal(f.policyStore.current().policyDigest, f.spec.policyDigest);
  await closeRun(second);
  assert.equal(f.credentialCloses(), 2);
});

test('concurrent production runs provision independently with unique heads and exact role profiles', async (t) => {
  const f = fixture(t);
  const capabilities = [f.capability(), f.capability()];
  const resolved: string[] = [];
  const options: BlackboxProductionProvisioningOptions = {
    ...f.options,
    resolveProfile: async (reference, role) => {
      resolved.push(`${role}:${reference}`);
      return profile(reference, role);
    },
  };
  const concurrentProvisioner = new BlackboxProductionProvisioner(options);
  const runs = await Promise.all(capabilities.map((capability) => concurrentProvisioner.provisionRun(f.input(capability))));
  const heads = capabilities.map((capability) => readHeads(f, capability));
  assert.equal(new Set(runs.map((run) => run.root.rootId)).size, 2);
  assert.equal(new Set(heads.map((head) => head.evidencePath)).size, 2);
  assert.equal(new Set(heads.map((head) => head.claimPath)).size, 2);
  assert.deepEqual(resolved.sort(), [
    'thinker:thinker-approved', 'thinker:thinker-approved',
    'verifier:verifier-approved', 'verifier:verifier-approved',
    'worker:worker-approved', 'worker:worker-approved',
  ].sort());
  await Promise.all(runs.map((run) => closeRun(run)));
});

test('actual process crash releases the lease and same-capability replay recovers the persisted root and heads', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const script = join(f.base, 'crash-provision.ts');
  const receipt = join(f.base, 'crash-receipt.json');
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs';
    import { BlackboxProductionProvisioner } from '${join(process.cwd(), 'src/security/blackbox/provisioning.ts')}';
    import { openProductionTrust } from '${join(process.cwd(), 'src/security/blackbox/productionTrust.ts')}';
    import { zeroUsage } from '${join(process.cwd(), 'src/security/blackbox/resources.ts')}';
    const capability = ${JSON.stringify(capability)};
    const productionTrust = openProductionTrust({ keyRoot: ${JSON.stringify(f.keyRoot)} });
    const policyStore = productionTrust.createPolicyStore();
    const roleProfiles = ${JSON.stringify(roleProfiles)};
    const provisioner = new BlackboxProductionProvisioner({
      policyStore, productionTrust, roleProfiles,
      resolveProfile: async (reference, role) => ({
        profile: reference, provider: 'crash-test', model: role,
        client: { name: 'crash-test', estimateTokens: () => 1, async *send() {} },
        policy: { contextBudget: 10000, triggerRatio: 0.9, keepLastTurns: 2 }, maxOutputTokens: 10,
      }),
      accounting: { estimate: () => zeroUsage(), actual: () => zeroUsage() },
      provisionCredentials: async () => ({ close: () => {} }),
      registryPath: ${JSON.stringify(f.options.registryPath)},
      resourceDirectory: ${JSON.stringify(f.options.resourceDirectory)},
    });
    const now = Date.now();
    const run = await provisioner.provisionRun({
      capability, spec: policyStore.authorize(capability, now), comparatorIds: ['cmp'], now,
      ctx: { workspaceRoot: ${JSON.stringify(f.workspaceRoot)}, signal: new AbortController().signal, dryRun: false, log() {}, rootBudget: {} },
    });
    writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ root: run.root, evidenceHeadPath: run.evidence.headPath }));
    process.exit(0); // Deliberately no close(): OS crash releases SQLite/lease handles.
  `);
  execFileSync(process.execPath, ['--import', 'tsx/esm', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000,
  });
  f.reopen();
  const crashed = JSON.parse(readFileSync(receipt, 'utf8')) as { root: { rootId: string }; evidenceHeadPath: string };
  const before = readHeads(f, capability);

  const provisioner = new BlackboxProductionProvisioner(f.options);
  const recovered = await provisioner.provisionRun(f.input(capability));
  assert.equal(recovered.root.rootId, crashed.root.rootId);
  assert.equal(recovered.evidence.headPath, crashed.evidenceHeadPath);
  assert.deepEqual(readHeads(f, capability), before);
  await closeRun(recovered);
});

test('crash after root commit but inside head initialization recovers in a fresh process', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const script = join(f.base, 'crash-during-keys.ts');
  const receipt = join(f.base, 'crash-during-keys-receipt.json');
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { BlackboxProductionProvisioner } from '${join(process.cwd(), 'src/security/blackbox/provisioning.ts')}';
    import { BlackboxEvidenceStore } from '${join(process.cwd(), 'src/security/blackbox/evidence.ts')}';
    import { openProductionTrust } from '${join(process.cwd(), 'src/security/blackbox/productionTrust.ts')}';
    import { zeroUsage } from '${join(process.cwd(), 'src/security/blackbox/resources.ts')}';
    const capability = ${JSON.stringify(capability)};
    const registryPath = ${JSON.stringify(f.options.registryPath)};
    BlackboxEvidenceStore.prototype.initialize = function () {
      const db = new DatabaseSync(registryPath, { readOnly: true });
      const row = db.prepare('SELECT root_id,root_secret,state FROM runs WHERE run_id=?').get(capability.runId);
      db.close();
      writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(row));
      process.exit(0); // Actual crash after root commit, before dedicated keys/heads finish.
    };
    const productionTrust = openProductionTrust({ keyRoot: ${JSON.stringify(f.keyRoot)} });
    const policyStore = productionTrust.createPolicyStore();
    const roleProfiles = ${JSON.stringify(roleProfiles)};
    const provisioner = new BlackboxProductionProvisioner({
      policyStore, productionTrust, roleProfiles,
      resolveProfile: async (reference, role) => ({
        profile: reference, provider: 'crash-test', model: role,
        client: { name: 'crash-test', estimateTokens: () => 1, async *send() {} },
        policy: { contextBudget: 10000, triggerRatio: 0.9, keepLastTurns: 2 }, maxOutputTokens: 10,
      }),
      accounting: { estimate: () => zeroUsage(), actual: () => zeroUsage() },
      provisionCredentials: async () => ({ close: () => {} }),
      registryPath,
      resourceDirectory: ${JSON.stringify(f.options.resourceDirectory)},
    });
    const now = Date.now();
    await provisioner.provisionRun({
      capability, spec: policyStore.authorize(capability, now), comparatorIds: ['cmp'], now,
      ctx: { workspaceRoot: ${JSON.stringify(f.workspaceRoot)}, signal: new AbortController().signal, dryRun: false, log() {}, rootBudget: {} },
    });
  `);
  execFileSync(process.execPath, ['--import', 'tsx/esm', script], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
  });
  f.reopen();
  const crashed = JSON.parse(readFileSync(receipt, 'utf8')) as { root_id: string; state: string };
  assert.equal(crashed.state, 'ready');
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const recovered = await provisioner.provisionRun(f.input(capability));
  assert.equal(recovered.root.rootId, crashed.root_id);
  assert.equal(readHeads(f, capability).evidence.runId, capability.runId);
  assert.equal(readHeads(f, capability).claim.runId, capability.runId);
  await closeRun(recovered);
});

test('cleanup failure cannot durably mark a validated run completed', async (t) => {
  const f = fixture(t, {
    provisionCredentials: async () => ({ close: () => { throw new Error('credential cleanup failed'); } }),
  });
  const capability = f.capability();
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const run = await provisioner.provisionRun(f.input(capability));
  await completeRun(run);
  await assert.rejects(closeRun(run), /credential cleanup failed/);
  const db = new DatabaseSync(f.options.registryPath!);
  const row = db.prepare('SELECT state FROM runs WHERE run_id=?').get(capability.runId) as unknown as { state: string };
  db.close();
  assert.equal(row.state, 'failed');
});

test('kill switch during final resource cleanup prevents durable completion', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const run = await provisioner.provisionRun(f.input(capability));
  await completeRun(run);
  const closeResources = run.resources.close.bind(run.resources);
  run.resources.close = () => {
    f.policyStore.revoke('kill switch during final cleanup', Date.now());
    closeResources();
  };

  await assert.rejects(closeRun(run), /stale|revoked|changed before durable blackbox completion|capability/i);
  const db = new DatabaseSync(f.options.registryPath!);
  const row = db.prepare('SELECT state,result_json FROM runs WHERE run_id=?').get(capability.runId) as unknown as {
    state: string;
    result_json: string | null;
  };
  db.close();
  assert.notEqual(row.state, 'completed');
  assert.equal(row.result_json, null);
});

test('partial signed-head failure cleans credentials/resources/lease and retries with the same root', async (t) => {
  let failCredentials = true;
  let closes = 0;
  const f = fixture(t, {
    provisionCredentials: async () => ({
      close: () => { closes++; },
      ...(failCredentials ? { credentialHandles: { identity_a: { authorization: 'invalid' } } } : {}),
    }),
  });
  // Use a failure after root creation instead: valid sessions, malformed claim head.
  failCredentials = false;
  const capability = f.capability();
  const claimPath = resolveBlackboxClaimHeadPath(f.spec, capability.runId, true)!;
  mkdirSync(dirname(claimPath), { recursive: true, mode: 0o700 });
  writeFileSync(claimPath, '{malformed\n', { mode: 0o600 });
  const provisioner = new BlackboxProductionProvisioner(f.options);
  await assert.rejects(
    provisioner.provisionRun(f.input(capability)),
    (error: unknown) => error instanceof BlackboxProvisioningError && error.code === 'blackbox_unavailable',
  );
  assert.equal(closes, 1);
  const db = new DatabaseSync(f.options.registryPath!);
  const row = db.prepare('SELECT root_id,state FROM runs WHERE run_id=?').get(capability.runId) as unknown as { root_id: string; state: string };
  db.close();
  assert.equal(row.state, 'failed');
  assert.match(row.root_id, /^root_[a-f0-9]{32}$/);

  rmSync(claimPath, { force: true });
  const recovered = await provisioner.provisionRun(f.input(capability));
  assert.equal(recovered.root.rootId, row.root_id);
  assert.equal(readHeads(f, capability).claim.runId, capability.runId);
  await closeRun(recovered);
  assert.equal(closes, 2);
});

test('production requires templates and missing dependencies return blackbox_unavailable without legacy fallback', async (t) => {
  const exact = fixture(t, { exactPaths: true });
  const exactCapability = exact.capability();
  await assert.rejects(
    new BlackboxProductionProvisioner(exact.options).provisionRun(exact.input(exactCapability)),
    (error: unknown) => error instanceof BlackboxProvisioningError && error.code === 'blackbox_unavailable',
  );

  const f = fixture(t);
  const capability = f.capability();
  const missing = {
    ...f.options,
    accounting: undefined,
  } as unknown as BlackboxProductionProvisioningOptions;
  const handler = makeBlackboxProductionHostHandler(missing);
  let legacyCalls = 0;
  const legacy = {
    name: 'conductor', description: 'legacy', risk: 'read',
    inputSchema: { parse: (value: unknown) => value },
    run: async (): Promise<ToolResult> => {
      legacyCalls++;
      return { ok: true, summary: 'legacy', meta: { tool: 'conductor', risk: 'read', durationMs: 0 } };
    },
  } as unknown as Tool<ConductorInput, ConductorResult>;
  const dispatcher = makeConductorDispatcher({ legacy, blackbox: handler });
  const result = await dispatcher.run({
    version: 'blackbox-v1', capability, task: 'host task', comparatorIds: ['cmp'],
  }, f.input(capability).ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'blackbox_unavailable');
  assert.equal(legacyCalls, 0);
});

test('production data router records opaque-reference worker claims and worker-parent verifier opinions', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const run = await provisioner.provisionRun(f.input(capability));
  const binding = { runId: capability.runId };
  await provisioner.data.preflightComparator('cmp', binding);
  const append = (templateId: 'baseline' | 'test', status: number) => run.evidence.appendObservation({
    kind: 'observation', identityHandle: 'identity_a', templateId, method: 'GET',
    url: `https://target.test/${templateId}`, status, headers: {}, bodySha256: sha256(templateId),
    bodyPreview: templateId, bodyBytes: Buffer.byteLength(templateId), truncated: false, elapsedMs: 1, parentReceiptIds: [],
  }, Date.now());
  const baseline = append('baseline', 200);
  const testReceipt = append('test', 403);
  const references = run.evidenceReferences!;
  const baselineRef = references.issue(baseline, { role: 'worker', identityHandle: 'identity_a', origin: 'https://target.test' });
  const testRef = references.issue(testReceipt, { role: 'verifier', identityHandle: 'identity_a', origin: 'https://target.test' });
  const snapshot = run.evidence.verifySnapshot(Date.now());
  const selected = await provisioner.data.resolveComparator('cmp', binding, {
    comparatorId: 'cmp', baselineReceiptId: baseline.receiptId, testReceiptId: testReceipt.receiptId,
    baselineEvidenceRef: baselineRef, testEvidenceRef: testRef,
    evidenceHead: snapshot.head, evidenceHeadDigest: sha256(canonicalJson(snapshot.head)),
  });
  assert.equal(selected.baselineReceiptId, baseline.receiptId);
  assert.equal(selected.testReceiptId, testReceipt.receiptId);

  const worker = await provisioner.data.submitClaim({
    capability, role: 'worker', kind: 'finding_claim', title: 'Host-signed worker claim',
    description: 'Model assertion, not observation.', evidenceRefs: [baselineRef],
  } as Parameters<BlackboxProductionProvisioner['data']['submitClaim']>[0], { runId: capability.runId, role: 'worker' });
  assert.match(worker.claimId, /^claim_[a-f0-9]{32}$/);
  assert.match(worker.findingId, /^finding_[a-f0-9]{32}$/);
  const opinion = await provisioner.data.submitClaim({
    capability, role: 'verifier', kind: 'verifier_opinion', parentClaimId: worker.claimId,
    title: 'Host-signed verifier opinion', description: 'Retest observation only.', evidenceRefs: [baselineRef, testRef],
  } as Parameters<BlackboxProductionProvisioner['data']['submitClaim']>[0], { runId: capability.runId, role: 'verifier' });
  assert.equal(opinion.findingId, worker.findingId);
  const projected = await provisioner.data.projectClaims([worker.claimId, opinion.claimId], {
    runId: capability.runId, role: 'verifier',
  });
  assert.equal(projected[1]!.parentClaimId, worker.claimId);
  assert.deepEqual(projected[0]!.receiptIds, []);
  assert.deepEqual(projected[0]!.evidenceRefs, [baselineRef]);
  await assert.rejects(provisioner.data.submitClaim({
    capability, role: 'worker', kind: 'finding_claim', findingId: worker.findingId,
    title: 'raw IDs forbidden', description: 'legacy', receiptIds: [baseline.receiptId], evidenceRefs: [baselineRef],
  }, { runId: capability.runId, role: 'worker' }), /opaque evidenceRefs only/);
  await closeRun(run);
});

test('registry atomically rejects active contention and binds replay to the exact nonce/capability', (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const registryPath = f.options.registryPath!;
  const lockDirectory = dirname(registryPath);
  const first = new BlackboxRunRegistry(registryPath);
  t.after(() => first.close());
  assert.equal(first.claim(capability, Date.now(), lockDirectory).created, true);
  const root = { rootId: `root_${'1'.repeat(32)}`, rootSecret: `roots_${'2'.repeat(64)}`, runId: capability.runId };
  first.completeProvisioning(capability, root, 'owner_registry_test', Date.now());

  const contender = new BlackboxRunRegistry(registryPath);
  assert.throws(() => contender.claim(capability, Date.now(), lockDirectory));
  contender.close();
  first.close();

  const replay = new BlackboxRunRegistry(registryPath);
  t.after(() => replay.close());
  const recovered = replay.claim(capability, Date.now(), lockDirectory);
  assert.equal(recovered.created, false);
  assert.equal(recovered.record.state, 'ready');
  assert.equal(replay.recoveryRoot()?.rootId, root.rootId);
  replay.complete(capability, Date.now());
  replay.close();

  const changedNonce = { ...capability, nonce: 'f'.repeat(64) };
  const mismatch = new BlackboxRunRegistry(registryPath);
  assert.throws(() => mismatch.claim(changedNonce, Date.now(), lockDirectory), /replay binding mismatch/);
  mismatch.close();
});

test('root budget remains the original host root and cleanup is idempotent', async (t) => {
  const f = fixture(t);
  const capability = f.capability();
  const input = f.input(capability);
  const rootBudget = new Budget({ maxIterations: 0 }, 'host', {}, input.now);
  input.ctx = { ...input.ctx, rootBudget };
  const provisioner = new BlackboxProductionProvisioner(f.options);
  const run = await provisioner.provisionRun(input);
  assert.equal(run.rootBudget, rootBudget);
  assert.equal(existsSync(run.evidence.privateKeyPath), true);
  assert.equal(existsSync(run.evidence.publicKeyPath), true);
  await closeRun(run);
  await closeRun(run);
  assert.equal(f.credentialCloses(), 1);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { Budget } from '../src/agent/budget.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import {
  composeTerminalConductorDispatcher,
  type TerminalConductorHost,
} from '../src/index.js';
import { BLACKBOX_VERSION, type RunCapability } from '../src/security/blackbox/contract.js';
import {
  OperatorCapabilityDelivery,
  readBlackboxOperatorConfig,
  type BlackboxOperatorDelivery,
} from '../src/security/blackbox/operatorCli.js';
import { ok, type Tool, type ToolContext, type ToolResult } from '../src/tools/types.js';

const ROLES = {
  thinker: 'operator-thinker',
  worker: 'operator-worker',
  verifier: 'operator-verifier',
} as const;
const TASK = 'Compare the approved operator-owned record without changing remote state.';
const CANARY = 'OPERATOR_CLI_PLAINTEXT_CANARY_51f2ab93';

function canonical(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function privateJson(path: string, value: unknown): void {
  writeFileSync(path, canonical(value), { mode: 0o600 });
  chmodSync(path, 0o600);
}

function runCli(home: string, args: readonly string[], input?: string) {
  return spawnSync(process.execPath, ['--import', 'tsx/esm', 'src/index.ts', 'blackbox', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, SHADOW_GUARDRAILS: 'on' },
    encoding: 'utf8',
    input,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function expectOk(result: ReturnType<typeof runCli>): void {
  assert.equal(result.status, 0, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, error: result.error }));
}

function policy(origin = 'https://target.test') {
  return {
    version: BLACKBOX_VERSION,
    engagementId: 'engagement_operator_cli',
    policyGeneration: 1,
    targets: [{ origin, pathPrefix: '/' }],
    excludedTargets: [],
    allowedMethods: ['GET'],
    followRedirects: false,
    allowStateChangingRedirects: false,
    allowRequestOverrides: false,
    maxRedirects: 0,
    maxRequests: 20,
    maxBytes: 1_000_000,
    maxRounds: 1,
    maxDepth: 0,
    maxWallClockSec: 300,
    maxTokens: 200_000,
    maxCostUSD: 100,
    providerProfiles: Object.values(ROLES),
    identities: [
      { handle: 'identity_a', label: 'A', origins: [origin], requestTemplateIds: ['baseline'] },
      { handle: 'identity_b', label: 'B', origins: [origin], requestTemplateIds: ['test'] },
    ],
    requestTemplates: [
      { id: 'baseline', method: 'GET', url: `${origin}/record`, headers: {}, replayable: true },
      { id: 'test', method: 'GET', url: `${origin}/record`, headers: {}, replayable: true },
    ],
    comparators: [{
      id: 'cmp', description: 'Approved comparison', baselineTemplateId: 'baseline', testTemplateId: 'test',
      baselineIdentityHandle: 'identity_a', testIdentityHandle: 'identity_b',
      expect: 'status_equal', impact: 'observation_only',
    }],
    trustedEvidenceHeadPath: '', // replaced by the fixture with an external {runId} path
    trustedClaimHeadPath: '',
  };
}

function allFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? allFiles(path) : [path];
  });
}

test('direct operator CLI initializes sealed custody, issues bound delivery, preserves negotiation, and revokes cleanup', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-operator-cli-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const globalDir = join(home, '.shadow');
  const operatorRoot = join(base, 'operator');
  const workspaceRoot = join(base, 'worker');
  const templateCustodyRoot = join(base, 'template-custody');
  const runCustodyRoot = join(base, 'run-custody');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key');
  const pinRoot = join(base, 'pin');
  const headsRoot = join(base, 'heads');
  const policyPath = join(base, 'policy.json');
  const taskPath = join(base, 'task.txt');
  const spec = policy();
  spec.trustedEvidenceHeadPath = join(headsRoot, 'evidence', '{runId}', 'head.json');
  spec.trustedClaimHeadPath = join(headsRoot, 'claims', '{runId}', 'head.json');
  privateJson(policyPath, spec);
  writeFileSync(taskPath, TASK, { mode: 0o600 });
  chmodSync(taskPath, 0o600);

  expectOk(runCli(home, [
    'init', '--policy', policyPath,
    '--operator-root', operatorRoot, '--workspace-root', workspaceRoot,
    '--trust-root', trustRoot, '--key-root', keyRoot, '--pin-root', pinRoot, '--heads-root', headsRoot,
    '--template-custody-root', templateCustodyRoot, '--run-custody-root', runCustodyRoot,
    '--thinker', ROLES.thinker, '--worker', ROLES.worker, '--verifier', ROLES.verifier,
  ]));
  const configPath = join(globalDir, 'blackbox', 'operator', 'config.json');
  assert.equal(lstatSync(configPath).mode & 0o777, 0o600);
  assert.equal(lstatSync(join(globalDir, 'blackbox', 'operator')).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(operatorRoot, '.shadow', 'blackbox', 'keys', 'policy-signing-private.pem')).mode & 0o777, 0o600);
  assert.equal(existsSync(join(operatorRoot, '.shadow', 'blackbox', 'keys', 'evidence-signing-private.json')), true);
  assert.equal(existsSync(join(operatorRoot, '.shadow', 'blackbox', 'keys', 'claim-signing-private.json')), true);
  for (const root of [workspaceRoot, operatorRoot, trustRoot, keyRoot, pinRoot, headsRoot]) {
    assert.equal(lstatSync(root).mode & 0o777, 0o700, `unsafe root mode: ${root}`);
  }
  assert.deepEqual(readdirSync(trustRoot), ['records'], 'anchor root must contain only anchor records/lock');
  const initializedConfig = readBlackboxOperatorConfig(globalDir);
  assert.equal(initializedConfig.trustRoot, trustRoot);
  assert.equal(initializedConfig.keyRoot, keyRoot);
  assert.equal(initializedConfig.pinRoot, pinRoot);
  assert.equal(initializedConfig.headsRoot, headsRoot);

  const secret = Buffer.from(`Bearer ${CANARY}`).toString('base64url');
  expectOk(runCli(home, ['credentials'], JSON.stringify([{
    identityHandle: 'identity_a', templateId: 'baseline', role: 'worker',
    headerName: 'Authorization', secretBase64url: secret,
  }])));
  const config = readBlackboxOperatorConfig(globalDir);
  assert.equal(config.credentialTemplates.length, 1);
  assert.equal(JSON.stringify(config).includes(CANARY), false);
  assert.equal(JSON.stringify(config).includes(secret), false);
  const ambiguous = runCli(home, ['credentials'], JSON.stringify([{
    identityHandle: 'identity_a', templateId: 'baseline', role: 'worker',
    headerName: 'authorization', secretBase64url: secret,
  }]));
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /identity\/template\/header bindings must be unique/);
  assert.equal(readBlackboxOperatorConfig(globalDir).credentialTemplates.length, 1);
  for (const path of allFiles(join(globalDir, 'blackbox'))) {
    assert.equal(readFileSync(path, 'utf8').includes(CANARY), false, `plaintext leaked into ${path}`);
  }

  expectOk(runCli(home, ['issue', '--task-file', taskPath, '--comparator', 'cmp']));
  const deliveryPath = join(globalDir, 'blackbox', 'operator', 'active-capability.json');
  const validDelivery = readFileSync(deliveryPath, 'utf8');
  const delivery = JSON.parse(validDelivery) as {
    capability: RunCapability;
    task: string;
    comparatorIds: string[];
    signature: string;
  };
  assert.equal(delivery.task, TASK);
  assert.deepEqual(delivery.comparatorIds, ['cmp']);
  assert.match(delivery.capability.runId, /^run_[a-f0-9]{32}$/);
  assert.match(delivery.signature, /^[a-f0-9]{128}$/);
  assert.equal(lstatSync(deliveryPath).mode & 0o777, 0o600);
  const copiedDelivery = join(base, 'copied-delivery.json');
  privateJson(copiedDelivery, JSON.parse(validDelivery));

  const authority = new OperatorCapabilityDelivery(globalDir);
  const emptySelection = { ...JSON.parse(validDelivery) as Record<string, unknown>, comparatorIds: [] };
  privateJson(deliveryPath, emptySelection);
  assert.throws(() => authority.active(), /empty is valid only for an observation-only policy/);
  privateJson(deliveryPath, JSON.parse(validDelivery));
  assert.throws(() => authority.deliver({
    version: BLACKBOX_VERSION, task: `${TASK} changed`, comparatorIds: ['cmp'],
  }), /exactly match|signed operator delivery/);
  assert.throws(() => authority.deliver({
    version: BLACKBOX_VERSION, task: TASK, comparatorIds: ['cmp'], capability: delivery.capability,
  }), /exactly match|signed operator delivery/);

  let legacyCalls = 0;
  let blackboxCalls = 0;
  let deliveredInput: Record<string, unknown> | undefined;
  const legacy = {
    name: 'conductor', description: 'legacy', risk: 'write', inputSchema: z.any(),
    run: async (): Promise<ToolResult<ConductorResult>> => {
      legacyCalls++;
      return ok('conductor', 'write', 0, 'legacy', {} as ConductorResult);
    },
  } as Tool<ConductorInput, ConductorResult>;
  const host: TerminalConductorHost = {
    blackboxDelivery: authority,
    blackbox: async (input) => {
      blackboxCalls++;
      deliveredInput = input as unknown as Record<string, unknown>;
      return ok('conductor', 'read', 0, 'blackbox', { ok: true });
    },
  };
  const conductor = await composeTerminalConductorDispatcher({
    legacyConductor: legacy,
    host,
    workspaceRoot,
    createBlackboxProfiles: () => { throw new Error('not needed for injected handler'); },
  });
  const rootBudget = new Budget({ maxIterations: 10 }, 'test', {}, Date.now());
  const ctx = { workspaceRoot, signal: new AbortController().signal, dryRun: false, log: () => {}, rootBudget } as ToolContext;
  assert.equal((await conductor.run({ prompt: 'legacy objective' }, ctx)).ok, true);
  assert.equal((await conductor.run({ version: 'legacy-v1', prompt: 'legacy objective' }, ctx)).ok, true);
  assert.equal(legacyCalls, 2);
  const hardened = await conductor.run({ version: BLACKBOX_VERSION, task: TASK, comparatorIds: ['cmp'] }, ctx);
  assert.equal(hardened.ok, true, JSON.stringify(hardened));
  assert.equal(blackboxCalls, 1);
  assert.deepEqual(deliveredInput, {
    version: BLACKBOX_VERSION, capability: delivery.capability, task: TASK, comparatorIds: ['cmp'],
  });
  const modelAuthority = await conductor.run({
    version: BLACKBOX_VERSION, task: TASK, comparatorIds: ['cmp'], capability: delivery.capability,
  }, ctx);
  assert.equal(modelAuthority.ok, false);
  assert.equal(modelAuthority.error?.code, 'binding_denied');
  assert.equal(blackboxCalls, 1);
  const unknown = await conductor.run({ version: 'blackbox-v2', task: TASK, comparatorIds: ['cmp'] }, ctx);
  assert.equal(unknown.error?.code, 'unknown_version');
  assert.equal(legacyCalls, 2);
  const unavailable = await composeTerminalConductorDispatcher({
    legacyConductor: legacy, host: {}, workspaceRoot,
    createBlackboxProfiles: () => { throw new Error('missing config must not resolve profiles'); },
  });
  const missing = await unavailable.run({ version: BLACKBOX_VERSION, task: TASK, comparatorIds: ['cmp'] }, ctx);
  assert.equal(missing.error?.code, 'blackbox_unavailable');
  assert.equal(legacyCalls, 2);

  // Tampering invalidates the delivery signature before any raw handler call.
  const tampered = JSON.parse(validDelivery) as Record<string, unknown>;
  tampered.task = `${TASK} tampered`;
  privateJson(deliveryPath, tampered);
  assert.throws(() => authority.active(), /signature|rejected|delivery/);
  const afterTamper = await conductor.run({ version: BLACKBOX_VERSION, task: TASK, comparatorIds: ['cmp'] }, ctx);
  assert.equal(afterTamper.ok, false);
  assert.equal(blackboxCalls, 1);

  privateJson(deliveryPath, JSON.parse(validDelivery));
  const nestedCanary = join(templateCustodyRoot, 'durable', 'unexpected-canary');
  writeFileSync(nestedCanary, 'preserve nested data', { mode: 0o600 });
  const refusedCleanup = runCli(home, ['cleanup']);
  assert.equal(refusedCleanup.status, 1);
  assert.match(refusedCleanup.stderr, /unexpected entry in dedicated credential custody root/);
  assert.equal(readFileSync(nestedCanary, 'utf8'), 'preserve nested data');
  assert.equal(authority.active().capability.runId, delivery.capability.runId, 'refused cleanup revoked policy');
  rmSync(nestedCanary);
  expectOk(runCli(home, ['cleanup']));
  assert.equal(existsSync(templateCustodyRoot), false);
  assert.equal(existsSync(runCustodyRoot), false);
  assert.equal(readBlackboxOperatorConfig(globalDir).credentialTemplates.length, 0);
  assert.equal(existsSync(join(operatorRoot, '.shadow', 'blackbox', 'policy.json')), true);
  // Deleting the active file was not treated as revocation: a copied envelope is now stale too.
  privateJson(deliveryPath, JSON.parse(validDelivery));
  assert.throws(() => authority.active(), /not authorized|rejected|generation/);
  const afterCleanup = await conductor.run({ version: BLACKBOX_VERSION, task: TASK, comparatorIds: ['cmp'] }, ctx);
  assert.equal(afterCleanup.ok, false);
  assert.equal(afterCleanup.error?.code, 'capability_denied');
  assert.equal(legacyCalls, 2);
  assert.equal(blackboxCalls, 1);
});

test('observation-only policy issues a signed empty comparator selection', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-operator-observation-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const globalDir = join(home, '.shadow');
  const operatorRoot = join(base, 'operator');
  const workspaceRoot = join(base, 'worker');
  const trustRoot = join(base, 'trust');
  const keyRoot = join(base, 'key');
  const pinRoot = join(base, 'pin');
  const headsRoot = join(base, 'heads');
  const policyPath = join(base, 'policy.json');
  const taskPath = join(base, 'task.txt');
  const spec = policy();
  spec.comparators = [];
  spec.trustedEvidenceHeadPath = join(headsRoot, 'evidence', '{runId}', 'head.json');
  spec.trustedClaimHeadPath = join(headsRoot, 'claims', '{runId}', 'head.json');
  privateJson(policyPath, spec);
  writeFileSync(taskPath, TASK, { mode: 0o600 });
  chmodSync(taskPath, 0o600);
  expectOk(runCli(home, [
    'init', '--policy', policyPath,
    '--operator-root', operatorRoot, '--workspace-root', workspaceRoot,
    '--trust-root', trustRoot, '--key-root', keyRoot, '--pin-root', pinRoot, '--heads-root', headsRoot,
    '--template-custody-root', join(base, 'template-custody'), '--run-custody-root', join(base, 'run-custody'),
    '--thinker', ROLES.thinker, '--worker', ROLES.worker, '--verifier', ROLES.verifier,
  ]));
  expectOk(runCli(home, ['issue', '--task-file', taskPath]));
  const deliveryPath = join(globalDir, 'blackbox', 'operator', 'active-capability.json');
  const delivery = JSON.parse(readFileSync(deliveryPath, 'utf8')) as BlackboxOperatorDelivery;
  assert.deepEqual(delivery.comparatorIds, []);
  const authority = new OperatorCapabilityDelivery(globalDir);
  assert.deepEqual(authority.active(), delivery);
  assert.deepEqual(authority.deliver({ version: BLACKBOX_VERSION, task: TASK, comparatorIds: [] }), {
    version: BLACKBOX_VERSION, capability: delivery.capability, task: TASK, comparatorIds: [],
  });
  const rejected = runCli(home, ['issue', '--task-file', taskPath, '--comparator', 'cmp']);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /empty is valid only for an observation-only policy|inside authenticated policy/);
  assert.deepEqual(authority.active(), delivery, 'rejected issue replaced the active signed delivery');
  assert.deepEqual(readdirSync(trustRoot), ['records']);
});

test('init rejects overlapping roots and anchor-local heads before provisioning custody', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-operator-roots-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const globalDir = join(home, '.shadow');
  const operatorRoot = join(base, 'operator');
  const workspaceRoot = join(base, 'worker');
  const trustRoot = join(base, 'trust');
  const headsRoot = join(base, 'heads');
  const policyPath = join(base, 'policy.json');
  const spec = policy();
  spec.trustedEvidenceHeadPath = join(headsRoot, 'evidence', '{runId}', 'head.json');
  spec.trustedClaimHeadPath = join(headsRoot, 'claims', '{runId}', 'head.json');
  privateJson(policyPath, spec);
  const args = (keyRoot: string) => [
    'init', '--policy', policyPath,
    '--operator-root', operatorRoot, '--workspace-root', workspaceRoot,
    '--trust-root', trustRoot, '--key-root', keyRoot, '--pin-root', join(base, 'pin'), '--heads-root', headsRoot,
    '--template-custody-root', join(base, 'template-custody'), '--run-custody-root', join(base, 'run-custody'),
    '--thinker', ROLES.thinker, '--worker', ROLES.worker, '--verifier', ROLES.verifier,
  ];
  const overlapping = runCli(home, args(join(trustRoot, 'key')));
  assert.equal(overlapping.status, 1);
  assert.match(overlapping.stderr, /trustRoot and keyRoot must be pairwise disjoint/);
  assert.equal(existsSync(operatorRoot), false);
  assert.equal(existsSync(trustRoot), false);
  assert.equal(existsSync(join(globalDir, 'blackbox', 'operator', 'config.json')), false);

  spec.trustedEvidenceHeadPath = join(trustRoot, 'evidence', '{runId}', 'head.json');
  spec.trustedClaimHeadPath = join(trustRoot, 'claims', '{runId}', 'head.json');
  privateJson(policyPath, spec);
  const anchorLocal = runCli(home, args(join(base, 'key')));
  assert.equal(anchorLocal.status, 1);
  assert.match(anchorLocal.stderr, /inside the disjoint headsRoot/);
  assert.equal(existsSync(operatorRoot), false);
  assert.equal(existsSync(trustRoot), false);
  assert.equal(existsSync(join(globalDir, 'blackbox', 'operator', 'config.json')), false);

  spec.trustedEvidenceHeadPath = join(headsRoot, 'evidence', '{runId}', 'head.json');
  spec.trustedClaimHeadPath = join(headsRoot, 'claims', '{runId}', 'head.json');
  privateJson(policyPath, spec);
  const templateCustodyRoot = join(base, 'template-custody');
  mkdirSync(templateCustodyRoot, { mode: 0o700 });
  writeFileSync(join(templateCustodyRoot, 'canary'), 'preserve me', { mode: 0o600 });
  const nonemptyCustody = runCli(home, args(join(base, 'key')));
  assert.equal(nonemptyCustody.status, 1);
  assert.match(nonemptyCustody.stderr, /new credential custody root is not empty/);
  assert.equal(readFileSync(join(templateCustodyRoot, 'canary'), 'utf8'), 'preserve me');
  assert.equal(existsSync(operatorRoot), false);
  assert.equal(existsSync(trustRoot), false);
});

test('direct admin help and missing configuration do not fall back to legacy or touch project startup', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-operator-help-')));
  try {
    const home = join(base, 'home');
    const help = runCli(home, ['--help']);
    expectOk(help);
    assert.match(help.stdout, /Operator-only administration/);
    const missing = runCli(home, ['run']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /blackbox operator command failed/);
    assert.equal(existsSync(join(base, 'worker')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

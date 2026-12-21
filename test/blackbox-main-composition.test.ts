import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  composeTerminalBlackboxProductionHost,
  runWithTerminalBlackboxCleanup,
  type TerminalBlackboxProvisioningOptions,
} from '../src/index.js';
import { makeConductorDispatcher } from '../src/agent/conductorDispatcher.js';
import { Budget } from '../src/agent/budget.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import type { ResolvedModelProfile } from '../src/agent/modelProfiles.js';
import { sha256, type RunCapability } from '../src/security/blackbox/contract.js';
import type { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import {
  provisionProductionTrust,
  type ProductionTrustComposition,
} from '../src/security/blackbox/productionTrust.js';
import type { BlackboxProvisionRunInput } from '../src/security/blackbox/hostFactory.js';
import type { BlackboxRole } from '../src/security/blackbox/roles.js';
import { ok, type Tool, type ToolContext, type ToolResult } from '../src/tools/types.js';

const roleProfiles = {
  thinker: 'thinker-approved',
  worker: 'worker-approved',
  verifier: 'verifier-approved',
} as const;
const roles = Object.keys(roleProfiles) as BlackboxRole[];

function resolvedProfile(reference: string, role: BlackboxRole): ResolvedModelProfile {
  return {
    profile: reference,
    provider: 'composition-test',
    model: `model-${role}`,
    fingerprint: `fingerprint-${role}`,
    client: {
      name: 'composition-test',
      estimateTokens: () => 1,
      async *send() {
        yield { type: 'done', stopReason: 'end_turn' } as const;
        throw new Error('provider traffic was not expected');
      },
    },
    policy: { contextBudget: 100_000, triggerRatio: 0.95, keepLastTurns: 6 },
    maxOutputTokens: 128,
  };
}

function profilesFixture() {
  const resolutions: Array<[string, BlackboxRole]> = [];
  return {
    resolutions,
    profiles: {
      list: () => roles.map((role) => ({
        profile: roleProfiles[role], provider: 'composition-test', model: `model-${role}`,
      })),
      resolve: async (reference: string) => {
        const exactRole = roles.find((candidate) => roleProfiles[candidate] === reference)!;
        resolutions.push([reference, exactRole]);
        return resolvedProfile(reference, exactRole);
      },
    },
  };
}

function optionsFixture(
  policyStore: BlackboxPolicyStore,
  productionTrust: ProductionTrustComposition,
): TerminalBlackboxProvisioningOptions {
  return {
    policyStore,
    productionTrust,
    roleProfiles,
    priceTable: {},
    provisionCredentials: async () => ({ close: async () => {} }),
  };
}

function unauthorizingPolicyStore(productionTrust: ProductionTrustComposition): BlackboxPolicyStore {
  const policyStore = productionTrust.createPolicyStore();
  policyStore.authorize = () => { throw new Error('must not authorize'); };
  return policyStore;
}

function temporaryDirectory(t: { after: (fn: () => void) => void }): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-main-composition-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function realTrust(base: string): ProductionTrustComposition {
  return provisionProductionTrust({
    workspaceRoot: join(base, 'workspace'),
    operatorRoot: join(base, 'operator'),
    trustRoot: join(base, 'anchor-trust'),
    keyRoot: join(base, 'key'),
    pinRoot: join(base, 'pin'),
    epochId: sha256(base),
  });
}

function realPolicy(base: string) {
  const productionTrust = realTrust(base);
  const operatorRoot = productionTrust.identity.operatorRoot;
  const policyStore = productionTrust.createPolicyStore();
  const trustedRoot = join(base, 'heads');
  const spec = policyStore.create({
    version: 'blackbox-v1',
    engagementId: 'engagement_main_composition',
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
    trustedEvidenceHeadPath: join(trustedRoot, 'evidence', '{runId}', 'head.json'),
    trustedClaimHeadPath: join(trustedRoot, 'claims', '{runId}', 'head.json'),
  });
  const capability = policyStore.issueCapability({
    engagementId: spec.engagementId, maxDepth: 0, ttlMs: 120_000, now: Date.now(),
  });
  return { productionTrust, policyStore, spec, capability };
}

test('missing operator configuration and non-exact role maps fail before resolution or provider work', async (t) => {
  const productionTrust = realTrust(temporaryDirectory(t));
  const policyStore = unauthorizingPolicyStore(productionTrust);
  const valid = optionsFixture(policyStore, productionTrust);
  const cases: TerminalBlackboxProvisioningOptions[] = [
    { ...valid, provisionCredentials: undefined as unknown as TerminalBlackboxProvisioningOptions['provisionCredentials'] },
    { ...valid, priceTable: undefined as unknown as TerminalBlackboxProvisioningOptions['priceTable'] },
    { ...valid, productionTrust: undefined as unknown as TerminalBlackboxProvisioningOptions['productionTrust'] },
    { ...valid, roleProfiles: { thinker: roleProfiles.thinker, worker: roleProfiles.worker } as typeof roleProfiles },
    { ...valid, roleProfiles: { ...roleProfiles, modelSelected: 'attacker-controlled' } as typeof roleProfiles },
  ];
  for (const options of cases) {
    const fixture = profilesFixture();
    await assert.rejects(composeTerminalBlackboxProductionHost({
      options, profiles: fixture.profiles, workspaceRoot: productionTrust.identity.workspaceRoot,
    }), /incomplete operator blackbox provisioning configuration/);
    assert.equal(fixture.resolutions.length, 0);
  }
});

test('role references require one exact enabled trusted-global preset before composition', async (t) => {
  const productionTrust = realTrust(temporaryDirectory(t));
  const policyStore = unauthorizingPolicyStore(productionTrust);
  for (const list of [
    () => [],
    () => [...roles, 'thinker'].map((role) => ({
      profile: role === 'thinker' ? roleProfiles.thinker : roleProfiles[role as BlackboxRole],
      provider: 'composition-test', model: `model-${role}`,
    })),
  ]) {
    const fixture = profilesFixture();
    const profiles = { ...fixture.profiles, list };
    await assert.rejects(composeTerminalBlackboxProductionHost({
      options: optionsFixture(policyStore, productionTrust), profiles,
      workspaceRoot: productionTrust.identity.workspaceRoot,
    }), /exactly one enabled trusted-global preset/);
    assert.equal(fixture.resolutions.length, 0);
  }
});

test('real production composition uses only trusted-global roles then fails closed at credential provisioning', async (t) => {
  const base = temporaryDirectory(t);
  const { productionTrust, policyStore, capability } = realPolicy(base);
  const workspaceRoot = productionTrust.identity.workspaceRoot;
  const fixture = profilesFixture();
  let credentialCalls = 0;
  let credentialInput: BlackboxProvisionRunInput | undefined;
  const options = optionsFixture(policyStore, productionTrust);
  let injectedResolverCalls = 0;
  options.resolveProfile = async (reference) => {
    injectedResolverCalls++;
    return { ...resolvedProfile(reference, 'thinker'), provider: 'untrusted', model: 'untrusted' };
  };
  options.registryPath = join(base, 'registry', 'runs.sqlite');
  options.resourceDirectory = join(base, 'resources');
  options.provisionCredentials = async (input) => {
    credentialCalls++;
    credentialInput = input;
    throw new Error('intentional credential-boundary stop');
  };
  const blackbox = await composeTerminalBlackboxProductionHost({
    options, profiles: fixture.profiles, workspaceRoot,
  });
  let legacyCalls = 0;
  const legacy = {
    name: 'conductor', description: 'legacy', risk: 'read', inputSchema: z.any(),
    run: async (): Promise<ToolResult<ConductorResult>> => {
      legacyCalls++;
      return ok('conductor', 'read', 0, 'legacy', {} as ConductorResult);
    },
  } as Tool<ConductorInput, ConductorResult>;
  const ctx = {
    workspaceRoot, signal: new AbortController().signal, dryRun: false, log: () => {},
    rootBudget: new Budget({ maxIterations: 0 }, 'host', {}, Date.now()),
  } as ToolContext;
  const result = await makeConductorDispatcher({ legacy, blackbox }).run({
    version: 'blackbox-v1', capability: capability as RunCapability,
    task: 'stop at the operator credential boundary', comparatorIds: ['cmp'],
  }, ctx);

  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'blackbox_unavailable');
  assert.deepEqual(fixture.resolutions, roles.map((role) => [roleProfiles[role], role]));
  assert.equal(credentialCalls, 1);
  assert.equal(credentialInput?.task, 'stop at the operator credential boundary');
  assert.deepEqual(credentialInput?.capability, capability);
  assert.deepEqual(credentialInput?.comparatorIds, ['cmp']);
  assert.equal(injectedResolverCalls, 0);
  assert.equal(legacyCalls, 0);
  assert.equal(JSON.stringify(result).includes('intentional credential-boundary stop'), false);
});

test('operator cleanup runs once on success and failure without replacing the startup error', async () => {
  let closes = 0;
  const host = { closeBlackbox: () => { closes++; } };
  assert.equal(await runWithTerminalBlackboxCleanup(host, async () => 42), 42);
  assert.equal(closes, 1);
  await assert.rejects(runWithTerminalBlackboxCleanup({
    closeBlackbox: () => { closes++; throw new Error('cleanup failed'); },
  }, async () => { throw new Error('startup failed'); }), /startup failed/);
  assert.equal(closes, 2);
  await assert.rejects(runWithTerminalBlackboxCleanup({
    closeBlackbox: () => { throw new Error('cleanup failed'); },
  }, async () => undefined), /cleanup failed/);
});

test('main itself closes operator resources when ambiguous startup configuration is rejected', () => {
  const output = execFileSync(process.execPath, [
    '--import', 'tsx/esm', '--input-type=module', '--eval',
    `let closes = 0;
     const { main } = await import('./src/index.ts');
     try {
       await main({ blackbox: async () => { throw new Error('unused'); }, blackboxProvisioning: {},
         closeBlackbox: () => { closes++; } });
     } catch (error) {
       if (!String(error).includes('ambiguous hardened authority')) throw error;
     }
     if (closes !== 1) throw new Error('operator cleanup did not run exactly once');
     process.stdout.write('startup-cleanup-ok');`,
  ], { cwd: process.cwd(), encoding: 'utf8' });
  assert.match(output, /startup-cleanup-ok/);
});

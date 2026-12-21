import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  composeTerminalConductorDispatcher,
  type TerminalBlackboxProvisioningOptions,
  type TerminalConductorHost,
} from '../src/index.js';
import type { ConductorInput, ConductorResult } from '../src/agent/conductor.js';
import type { ResolvedModelProfile } from '../src/agent/modelProfiles.js';
import type { RunCapability } from '../src/security/blackbox/contract.js';
import type { BlackboxPolicyStore } from '../src/security/blackbox/policyStore.js';
import { provisionProductionTrust, type ProductionTrustComposition } from '../src/security/blackbox/productionTrust.js';
import { sha256 } from '../src/security/blackbox/contract.js';
import { ok, type Tool, type ToolContext, type ToolResult } from '../src/tools/types.js';

const capability: RunCapability = {
  version: 'blackbox-v1', runId: `run_${'a'.repeat(32)}`, engagementId: 'engagement_startup',
  policyGeneration: 1, policyDigest: 'b'.repeat(64), nonce: 'c'.repeat(64),
  issuedAt: 1, expiresAt: 9_999_999_999_999, maxDepth: 0, publicKeyId: 'key', signature: 'aa',
};
const envelope = {
  version: 'blackbox-v1', capability,
  task: 'preserve the exact host-projected task', comparatorIds: ['cmp_b', 'cmp_a'],
};
const ctx = {
  workspaceRoot: '/unused', signal: new AbortController().signal, dryRun: false, log: () => {},
} as ToolContext;

function legacyFixture() {
  const calls: ConductorInput[] = [];
  const legacy = {
    name: 'conductor', description: 'legacy', risk: 'read', inputSchema: z.any(), searchAliases: ['legacy'],
    run: async (input: ConductorInput): Promise<ToolResult<ConductorResult>> => {
      calls.push(input);
      return ok('conductor', 'read', 0, 'legacy', {} as ConductorResult);
    },
  } as Tool<ConductorInput, ConductorResult>;
  return { legacy, calls };
}

function validOptions(t: { after: (fn: () => void) => void }): TerminalBlackboxProvisioningOptions {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blackbox-startup-options-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const productionTrust: ProductionTrustComposition = provisionProductionTrust({
    workspaceRoot: join(base, 'workspace'), operatorRoot: join(base, 'operator'),
    trustRoot: join(base, 'anchor-trust'), keyRoot: join(base, 'key'), pinRoot: join(base, 'pin'),
    epochId: sha256(base),
  });
  const policyStore = productionTrust.createPolicyStore();
  policyStore.authorize = () => { throw new Error('must not authorize'); };
  return {
    policyStore: policyStore as BlackboxPolicyStore,
    productionTrust,
    roleProfiles: { thinker: 'thinker-approved', worker: 'worker-approved', verifier: 'verifier-approved' },
    priceTable: {},
    provisionCredentials: async () => ({ close: async () => {} }),
  };
}

function unusedProfiles() {
  return {
    list: () => { throw new Error('profile list was not expected'); },
    resolve: async (): Promise<ResolvedModelProfile> => { throw new Error('profile resolution was not expected'); },
  };
}

test('terminal raw dispatch preserves task/capability/comparatorIds and legacy remains independent', async () => {
  const { legacy, calls } = legacyFixture();
  let received: unknown;
  const host: TerminalConductorHost = {
    blackbox: async (input) => {
      received = input;
      return ok('conductor', 'read', 0, 'hardened', { executionStatus: 'completed' });
    },
  };
  const conductor = await composeTerminalConductorDispatcher({
    legacyConductor: legacy, host, workspaceRoot: '/unused',
    createBlackboxProfiles: unusedProfiles,
  });
  const parsed = conductor.inputSchema.parse(envelope);
  const hardened = await conductor.run(parsed, ctx);
  assert.equal(hardened.ok, true);
  assert.deepEqual(received, envelope);
  assert.equal(calls.length, 0);

  const versionless = await conductor.run(conductor.inputSchema.parse({ prompt: 'one' }), ctx);
  const explicit = await conductor.run(conductor.inputSchema.parse({ version: 'legacy-v1', prompt: 'two' }), ctx);
  assert.equal(versionless.ok, true);
  assert.equal(explicit.ok, true);
  assert.deepEqual(calls.map((input) => input.prompt), ['one', 'two']);
  assert.equal('version' in calls[0]!, false);
  assert.equal('version' in calls[1]!, false);
});

test('missing config, resolver construction, and profile dependency failures are blackbox_unavailable only', async (t) => {
  const cases: Array<{
    host: TerminalConductorHost;
    createBlackboxProfiles: () => ReturnType<typeof unusedProfiles>;
    secret: string;
  }> = [
    {
      host: { blackboxProvisioning: {} as TerminalBlackboxProvisioningOptions },
      createBlackboxProfiles: unusedProfiles,
      secret: 'incomplete operator blackbox provisioning configuration',
    },
    {
      host: { blackboxProvisioning: validOptions(t) },
      createBlackboxProfiles: () => { throw new Error('secret global config failure'); },
      secret: 'secret global config failure',
    },
    {
      host: { blackboxProvisioning: validOptions(t) },
      createBlackboxProfiles: () => ({
        list: () => { throw new Error('secret trusted-global list failure'); },
        resolve: async (): Promise<ResolvedModelProfile> => { throw new Error('must not resolve'); },
      }),
      secret: 'secret trusted-global list failure',
    },
  ];
  for (const fixture of cases) {
    const { legacy, calls } = legacyFixture();
    const conductor = await composeTerminalConductorDispatcher({
      legacyConductor: legacy, host: fixture.host, workspaceRoot: '/unused',
      createBlackboxProfiles: fixture.createBlackboxProfiles,
    });
    const result = await conductor.run(conductor.inputSchema.parse(envelope), ctx);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'blackbox_unavailable');
    assert.equal(JSON.stringify(result).includes(fixture.secret), false);
    assert.equal(calls.length, 0);
    assert.equal(fixture.host.blackbox, undefined);
  }
});

test('main import is side-effect free and direct Node and Bun startup remain available', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'blackbox-startup-validation-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const imported = spawnSync(process.execPath, [
    '--import', 'tsx/esm', '--input-type=module', '--eval',
    `process.argv = [process.execPath, 'embedded-host', '--json'];
     const module = await import('./src/index.ts');
     if (typeof module.main !== 'function') throw new Error('main is not embeddable');
     process.stdout.write('embedded-ok');`,
  ], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'embedded-ok');
  assert.equal(existsSync(join(home, '.shadow')), false, 'import created operator state');

  const directNode = spawnSync(process.execPath, ['--import', 'tsx/esm', 'src/index.ts', '--version'], {
    cwd: process.cwd(), env, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(directNode.status, 0, directNode.stderr);
  assert.match(directNode.stdout, /^shadow \d+\./);
  assert.equal(existsSync(join(home, '.shadow')), false, 'direct --version created operator state');

  const directBun = spawnSync('bun', ['src/index.ts', '--version'], {
    cwd: process.cwd(), env, encoding: 'utf8', timeout: 30_000,
  });
  if ((directBun.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    t.skip('Bun is not installed');
    return;
  }
  assert.equal(directBun.status, 0, directBun.stderr);
  assert.match(directBun.stdout, /^shadow \d+\./);
});

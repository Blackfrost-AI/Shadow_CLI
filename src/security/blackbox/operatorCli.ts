import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as edSign,
  verify as edVerify,
} from 'node:crypto';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Budget, type ModelPrice } from '../../agent/budget.js';
import { ModelProfileResolver } from '../../agent/modelProfiles.js';
import {
  loadConfig,
  resolveEntryCredential,
  type ShadowConfig,
} from '../../config.js';
import { createProvider, entryStreamContract } from '../../provider/index.js';
import { vaultExists } from '../../auth/vault.js';
import { vaultUnlocked } from '../../state/globalStore.js';
import { resolveUnrestricted } from '../../buildProfile.js';
import { shadowFetch, type TransportTelemetryRecorder } from '../../safety/egress.js';
import { fail, type ToolContext, type ToolResult } from '../../tools/types.js';
import { makeConductorDispatcher } from '../../agent/conductorDispatcher.js';
import {
  BLACKBOX_VERSION,
  canonicalJson,
  engagementSpecSchema,
  resolveBlackboxClaimHeadPath,
  resolveBlackboxEvidenceHeadPath,
  runCapabilitySchema,
  sha256,
  type EngagementSpec,
  type RunCapability,
} from './contract.js';
import { SecretStoreCredentialResolver } from './integration.js';
import { BlackboxPolicyStore, type PolicyInput } from './policyStore.js';
import {
  openProductionTrust,
  provisionProductionTrust,
  type ProductionTrustComposition,
} from './productionTrust.js';
import {
  makeBlackboxProductionHostHandler,
  makeTerminalBlackboxProvisioningOptions,
  type BlackboxProductionProvisioningOptions,
} from './provisioning.js';
import { BlackboxRunCustody, custodyBinding } from './runCustody.js';
import { withBlackboxRunClaimExclusion, withBlackboxRunCleanupExclusion } from './runRegistry.js';
import {
  canonicalFuturePath,
  openSecretStore,
  pathContains,
  provisionSecretStore,
  type BlackboxSecretStore,
  type SecretBinding,
} from './secretStore.js';
import type { BlackboxRole } from './roles.js';
import type { BlackboxRuntimeOptions } from './runtime.js';

const ROLES = ['thinker', 'worker', 'verifier'] as const satisfies readonly BlackboxRole[];
const CONFIG_VERSION = 2;
const DELIVERY_VERSION = 'blackbox-operator-delivery-v1' as const;
const DELIVERY_DOMAIN = 'blackbox-operator-delivery-signature-v1';
const TEMPLATE_RUN_ID = 'operator_credential_template';
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

const absolutePath = z.string().min(1).max(4096).refine(isAbsolute, 'path must be absolute');
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const roleProfilesSchema = z.object({
  thinker: z.string().min(1).max(200),
  worker: z.string().min(1).max(200),
  verifier: z.string().min(1).max(200),
}).strict();

const secretBindingSchema = z.object({
  runId: z.string().min(1).max(256),
  policyGeneration: z.number().int().min(1).refine(Number.isSafeInteger),
  policyDigest: digestSchema,
  role: z.string().min(1).max(256),
  identity: z.string().min(1).max(256),
  origin: z.string().url().max(2048),
  method: z.string().regex(/^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]{0,31}$/),
  bodySha256: digestSchema,
  // Added for template-qualified credentials. Older config/custody records
  // without it remain readable and retain their legacy AAD.
  templateId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).optional(),
}).strict();

const credentialTemplateSchema = z.object({
  locator: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  binding: secretBindingSchema,
  identityHandle: z.string().regex(/^identity_[a-zA-Z0-9_-]{1,100}$/),
  templateId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  headerName: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
}).strict();

const operatorConfigSchema = z.object({
  version: z.literal(CONFIG_VERSION),
  operatorRoot: absolutePath,
  workspaceRoot: absolutePath,
  trustRoot: absolutePath,
  keyRoot: absolutePath,
  pinRoot: absolutePath,
  headsRoot: absolutePath,
  templateCustodyRoot: absolutePath,
  runCustodyRoot: absolutePath,
  registryPath: absolutePath,
  resourceDirectory: absolutePath,
  roleProfiles: roleProfilesSchema,
  credentialTemplates: z.array(credentialTemplateSchema).max(100),
}).strict();

export type BlackboxOperatorConfig = z.infer<typeof operatorConfigSchema>;
export type OperatorCredentialTemplate = z.infer<typeof credentialTemplateSchema>;

const deliverySchema = z.object({
  version: z.literal(DELIVERY_VERSION),
  capability: runCapabilitySchema,
  task: z.string().min(1).max(64_000),
  comparatorIds: z.array(z.string().min(1).max(200)).max(100),
  publicKeyId: digestSchema,
  signature: z.string().regex(/^[a-f0-9]{128}$/),
}).strict();

export type BlackboxOperatorDelivery = z.infer<typeof deliverySchema>;

export class BlackboxOperatorError extends Error {
  constructor(readonly code: 'blackbox_unavailable' | 'capability_denied' | 'binding_denied', message: string) {
    super(message);
    this.name = 'BlackboxOperatorError';
  }
}

function unavailable(message: string): never {
  throw new BlackboxOperatorError('blackbox_unavailable', message);
}

function denied(message: string): never {
  throw new BlackboxOperatorError('capability_denied', message);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function lstatOrNull(path: string) {
  try { return lstatSync(path); } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/** Unlike existsSync, this also detects dangling symlinks and other dirents. */
function pathEntryExists(path: string): boolean {
  return lstatOrNull(path) !== null;
}

function assertSafeComponents(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  const rel = relative(root, absolute);
  if (!rel) return;
  for (const component of rel.split(sep)) {
    current = join(current, component);
    const stat = lstatOrNull(current);
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink operator path: ${current}`);
    if (current !== absolute && !stat.isDirectory()) throw new Error(`non-directory operator path ancestor: ${current}`);
  }
}

function preparePrivateDirectory(path: string): void {
  const absolute = resolve(path);
  assertSafeComponents(absolute);
  mkdirSync(absolute, { recursive: true, mode: 0o700 });
  chmodSync(absolute, 0o700);
  assertSafeComponents(absolute);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700) throw new Error('operator directory must be a real 0700 directory');
}

function atomicPrivateJson(path: string, value: unknown): void {
  const parent = dirname(path);
  preparePrivateDirectory(parent);
  assertSafeComponents(path);
  const existing = lstatOrNull(path);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('unsafe operator file replacement');
  const temporary = join(parent, `.${randomBytes(12).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    chmodSync(path, 0o600);
    assertSafeComponents(path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

function readPrivateJson(path: string, maxBytes = MAX_CONFIG_BYTES): unknown {
  assertSafeComponents(path);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 || stat.size > maxBytes) {
    throw new Error(`unsafe operator file mode, links, or size: ${path}`);
  }
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o777) !== 0o600 || before.size > maxBytes) {
      throw new Error('unsafe operator file descriptor');
    }
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        bytes.length !== after.size || current.dev !== before.dev || current.ino !== before.ino ||
        !current.isFile() || current.isSymbolicLink()) {
      throw new Error('operator file changed while being read');
    }
    const text = bytes.toString('utf8');
    const value = JSON.parse(text) as unknown;
    if (text !== `${JSON.stringify(value, null, 2)}\n`) throw new Error('noncanonical operator JSON');
    return value;
  } finally {
    closeSync(fd);
  }
}

function pathsFor(globalDir: string) {
  const directory = join(resolve(globalDir), 'blackbox', 'operator');
  return {
    directory,
    configPath: join(directory, 'config.json'),
    deliveryPath: join(directory, 'active-capability.json'),
  };
}

export function readBlackboxOperatorConfig(globalDir: string): BlackboxOperatorConfig {
  const { directory, configPath } = pathsFor(globalDir);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) {
    unavailable('trusted-global operator directory is unsafe');
  }
  const config = operatorConfigSchema.parse(readPrivateJson(configPath));
  validateConfigLocations(config, globalDir);
  for (const root of persistentPrivateRoots(config)) assertExistingPrivateDirectory(root);
  return config;
}

function configRootEntries(config: BlackboxOperatorConfig): Array<readonly [string, string]> {
  return [
    ['workspaceRoot', config.workspaceRoot],
    ['operatorRoot', config.operatorRoot],
    ['trustRoot', config.trustRoot],
    ['keyRoot', config.keyRoot],
    ['pinRoot', config.pinRoot],
    ['headsRoot', config.headsRoot],
    ['templateCustodyRoot', config.templateCustodyRoot],
    ['runCustodyRoot', config.runCustodyRoot],
  ];
}

function persistentPrivateRoots(config: BlackboxOperatorConfig): string[] {
  return [config.workspaceRoot, config.operatorRoot, config.trustRoot, config.keyRoot, config.pinRoot, config.headsRoot];
}

function assertExistingPrivateDirectory(path: string): void {
  const absolute = resolve(path);
  assertSafeComponents(absolute);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) {
    unavailable(`operator root must be a real 0700 directory: ${absolute}`);
  }
}

function assertUniqueCredentialTemplates(templates: readonly { identityHandle: string; templateId: string; headerName: string }[]): void {
  const bindings = new Set<string>();
  for (const template of templates) {
    // HTTP field names are case-insensitive. The same identity/header may be
    // used by different templates, but never twice within one template.
    const binding = `${template.identityHandle}\0${template.templateId}\0${template.headerName.toLowerCase()}`;
    if (bindings.has(binding)) {
      unavailable('credential identity/template/header bindings must be unique');
    }
    bindings.add(binding);
  }
}

function validateConfigLocations(config: BlackboxOperatorConfig, globalDir: string): void {
  assertUniqueCredentialTemplates(config.credentialTemplates);
  const roots = [...configRootEntries(config), ['globalDir', resolve(globalDir)] as const].map(([name, path]) => {
    const absolute = resolve(path);
    const canonical = canonicalFuturePath(absolute);
    if (canonical !== absolute) unavailable(`${name} must not use a symlink or physical-path alias`);
    return [name, absolute, canonical] as const;
  });
  for (let left = 0; left < roots.length; left++) {
    for (let right = left + 1; right < roots.length; right++) {
      const a = roots[left]!;
      const b = roots[right]!;
      if (pathContains(a[1], b[1]) || pathContains(b[1], a[1]) ||
          pathContains(a[2], b[2]) || pathContains(b[2], a[2])) {
        unavailable(`${a[0]} and ${b[0]} must be pairwise disjoint`);
      }
    }
  }
  const operatorRoot = resolve(config.operatorRoot);
  for (const path of [config.registryPath, config.resourceDirectory]) {
    const absolute = resolve(path);
    if (absolute === operatorRoot || !pathContains(operatorRoot, absolute) ||
        canonicalFuturePath(absolute) !== absolute || !pathContains(operatorRoot, canonicalFuturePath(absolute))) {
      unavailable('run registry and resources must remain canonically inside the operator audit root');
    }
  }
}

function writeBlackboxOperatorConfig(globalDir: string, config: BlackboxOperatorConfig): void {
  const parsed = operatorConfigSchema.parse(config);
  validateConfigLocations(parsed, globalDir);
  atomicPrivateJson(pathsFor(globalDir).configPath, parsed);
}

function validatePolicyHeads(config: BlackboxOperatorConfig, spec: EngagementSpec): void {
  if (!spec.trustedClaimHeadPath) unavailable('production operator policy requires an authenticated claim head');
  const runIds = [`run_${'0'.repeat(32)}`, `run_${'1'.repeat(32)}`] as const;
  const headsRoot = canonicalFuturePath(config.headsRoot);
  const evidencePaths = runIds.map((runId) => resolveBlackboxEvidenceHeadPath(spec, runId, true));
  const claimPaths = runIds.map((runId) => resolveBlackboxClaimHeadPath(spec, runId, true)!);
  if (evidencePaths[0] === evidencePaths[1] || claimPaths[0] === claimPaths[1]) {
    unavailable('trusted head templates must resolve to distinct paths for distinct runs');
  }
  for (const path of [...evidencePaths, ...claimPaths]) {
    const canonical = canonicalFuturePath(path);
    if (canonical !== path || !pathContains(headsRoot, canonical) || canonical === headsRoot) {
      unavailable('trusted evidence and claim heads must remain canonically inside the disjoint headsRoot');
    }
  }
  if (new Set([...evidencePaths, ...claimPaths]).size !== 4) {
    unavailable('evidence and claim heads must be distinct across runs and kinds');
  }
}

function exactRoleProfiles(config: BlackboxOperatorConfig, spec: EngagementSpec): void {
  const expected = ROLES.map((role) => config.roleProfiles[role]);
  if (new Set(expected).size !== ROLES.length || spec.providerProfiles.length !== ROLES.length ||
      ROLES.some((role) => !spec.providerProfiles.includes(config.roleProfiles[role]))) {
    unavailable('authenticated provider pool must contain exactly the three approved role profiles');
  }
  if (spec.maxDepth !== 0 || spec.policyGeneration < 1 || !spec.maxCostUSD) {
    unavailable('production operator policy requires generation >= 1, maxDepth 0, and cost authority');
  }
  validatePolicyHeads(config, spec);
}

function preflightPolicy(config: BlackboxOperatorConfig, input: PolicyInput): EngagementSpec {
  const parsed = engagementSpecSchema.parse({
    ...input,
    version: input.version ?? BLACKBOX_VERSION,
    operatorRoot: config.operatorRoot,
    policyGeneration: input.policyGeneration ?? 0,
    policyDigest: '0'.repeat(64),
  });
  const normalized = { ...parsed, policyDigest: '' };
  const spec = engagementSpecSchema.parse({ ...normalized, policyDigest: sha256(canonicalJson(normalized)) });
  exactRoleProfiles(config, spec);
  return spec;
}

interface OperatorTrustContext {
  composition: ProductionTrustComposition;
  store: BlackboxPolicyStore;
}

function openOperatorTrust(config: BlackboxOperatorConfig): OperatorTrustContext {
  const composition = openProductionTrust({ keyRoot: config.keyRoot });
  for (const name of ['workspaceRoot', 'operatorRoot', 'trustRoot', 'keyRoot', 'pinRoot'] as const) {
    if (resolve(composition.identity[name]) !== resolve(config[name])) {
      unavailable(`configured ${name} does not match the opened production trust identity`);
    }
  }
  assertExistingPrivateDirectory(config.headsRoot);
  return { composition, store: composition.createPolicyStore() };
}

function policyStoreFor(config: BlackboxOperatorConfig): BlackboxPolicyStore {
  return openOperatorTrust(config).store;
}

function templateBinding(spec: EngagementSpec, input: {
  identityHandle: string;
  templateId: string;
  role: string;
}): SecretBinding {
  const identity = spec.identities.find((item) => item.handle === input.identityHandle);
  const template = spec.requestTemplates.find((item) => item.id === input.templateId);
  if (!identity || !template || !identity.requestTemplateIds.includes(template.id) ||
      !identity.origins.includes(new URL(template.url).origin)) {
    throw new Error('credential identity/template is outside authenticated policy');
  }
  if (input.role !== 'worker' && input.role !== 'verifier') throw new Error('credential role must be worker or verifier');
  for (const comparator of spec.comparators) {
    if (comparator.baselineIdentityHandle === identity.handle && input.role !== 'worker') {
      throw new Error('baseline identity credential must be bound to worker');
    }
    if (comparator.testIdentityHandle === identity.handle && input.role !== 'verifier') {
      throw new Error('test identity credential must be bound to verifier');
    }
  }
  return {
    runId: TEMPLATE_RUN_ID,
    policyGeneration: spec.policyGeneration,
    policyDigest: spec.policyDigest,
    role: input.role,
    identity: identity.handle,
    origin: new URL(template.url).origin,
    method: template.method,
    bodySha256: sha256(template.body ?? ''),
    templateId: template.id,
  };
}

function validateStoredTemplate(config: BlackboxOperatorConfig, spec: EngagementSpec, template: OperatorCredentialTemplate): void {
  const expected = templateBinding(spec, { ...template, role: template.binding.role });
  const legacyExpected = { ...expected };
  delete legacyExpected.templateId;
  // Config version 2 predates template-qualified AAD. Accept its exact legacy
  // binding, but never accept a mismatched explicit templateId.
  if ((canonicalJson(expected) !== canonicalJson(template.binding) &&
       canonicalJson(legacyExpected) !== canonicalJson(template.binding)) ||
      template.binding.identity !== template.identityHandle) {
    denied('stored credential template is stale or outside authenticated policy');
  }
  if (['cookie', 'host', 'content-length', 'connection'].includes(template.headerName.toLowerCase())) {
    denied('credential header name is not approved');
  }
}

function openTemplateCustody(config: BlackboxOperatorConfig): BlackboxSecretStore {
  return openSecretStore({ operatorRoot: config.templateCustodyRoot, workerRoots: [config.workspaceRoot] });
}

async function readStdinJson(maxBytes = MAX_INPUT_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error('operator stdin exceeds size limit');
    chunks.push(bytes);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) throw new Error('operator stdin is empty');
  return JSON.parse(text) as unknown;
}

function readPolicyInput(path: string): PolicyInput {
  return readPrivateJson(resolve(path), MAX_INPUT_BYTES) as PolicyInput;
}

function parseArgs(args: readonly string[]): Record<string, string | string[] | boolean> {
  const out: Record<string, string | string[] | boolean> = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith('--')) throw new Error(`unexpected operator argument: ${arg}`);
    const next = args[index + 1];
    if (next === undefined || next.startsWith('--')) {
      out[arg.slice(2)] = true;
    } else {
      const key = arg.slice(2);
      const value = next;
      index++;
      const previous = out[key];
      if (Array.isArray(previous)) previous.push(value);
      else if (previous !== undefined) out[key] = [String(previous), value];
      else out[key] = value;
    }
  }
  return out;
}

function stringArg(args: Record<string, string | string[] | boolean>, name: string, required = true): string | undefined {
  const value = args[name];
  if (typeof value === 'string' && value) return value;
  if (required) throw new Error(`--${name} requires one value`);
  return undefined;
}

function absoluteArg(args: Record<string, string | string[] | boolean>, name: string): string {
  const value = stringArg(args, name);
  if (!value || !isAbsolute(value)) throw new Error(`--${name} must be an absolute path`);
  return resolve(value);
}

const HELP = `usage: shadow blackbox <init|credentials|issue|run|cleanup> [options]

Operator-only administration; never a model-selectable tool. Secrets are accepted only as
base64url JSON on stdin and are encrypted with the existing blackbox custody store.

  init --policy <0600.json> --operator-root <abs> --workspace-root <abs>
       --trust-root <abs> --key-root <abs> --pin-root <abs> --heads-root <abs>
       --template-custody-root <abs> --run-custody-root <abs>
       --thinker <global-preset> --worker <global-preset> --verifier <global-preset>
  credentials < stdin JSON: [{"identityHandle","templateId","role","headerName","secretBase64url"}]
  issue --task-file <0600.txt> [--comparator <id> ...] [--ttl-ms <positive>]
  run
  cleanup

Policy input must use policyGeneration >= 1, maxDepth 0, maxCostUSD, exactly the three role
profiles in providerProfiles, and distinct per-run evidence/claim templates inside headsRoot.
All workspace/operator/trust/key/pin/heads/template/run roots must be pairwise disjoint and
private. The five production-trust roots and headsRoot are 0700; trust/key/pin/heads start empty,
and trustRoot contains only anchor records/lock. Existing source keys or policy require explicit
recovery, not blind init retry. Provider transport byte telemetry is not exposed by the current
Provider API, so direct runs fail closed on unknown wire bytes rather than mislabeling app bytes.
run replays without decrypting credentials. cleanup revokes the policy and destroys credential
custody after confirming no active/uncertain registry runs; signed policy/evidence are retained.`;

async function initCommand(globalDir: string, args: readonly string[]): Promise<string> {
  const parsed = parseArgs(args);
  const policyPath = absoluteArg(parsed, 'policy');
  const config: BlackboxOperatorConfig = {
    version: CONFIG_VERSION,
    operatorRoot: absoluteArg(parsed, 'operator-root'),
    workspaceRoot: absoluteArg(parsed, 'workspace-root'),
    trustRoot: absoluteArg(parsed, 'trust-root'),
    keyRoot: absoluteArg(parsed, 'key-root'),
    pinRoot: absoluteArg(parsed, 'pin-root'),
    headsRoot: absoluteArg(parsed, 'heads-root'),
    templateCustodyRoot: absoluteArg(parsed, 'template-custody-root'),
    runCustodyRoot: absoluteArg(parsed, 'run-custody-root'),
    registryPath: resolve(absoluteArg(parsed, 'operator-root'), '.shadow', 'blackbox', 'operator-runs.sqlite'),
    resourceDirectory: resolve(absoluteArg(parsed, 'operator-root'), '.shadow', 'blackbox', 'operator-resources'),
    roleProfiles: {
      thinker: stringArg(parsed, 'thinker')!,
      worker: stringArg(parsed, 'worker')!,
      verifier: stringArg(parsed, 'verifier')!,
    },
    credentialTemplates: [],
  };
  validateConfigLocations(config, globalDir);
  if (lstatOrNull(pathsFor(globalDir).configPath)) throw new Error('trusted-global blackbox operator config already exists');
  const input = readPolicyInput(policyPath);
  if (input.policyGeneration === undefined || input.policyGeneration < 1) throw new Error('policyGeneration must be explicitly >= 1');
  preflightPolicy(config, input);
  for (const root of persistentPrivateRoots(config)) {
    if (lstatOrNull(root)) assertExistingPrivateDirectory(root);
  }
  for (const root of [config.trustRoot, config.keyRoot, config.pinRoot, config.headsRoot]) {
    if (lstatOrNull(root) && readdirSync(root).length !== 0) throw new Error(`new operator custody root is not empty: ${root}`);
  }
  for (const root of [config.templateCustodyRoot, config.runCustodyRoot]) {
    if (lstatOrNull(root)) {
      assertExistingPrivateDirectory(root);
      if (readdirSync(root).length !== 0) throw new Error(`new credential custody root is not empty: ${root}`);
    }
  }
  for (const path of [config.registryPath, config.resourceDirectory]) {
    if (lstatOrNull(path)) throw new Error(`operator run destination already exists: ${path}`);
  }
  assertSafeComponents(pathsFor(globalDir).configPath);
  if (lstatOrNull(pathsFor(globalDir).directory)) assertExistingPrivateDirectory(pathsFor(globalDir).directory);
  const keyDirectory = join(config.operatorRoot, '.shadow', 'blackbox', 'keys');
  for (const name of [
    'policy-signing-private.pem', 'policy-signing-public.pem',
    'evidence-signing-private.json', 'evidence-signing-public.json',
    'claim-signing-private.json', 'claim-signing-public.json',
  ]) {
    if (lstatOrNull(join(keyDirectory, name))) throw new Error(`production source key custody already exists: ${name}`);
  }
  if (lstatOrNull(join(config.operatorRoot, '.shadow', 'blackbox', 'policy.json'))) {
    throw new Error('blackbox policy already exists; use explicit recovery');
  }
  preparePrivateDirectory(config.headsRoot);
  const composition = provisionProductionTrust({
    workspaceRoot: config.workspaceRoot,
    operatorRoot: config.operatorRoot,
    trustRoot: config.trustRoot,
    keyRoot: config.keyRoot,
    pinRoot: config.pinRoot,
    epochId: randomBytes(32).toString('hex'),
  });
  const store = composition.createPolicyStore();
  const spec = store.create({ ...input, operatorRoot: config.operatorRoot });
  exactRoleProfiles(config, spec);
  const templateCustody = provisionSecretStore({
    operatorRoot: config.templateCustodyRoot,
    workerRoots: [config.workspaceRoot],
  });
  templateCustody.cleanup();
  new BlackboxRunCustody({ operatorRoot: config.runCustodyRoot, workerRoots: [config.workspaceRoot] });
  writeBlackboxOperatorConfig(globalDir, config);
  return `Initialized ${spec.engagementId} at policy generation ${spec.policyGeneration}; digest ${spec.policyDigest}.\n`;
}

const credentialInputSchema = z.array(z.object({
  identityHandle: z.string().regex(/^identity_[a-zA-Z0-9_-]{1,100}$/),
  templateId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  role: z.enum(['worker', 'verifier']),
  headerName: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  secretBase64url: z.string().regex(/^[A-Za-z0-9_-]+$/).max(87_384),
}).strict()).min(1).max(100);

async function credentialsCommand(
  globalDir: string,
  beforeAdministrativeWrite: () => void,
): Promise<string> {
  const input = credentialInputSchema.parse(await readStdinJson());
  const registryPath = readBlackboxOperatorConfig(globalDir).registryPath;
  beforeAdministrativeWrite();
  return withBlackboxRunClaimExclusion(registryPath, () => {
  const config = readBlackboxOperatorConfig(globalDir);
  const spec = policyStoreFor(config).current();
  exactRoleProfiles(config, spec);
  assertUniqueCredentialTemplates([...config.credentialTemplates, ...input]);
  const custody = openTemplateCustody(config);
  const templates = [...config.credentialTemplates];
  try {
    for (const entry of input) {
      const binding = templateBinding(spec, entry);
      const encoded = entry.secretBase64url;
      const plaintext = Buffer.from(encoded, 'base64url');
      if (plaintext.length === 0 || plaintext.length > 64 * 1024 || plaintext.toString('base64url') !== encoded) {
        throw new Error('secretBase64url is not canonical or has an invalid length');
      }
      let locator: string;
      try {
        locator = custody.sealEvidence(plaintext, binding);
      } finally {
        plaintext.fill(0);
      }
      templates.push({
        locator,
        binding,
        identityHandle: entry.identityHandle,
        templateId: entry.templateId,
        headerName: entry.headerName,
      });
    }
    writeBlackboxOperatorConfig(globalDir, { ...config, credentialTemplates: templates });
  } finally {
    custody.cleanup();
  }
  return `Sealed ${input.length} credential template(s); no plaintext credential was persisted.\n`;
  });
}

function policyPrivateKey(store: BlackboxPolicyStore) {
  const recorded = z.object({ namespace: z.literal('policy-signing'), privateKey: z.string().min(1) }).strict()
    .parse(readPrivateJson(store.privateKeyPath, 64 * 1024));
  return createPrivateKey({ key: recorded.privateKey, format: 'pem' });
}

function policyPublicKey(store: BlackboxPolicyStore) {
  const recorded = z.object({
    namespace: z.literal('policy-signing'), publicKeyId: digestSchema, publicKey: z.string().min(1),
  }).strict().parse(readPrivateJson(store.publicKeyPath, 64 * 1024));
  const key = createPublicKey({ key: recorded.publicKey, format: 'pem' });
  const der = key.export({ type: 'spki', format: 'der' }) as Buffer;
  if (sha256(der) !== recorded.publicKeyId) denied('policy public key identity mismatch');
  return { key, keyId: recorded.publicKeyId };
}

function deliveryPayload(delivery: Omit<BlackboxOperatorDelivery, 'signature'>): Buffer {
  return Buffer.from(canonicalJson({ domain: DELIVERY_DOMAIN, payload: delivery }));
}

function validateComparatorSelection(spec: EngagementSpec, comparatorIds: readonly string[]): void {
  if (comparatorIds.length > 100 || new Set(comparatorIds).size !== comparatorIds.length ||
      (comparatorIds.length === 0 ? spec.comparators.length !== 0 :
        comparatorIds.some((id) => !spec.comparators.some((comparator) => comparator.id === id)))) {
    denied('issue comparators must be a distinct exact selection; empty is valid only for an observation-only policy');
  }
}

async function issueCommand(
  globalDir: string,
  args: readonly string[],
  beforeAdministrativeWrite: () => void,
): Promise<string> {
  const parsed = parseArgs(args);
  const registryPath = readBlackboxOperatorConfig(globalDir).registryPath;
  const taskPath = absoluteArg(parsed, 'task-file');
  const taskStat = lstatSync(taskPath);
  if (!taskStat.isFile() || taskStat.isSymbolicLink() || (taskStat.mode & 0o777) !== 0o600 || taskStat.size > 64_000) {
    throw new Error('task-file must be a regular 0600 file no larger than 64000 bytes');
  }
  const task = readFileSync(taskPath, 'utf8');
  if (!task || task.length > 64_000) throw new Error('task must contain between 1 and 64000 characters');
  beforeAdministrativeWrite();
  return withBlackboxRunClaimExclusion(registryPath, () => {
  const config = readBlackboxOperatorConfig(globalDir);
  const store = policyStoreFor(config);
  const spec = store.current();
  exactRoleProfiles(config, spec);
  const rawComparators = parsed.comparator;
  const comparatorIds = rawComparators === undefined ? spec.comparators.map((item) => item.id)
    : Array.isArray(rawComparators) ? rawComparators : [String(rawComparators)];
  validateComparatorSelection(spec, comparatorIds);
  const ttlRaw = stringArg(parsed, 'ttl-ms', false);
  const ttlMs = ttlRaw === undefined ? undefined : Number(ttlRaw);
  if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)) throw new Error('--ttl-ms must be a positive safe integer');
  const capability = store.issueCapability({
    engagementId: spec.engagementId,
    maxDepth: 0,
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
  store.authorize(capability);
  const publicKey = policyPublicKey(store);
  if (publicKey.keyId !== capability.publicKeyId) denied('capability and policy key identities differ');
  const unsigned: Omit<BlackboxOperatorDelivery, 'signature'> = {
    version: DELIVERY_VERSION,
    capability,
    task,
    comparatorIds,
    publicKeyId: publicKey.keyId,
  };
  const delivery: BlackboxOperatorDelivery = {
    ...unsigned,
    signature: edSign(null, deliveryPayload(unsigned), policyPrivateKey(store)).toString('hex'),
  };
  deliverySchema.parse(delivery);
  atomicPrivateJson(pathsFor(globalDir).deliveryPath, delivery);
  return `Issued signed delivery ${capability.runId} for ${comparatorIds.length} comparator(s); expiry ${capability.expiresAt}.\n`;
  });
}

function verifiedDelivery(globalDir: string): { config: BlackboxOperatorConfig; delivery: BlackboxOperatorDelivery } {
  let config: BlackboxOperatorConfig;
  let delivery: BlackboxOperatorDelivery;
  try {
    config = readBlackboxOperatorConfig(globalDir);
    delivery = deliverySchema.parse(readPrivateJson(pathsFor(globalDir).deliveryPath));
  } catch (error) {
    if (error instanceof BlackboxOperatorError) throw error;
    unavailable('trusted-global operator configuration or active delivery is unavailable');
  }
  const store = policyStoreFor(config);
  let spec: EngagementSpec;
  try {
    spec = store.authorize(delivery.capability);
    exactRoleProfiles(config, spec);
  } catch (error) {
    if (error instanceof BlackboxOperatorError) throw error;
    denied('active capability is not authorized by the current engagement policy');
  }
  if (delivery.publicKeyId !== delivery.capability.publicKeyId) {
    denied('active delivery binding is outside authenticated policy');
  }
  validateComparatorSelection(spec, delivery.comparatorIds);
  try {
    const publicKey = policyPublicKey(store);
    if (publicKey.keyId !== delivery.publicKeyId) denied('delivery key identity mismatch');
    const { signature: _signature, ...unsigned } = delivery;
    if (!edVerify(null, deliveryPayload(unsigned), publicKey.key, Buffer.from(delivery.signature, 'hex'))) {
      denied('delivery signature verification failed');
    }
  } catch (error) {
    if (error instanceof BlackboxOperatorError) throw error;
    denied('delivery signature could not be authenticated');
  }
  return { config, delivery };
}

/** Host-only authority injection. Model-supplied capability fields are deliberately rejected. */
export class OperatorCapabilityDelivery {
  constructor(private readonly globalDir: string) {}

  active(): BlackboxOperatorDelivery {
    return verifiedDelivery(this.globalDir).delivery;
  }

  deliver(rawInput: unknown): {
    version: typeof BLACKBOX_VERSION;
    capability: RunCapability;
    task: string;
    comparatorIds: string[];
  } {
    const { delivery } = verifiedDelivery(this.globalDir);
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new BlackboxOperatorError('binding_denied', 'blackbox delivery input must be an object');
    }
    const record = rawInput as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'comparatorIds,task,version' ||
        record.version !== BLACKBOX_VERSION || record.task !== delivery.task ||
        !Array.isArray(record.comparatorIds) ||
        canonicalJson(record.comparatorIds) !== canonicalJson(delivery.comparatorIds)) {
      throw new BlackboxOperatorError('binding_denied', 'raw input does not exactly match the active signed delivery');
    }
    return {
      version: BLACKBOX_VERSION,
      capability: delivery.capability,
      task: delivery.task,
      comparatorIds: [...delivery.comparatorIds],
    };
  }

  deliverActive() {
    const { delivery } = verifiedDelivery(this.globalDir);
    return this.deliver({ version: BLACKBOX_VERSION, task: delivery.task, comparatorIds: delivery.comparatorIds });
  }

  failure(error: unknown, started = Date.now()): ToolResult {
    return operatorDeliveryFailure(error, started);
  }
}

export function operatorDeliveryErrorCode(error: unknown): 'blackbox_unavailable' | 'capability_denied' | 'binding_denied' {
  return error instanceof BlackboxOperatorError ? error.code : 'blackbox_unavailable';
}

export function operatorDeliveryFailure(error: unknown, started = Date.now()): ToolResult {
  const code = operatorDeliveryErrorCode(error);
  const message = code === 'blackbox_unavailable'
    ? 'blackbox-v1 operator configuration or dependencies are unavailable; legacy-v1 was not substituted.'
    : code === 'capability_denied'
      ? 'The active operator capability or delivery signature was rejected; legacy-v1 was not substituted.'
      : 'The blackbox-v1 request does not match its signed operator delivery; legacy-v1 was not substituted.';
  return fail('conductor', 'read', Math.max(0, Date.now() - started), code, message, false);
}

interface OperatorRuntime {
  options: {
    policyStore: BlackboxPolicyStore;
    productionTrust: ProductionTrustComposition;
    providerWireBytes: BlackboxRuntimeOptions['providerWireBytes'];
    roleProfiles: Readonly<Record<BlackboxRole, string>>;
    priceTable: Readonly<Record<string, ModelPrice>>;
    provisionCredentials: BlackboxProductionProvisioningOptions['provisionCredentials'];
    registryPath: string;
    resourceDirectory: string;
    workspaceRoot: string;
    fetch: BlackboxProductionProvisioningOptions['fetch'];
  };
  close: () => Promise<void>;
}

function makeOperatorRuntime(config: BlackboxOperatorConfig, priceTable: Readonly<Record<string, ModelPrice>>): OperatorRuntime {
  const { composition, store } = openOperatorTrust(config);
  const active = new Set<BlackboxRunCustody>();
  const closeCustody = async (custody: BlackboxRunCustody): Promise<void> => {
    try { custody.close(); } finally { active.delete(custody); }
  };
  const provisionCredentials: BlackboxProductionProvisioningOptions['provisionCredentials'] = async (input) => {
    exactRoleProfiles(config, input.spec);
    for (const template of config.credentialTemplates) validateStoredTemplate(config, input.spec, template);
    const templates = openTemplateCustody(config);
    const custody = new BlackboxRunCustody({
      operatorRoot: config.runCustodyRoot,
      workerRoots: [config.workspaceRoot],
    });
    active.add(custody);
    let runStore: BlackboxSecretStore | undefined;
    try {
      runStore = custody.open(input.capability);
      const credentialHandles: Record<string, Record<string, string>> = {};
      for (const template of config.credentialTemplates) {
        const plaintext = templates.openEvidence(template.locator, template.binding);
        try {
          const binding = custodyBinding(input.capability, {
            role: template.binding.role,
            identity: template.identityHandle,
            origin: template.binding.origin,
            method: template.binding.method,
            bodySha256: template.binding.bodySha256,
            templateId: template.templateId,
          });
          const handle = runStore.sealCredential(plaintext, binding);
          (credentialHandles[template.identityHandle] ??= {})[
            `header-template:${template.templateId}:${template.headerName}`
          ] = handle;
        } finally {
          plaintext.fill(0);
        }
      }
      const resolver = new SecretStoreCredentialResolver(runStore);
      let closed = false;
      return {
        credentialHandles,
        credentialResolver: resolver,
        close: async () => {
          if (closed) return;
          closed = true;
          await closeCustody(custody);
        },
      };
    } catch (error) {
      await closeCustody(custody).catch(() => {});
      throw error;
    } finally {
      templates.cleanup();
    }
  };
  return {
    options: {
      policyStore: store,
      productionTrust: composition,
      // Provider exposes normalized events, not raw transport frames or socket counters.
      // Zero is the runtime's explicit unavailable sentinel; never substitute app bytes.
      providerWireBytes: () => 0,
      roleProfiles: config.roleProfiles,
      priceTable,
      provisionCredentials,
      registryPath: config.registryPath,
      resourceDirectory: config.resourceDirectory,
      workspaceRoot: config.workspaceRoot,
      // Operator-authorized targets still traverse the mandatory egress broker. Unlike the
      // model-tier netguard default, the metadata tier permits approved private/loopback targets
      // while retaining DNS pinning, cloud-metadata denial, offline enforcement, and receipts.
      fetch: (url, init, signal, transportTelemetry?: TransportTelemetryRecorder) => shadowFetch(url, { ...init, signal }, {
        purpose: 'http-probe', origin: 'user', ssrf: 'metadata',
        ...(transportTelemetry ? { transportTelemetry } : {}),
      }),
    },
    close: async () => {
      const failures: unknown[] = [];
      for (const custody of [...active]) {
        try { await closeCustody(custody); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'operator custody cleanup failed');
    },
  };
}

function trustedGlobalConfig(globalDir: string): ShadowConfig {
  // GLOBAL_DIR is the configuration root, not the operator's project. Project-layered models,
  // prices, endpoints, and budgets never become blackbox authority.
  return loadConfig(resolve(globalDir), {});
}

function profilesFor(globalDir: string, config: BlackboxOperatorConfig, cfg: ShadowConfig): ModelProfileResolver {
  const models = cfg.trustedGlobalModelPresets ?? [];
  const first = models.find((entry) => entry.label === config.roleProfiles.thinker);
  if (!first) unavailable('approved thinker profile is not present in trusted-global config');
  const credential = resolveEntryCredential(first, { vaultIsLocked: vaultExists() && !vaultUnlocked() });
  if (!credential.ok) unavailable(`approved thinker credential is ${credential.reason}`);
  const current = createProvider({
    provider: first.provider,
    model: first.model,
    ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
    ...(credential.authToken ? { authToken: credential.authToken } : {}),
    ...(first.baseUrl ? { baseUrl: first.baseUrl } : {}),
    ...(first.selfHosted ? { selfHosted: true } : {}),
    ...entryStreamContract(first, cfg.stream),
  }, first);
  return new ModelProfileResolver({
    cfg: { ...cfg, models },
    current: () => ({ provider: current, model: first.model }),
    baseContextPolicy: {
      contextBudget: cfg.contextBudget,
      triggerRatio: cfg.summarizeTriggerRatio,
      keepLastTurns: cfg.keepLastTurns,
    },
  });
}

function composeOperatorHandler(config: BlackboxOperatorConfig, profiles: ModelProfileResolver, priceTable: Readonly<Record<string, ModelPrice>>) {
  const runtime = makeOperatorRuntime(config, priceTable);
  const adapted = makeTerminalBlackboxProvisioningOptions({
    ...runtime.options,
    resolveProfile: (reference) => profiles.resolve(reference),
  });
  return {
    runtime,
    handler: makeBlackboxProductionHostHandler({
      ...adapted,
      fetch: runtime.options.fetch,
      providerWireBytes: runtime.options.providerWireBytes,
      workspaceRoot: config.workspaceRoot,
    }),
  };
}

function operatorContext(config: BlackboxOperatorConfig, spec: EngagementSpec, priceTable: Readonly<Record<string, ModelPrice>>): ToolContext {
  const rootBudget = new Budget({
    maxIterations: Math.max(100, spec.maxRounds * 100),
    maxTotalTokens: spec.maxTokens,
    maxCostUSD: spec.maxCostUSD,
    maxWallClockSec: spec.maxWallClockSec,
  }, 'blackbox-operator', priceTable, Date.now());
  return {
    workspaceRoot: config.workspaceRoot,
    additionalRoots: [],
    signal: new AbortController().signal,
    dryRun: false,
    log: () => {},
    rootBudget,
    parentBudget: rootBudget,
    toolCallId: `operator_${randomBytes(16).toString('hex')}`,
    sessionId: 'local-operator',
  };
}

async function runCommand(globalDir: string): Promise<string> {
  const { config, delivery } = verifiedDelivery(globalDir);
  const cfg = trustedGlobalConfig(globalDir);
  const profiles = profilesFor(globalDir, config, cfg);
  const { runtime, handler } = composeOperatorHandler(config, profiles, cfg.priceTable);
  const spec = runtime.options.policyStore.authorize(delivery.capability);
  const ctx = operatorContext(config, spec, cfg.priceTable);
  const legacy = {
    name: 'conductor', description: 'legacy unavailable in operator admin run', risk: 'write' as const,
    inputSchema: z.any(),
    run: async () => fail('conductor', 'read', 0, 'blackbox_unavailable', 'legacy-v1 was not substituted.', false),
  };
  const dispatcher = makeConductorDispatcher({ legacy, blackbox: handler });
  try {
    const input = new OperatorCapabilityDelivery(globalDir).deliverActive();
    const result = await dispatcher.run(input, ctx);
    return `${JSON.stringify(result)}\n`;
  } finally {
    await runtime.close();
  }
}

function assertRegistryQuiescent(config: BlackboxOperatorConfig): void {
  const stat = lstatOrNull(config.registryPath);
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('cleanup registry path must be a regular non-symlink file');
  const db = new DatabaseSync(config.registryPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT run_id, state FROM runs WHERE state IN ('provisioning','ready','uncertain')").all() as Array<{ run_id: string; state: string }>;
    if (rows.length) throw new Error(`cleanup refused while ${rows.length} run(s) are active or uncertain`);
  } finally {
    db.close();
  }
}

function assertAllowedCustodyEntries(root: string, allowed: Readonly<Record<string, 'directory' | 'file'>>): string[] {
  assertSafeComponents(root);
  const entries = readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const expected = allowed[entry.name];
    if (!expected || entry.isSymbolicLink() || (expected === 'directory' ? !entry.isDirectory() : !entry.isFile())) {
      throw new Error(`unexpected entry in dedicated credential custody root: ${join(root, entry.name)}`);
    }
  }
  return entries.map((entry) => entry.name);
}

function assertDigestJsonEntries(root: string, requiredFiles: readonly string[] = [], allowMissing = false): void {
  assertSafeComponents(root);
  if (!pathEntryExists(root)) {
    if (allowMissing) return;
    throw new Error(`missing credential custody directory: ${root}`);
  }
  const entries = readdirSync(root, { withFileTypes: true });
  const required = new Set(requiredFiles);
  for (const name of required) {
    if (!allowMissing && !entries.some((entry) => entry.name === name && entry.isFile() && !entry.isSymbolicLink())) {
      throw new Error(`missing credential custody file: ${join(root, name)}`);
    }
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() ||
        (!/^[a-f0-9]{64}\.json$/.test(entry.name) && !required.has(entry.name))) {
      throw new Error(`unexpected entry in dedicated credential custody root: ${join(root, entry.name)}`);
    }
  }
}

function assertSecretStoreLayout(root: string, additionalRootFiles: readonly string[] = [], allowMissing = false): void {
  const rootFiles = Object.fromEntries([
    ...additionalRootFiles, 'custody.json', 'policy-revoked.json',
  ].map((name) => [name, 'file' as const]));
  assertAllowedCustodyEntries(root, { ...rootFiles, durable: 'directory', runs: 'directory' });
  const durableRoot = join(root, 'durable');
  if (pathEntryExists(durableRoot)) {
    assertAllowedCustodyEntries(durableRoot, {
      'evidence-encryption.json': 'file', 'evidence-signing.json': 'file',
      'policy-signing.json': 'file', evidence: 'directory',
    });
    assertDigestJsonEntries(join(durableRoot, 'evidence'), [], allowMissing);
  } else if (!allowMissing) {
    throw new Error(`missing credential custody directory: ${durableRoot}`);
  }
  const runsRoot = join(root, 'runs');
  if (!pathEntryExists(runsRoot)) {
    if (allowMissing) return;
    throw new Error(`missing credential custody directory: ${runsRoot}`);
  }
  assertSafeComponents(runsRoot);
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !/^[A-Za-z0-9_-]{24}$/.test(entry.name)) {
      throw new Error(`unexpected credential run epoch: ${join(runsRoot, entry.name)}`);
    }
    assertDigestJsonEntries(join(runsRoot, entry.name), ['credential-encryption.json'], allowMissing);
  }
}

function assertCleanupCustodyLayout(config: BlackboxOperatorConfig, allowMissing = false): void {
  if (pathEntryExists(config.templateCustodyRoot)) {
    assertExistingPrivateDirectory(config.templateCustodyRoot);
    assertSecretStoreLayout(config.templateCustodyRoot, [], allowMissing);
  }
  if (!pathEntryExists(config.runCustodyRoot)) return;
  assertExistingPrivateDirectory(config.runCustodyRoot);
  assertAllowedCustodyEntries(config.runCustodyRoot, { locks: 'directory', runs: 'directory' });
  const locksRoot = join(config.runCustodyRoot, 'locks');
  if (pathEntryExists(locksRoot) && readdirSync(locksRoot).length !== 0) {
    throw new Error('cleanup refused while credential custody locks remain; explicit recovery is required');
  }
  const runsRoot = join(config.runCustodyRoot, 'runs');
  if (!pathEntryExists(runsRoot)) return;
  for (const runId of readdirSync(runsRoot)) {
    if (!/^run_[a-f0-9]{32}$/.test(runId)) throw new Error(`unexpected credential custody run: ${runId}`);
    const runRoot = join(runsRoot, runId);
    assertExistingPrivateDirectory(runRoot);
    assertSecretStoreLayout(runRoot, ['capability.json'], allowMissing);
  }
}

function destroyRunCustodyRoot(config: BlackboxOperatorConfig, allowMissing: boolean): void {
  if (!pathEntryExists(config.runCustodyRoot)) return;
  const runsRoot = join(config.runCustodyRoot, 'runs');
  if (pathEntryExists(runsRoot)) {
    for (const runId of readdirSync(runsRoot)) {
      const runRoot = join(runsRoot, runId);
      if (allowMissing) {
        // Retry destruction only after the complete remaining layout passed the
        // canary checks above. Missing expected artifacts are already destroyed.
        rmSync(runRoot, { recursive: true, force: true });
      } else {
        const store = openSecretStore({ operatorRoot: runRoot, workerRoots: [config.workspaceRoot] });
        store.destroy();
        rmSync(join(runRoot, 'capability.json'), { force: true });
        rmdirSync(runRoot);
      }
    }
    if (pathEntryExists(runsRoot)) rmdirSync(runsRoot);
  }
  const locksRoot = join(config.runCustodyRoot, 'locks');
  if (pathEntryExists(locksRoot)) rmdirSync(locksRoot);
  if (pathEntryExists(config.runCustodyRoot)) rmdirSync(config.runCustodyRoot);
}

export type BlackboxOperatorCleanupStep = 'delivery' | 'template-custody' | 'run-custody' | 'config';

async function cleanupCommand(
  globalDir: string,
  beforeStep: (step: BlackboxOperatorCleanupStep) => void = () => {},
): Promise<string> {
  const config = readBlackboxOperatorConfig(globalDir);
  const reason = 'local operator cleanup: revoke all outstanding delivery copies';
  return withBlackboxRunCleanupExclusion(config.registryPath, reason, (retry) => {
    // The durable marker now excludes every new claim. Recheck all preconditions
    // while holding that exclusion; unexpected entries remain fatal on retry.
    assertRegistryQuiescent(config);
    assertCleanupCustodyLayout(config, retry);
    const store = policyStoreFor(config);
    const spec = store.killSwitchForCleanup(reason);
    const deliveryPath = pathsFor(globalDir).deliveryPath;
    beforeStep('delivery');
    if (pathEntryExists(deliveryPath)) rmSync(deliveryPath, { force: true });
    beforeStep('template-custody');
    if (pathEntryExists(config.templateCustodyRoot)) {
      if (retry) {
        for (const name of ['durable', 'runs']) {
          rmSync(join(config.templateCustodyRoot, name), { recursive: true, force: true });
        }
        for (const name of ['custody.json', 'policy-revoked.json']) {
          rmSync(join(config.templateCustodyRoot, name), { force: true });
        }
      } else {
        const templates = openTemplateCustody(config);
        templates.destroy();
      }
      rmdirSync(config.templateCustodyRoot);
    }
    beforeStep('run-custody');
    destroyRunCustodyRoot(config, retry);
    if (pathEntryExists(deliveryPath) || pathEntryExists(config.templateCustodyRoot) || pathEntryExists(config.runCustodyRoot)) {
      throw new Error('cleanup could not verify complete credential custody destruction');
    }
    beforeStep('config');
    writeBlackboxOperatorConfig(globalDir, { ...config, credentialTemplates: [] });
    return `Revoked ${spec.engagementId} at generation ${spec.policyGeneration}; credential custody destroyed; signed audit artifacts retained at ${config.operatorRoot}.\n`;
  }, () => {
    // Preserve the established non-revoking canary/layout refusal on a first
    // attempt. Retries instead validate the complete remaining partial layout.
    assertRegistryQuiescent(config);
    assertCleanupCustodyLayout(config);
  });
}

export interface OperatorCliIO {
  globalDir: string;
  argv: readonly string[];
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Synchronous fault-injection/sequencing seam around real cleanup steps. */
  beforeCleanupStep?: (step: BlackboxOperatorCleanupStep) => void;
  /** Pause an administrative writer after input read and before admin exclusion. */
  beforeAdministrativeWrite?: (command: 'issue' | 'credentials') => void;
}

/** Direct local administrative entry. Importing this module has no command or filesystem side effects. */
export async function runBlackboxOperatorCli(io: OperatorCliIO): Promise<number> {
  const write = io.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const [command, ...args] = io.argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    write(HELP + '\n');
    return command ? 0 : 1;
  }
  try {
    let output: string;
    switch (command) {
      case 'init': output = await initCommand(io.globalDir, args); break;
      case 'credentials': output = await credentialsCommand(io.globalDir, () => io.beforeAdministrativeWrite?.('credentials')); break;
      case 'issue': output = await issueCommand(io.globalDir, args, () => io.beforeAdministrativeWrite?.('issue')); break;
      case 'run': output = await runCommand(io.globalDir); break;
      case 'cleanup': output = await cleanupCommand(io.globalDir, io.beforeCleanupStep); break;
      default: throw new Error(`unknown blackbox operator command: ${command}`);
    }
    write(output);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown operator failure';
    writeErr(`blackbox operator command failed: ${message}\n`);
    return 1;
  }
}

export interface DirectOperatorHost {
  options: OperatorRuntime['options'];
  delivery: OperatorCapabilityDelivery;
  close: () => Promise<void>;
}

/**
 * Trusted-global direct-startup composition. Any absence, malformation, unsafe root, or
 * unrestricted general-tool posture disables only hardened dispatch; legacy startup is unchanged.
 */
export function loadDirectOperatorHost(input: {
  globalDir: string;
  cwd: string;
  argv: readonly string[];
}): DirectOperatorHost | undefined {
  try {
    const fullAutonomy = input.argv.some((arg, index) =>
      arg.toLowerCase() === '--autonomy=full' ||
      (arg === '--autonomy' && input.argv[index + 1]?.toLowerCase() === 'full'));
    if (fullAutonomy) return undefined;
    const config = readBlackboxOperatorConfig(input.globalDir);
    if (resolve(input.cwd) !== config.workspaceRoot) return undefined;
    const sensitiveRoots = [input.globalDir, ...configRootEntries(config)
      .filter(([name]) => name !== 'workspaceRoot')
      .map(([, path]) => path)].map((path) => resolve(path));
    if (sensitiveRoots.some((root) => pathContains(root, config.workspaceRoot) || pathContains(config.workspaceRoot, root))) {
      return undefined;
    }
    const cfg = trustedGlobalConfig(input.globalDir);
    const yolo = input.argv.some((arg) => ['--yolo', '--nuke', '--dangerously-skip-permissions'].includes(arg));
    if (yolo || input.argv.includes('--no-sandbox') || input.argv.includes('--workspace') || input.argv.includes('--add-dir') ||
        resolveUnrestricted({
          yolo,
          autonomy: cfg.autonomy,
          guardrailsForced: process.env.SHADOW_GUARDRAILS === 'on',
        })) return undefined;
    const runtime = makeOperatorRuntime(config, cfg.priceTable);
    return {
      options: runtime.options,
      delivery: new OperatorCapabilityDelivery(input.globalDir),
      close: runtime.close,
    };
  } catch {
    return undefined;
  }
}


import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ModelProfileResolver, ResolvedModelProfile } from '../../agent/modelProfiles.js';
import type { ModelPrice } from '../../agent/budget.js';
import type { Provider } from '../../provider/provider.js';
import type { ToolContext, ToolResult } from '../../tools/types.js';
import type {
  BlackboxHostFactory,
  BlackboxHostFactoryContext,
  BlackboxHostHandle,
  BlackboxHostInput,
} from '../../web/blackboxHost.js';
import {
  canonicalJson,
  runCapabilitySchema,
  sha256,
  type EngagementSpec,
  type RunCapability,
} from './contract.js';
import {
  makeBlackboxHostHandler,
  type BlackboxHostFactoryDeps,
  type BlackboxProvisionRunInput,
} from './hostFactory.js';
import {
  BlackboxProductionProvisioner,
  makeBlackboxPriceTableAccounting,
  type BlackboxProductionProvisioningOptions,
} from './provisioning.js';
import type { BlackboxPolicyStore } from './policyStore.js';
import { ProductionTrustComposition } from './productionTrust.js';
import type { BlackboxProviderAccounting } from './runtime.js';
import type { BlackboxRole } from './roles.js';

const ROLES = ['thinker', 'worker', 'verifier'] as const satisfies readonly BlackboxRole[];
const CAPABILITY_STORE_VERSION = 1;
const CAPABILITY_STORE_APPLICATION_ID = 0x42424843; // BB HC: host composition
const PUBLIC_CODES = new Set([
  'blackbox_unavailable',
  'capability_denied',
  'comparator_denied',
  'binding_denied',
  'blackbox_cancelled',
]);

/** A stable, fixed-public-message failure at the Web/ACP composition boundary. */
export class BlackboxHostCompositionError extends Error {
  constructor(readonly code: 'blackbox_unavailable' | 'capability_denied' | 'comparator_denied' | 'binding_denied' | 'blackbox_cancelled', message: string) {
    super(message);
    this.name = 'BlackboxHostCompositionError';
  }
}

function fail(code: BlackboxHostCompositionError['code'], message: string): never {
  throw new BlackboxHostCompositionError(code, message);
}

export function blackboxHostCompositionErrorCode(error: unknown): BlackboxHostCompositionError['code'] | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && PUBLIC_CODES.has(code)
    ? code as BlackboxHostCompositionError['code']
    : undefined;
}

/**
 * Explicit operator authority for Web/ACP. Construct this at the operator composition root and
 * pass the resulting factory to startWebServer/runAcp. No project config, effective session
 * model, model JSON, endpoint, price, or credential field is consulted here.
 *
 * `profiles` must already be restricted to trusted-global/operator presets. The terminal's
 * ModelProfileResolver pattern is suitable: cfg.models = cfg.trustedGlobalModelPresets ?? [].
 * The resolver remains operator-owned; closing one Web/ACP session never closes it.
 */
export interface BlackboxHostCompositionOptions {
  readonly policyStore: BlackboxPolicyStore;
  /** Exact operator-provisioned anchor, source-key, and durable tip composition. */
  readonly productionTrust: ProductionTrustComposition;
  readonly engagementId: string;
  /** Exact host-selected comparator matrix; no model selection or silent subsetting. */
  readonly comparatorIds: readonly string[];
  /** Exactly thinker/worker/verifier, each an exact enabled trusted profile label. */
  readonly roleProfiles: Readonly<Record<BlackboxRole, string>>;
  readonly profiles: Pick<ModelProfileResolver, 'list' | 'resolve'>;
  /** Exactly one operator-owned accounting authority may be supplied. */
  readonly accounting?: BlackboxProviderAccounting;
  readonly priceTable?: Readonly<Record<string, ModelPrice>>;
  readonly provisionCredentials: BlackboxProductionProvisioningOptions['provisionCredentials'];
  readonly operatorImpactAttestation?: BlackboxProductionProvisioningOptions['operatorImpactAttestation'];
  readonly registryPath?: string;
  readonly resourceDirectory?: string;
  /** Durable session/origin/tool-call -> exact signed capability mapping. */
  readonly capabilityRegistryPath?: string;
  readonly fetch?: BlackboxProductionProvisioningOptions['fetch'];
  readonly providerWireBytes?: BlackboxHostFactoryDeps['providerWireBytes'];
  readonly capabilityTtlMs?: number;
  readonly now?: () => number;
}

interface ValidatedOptions {
  readonly options: BlackboxHostCompositionOptions;
  readonly policyStore: BlackboxPolicyStore;
  readonly productionTrust: ProductionTrustComposition;
  readonly roleProfiles: Readonly<Record<BlackboxRole, string>>;
  readonly comparatorIds: readonly string[];
  readonly accounting: BlackboxProviderAccounting;
  readonly providerWireBytes: BlackboxHostFactoryDeps['providerWireBytes'];
  readonly capabilityRegistryPath: string;
}

function exactRoleProfiles(value: unknown): Readonly<Record<BlackboxRole, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('blackbox_unavailable', 'exact blackbox role profiles are required');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (canonicalJson(keys) !== canonicalJson([...ROLES].sort()) || ROLES.some((role) =>
    typeof record[role] !== 'string' || !(record[role] as string).trim())) {
    fail('blackbox_unavailable', 'blackbox roles must be exactly thinker, worker, and verifier');
  }
  return Object.freeze(Object.fromEntries(ROLES.map((role) => [role, record[role] as string]))) as Readonly<Record<BlackboxRole, string>>;
}

function validateOptions(options: BlackboxHostCompositionOptions): ValidatedOptions {
  if (!options || !options.policyStore || typeof options.policyStore.authorize !== 'function' ||
      typeof options.policyStore.issueCapability !== 'function' ||
      typeof options.policyStore.current !== 'function' ||
      typeof options.policyStore.operatorRoot !== 'string' || !options.policyStore.operatorRoot ||
      !(options.productionTrust instanceof ProductionTrustComposition) ||
      typeof options.engagementId !== 'string' || !options.engagementId.trim() ||
      !options.profiles || typeof options.profiles.list !== 'function' || typeof options.profiles.resolve !== 'function' ||
      typeof options.provisionCredentials !== 'function' ||
      !Array.isArray(options.comparatorIds) || options.comparatorIds.length > 100 ||
      options.comparatorIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 200) ||
      new Set(options.comparatorIds).size !== options.comparatorIds.length ||
      (options.accounting === undefined) === (options.priceTable === undefined) ||
      (options.accounting !== undefined && (typeof options.accounting.estimate !== 'function' || typeof options.accounting.actual !== 'function')) ||
      (options.capabilityTtlMs !== undefined && (!Number.isSafeInteger(options.capabilityTtlMs) || options.capabilityTtlMs <= 0)) ||
      [options.registryPath, options.resourceDirectory, options.capabilityRegistryPath].some((path) => path !== undefined && (!isAbsolute(path) || !path))) {
    fail('blackbox_unavailable', 'incomplete or ambiguous operator blackbox host composition');
  }
  const roleProfiles = exactRoleProfiles(options.roleProfiles);
  const comparatorIds = Object.freeze([...options.comparatorIds]);
  const accounting = options.accounting ?? makeBlackboxPriceTableAccounting(options.priceTable!);
  const capabilityRegistryPath = options.capabilityRegistryPath ?? resolve(
    options.policyStore.operatorRoot,
    '.shadow',
    'blackbox',
    'host-invocations.sqlite',
  );
  const validated = Object.freeze({
    options,
    policyStore: options.policyStore,
    productionTrust: options.productionTrust,
    roleProfiles,
    comparatorIds,
    accounting,
    providerWireBytes: options.providerWireBytes,
    capabilityRegistryPath,
  });
  assertTrustBinding(validated);
  return validated;
}

function assertTrustBinding(validated: ValidatedOptions): void {
  try {
    if (resolve(validated.policyStore.operatorRoot) !== resolve(validated.productionTrust.identity.operatorRoot)) {
      throw new Error('policy store operator root differs from production trust');
    }
    validated.productionTrust.assertPolicyStore(validated.policyStore);
    validated.productionTrust.assertDurablyCurrent();
  } catch {
    fail('blackbox_unavailable', 'policy store is not bound to the required durable production trust');
  }
}

function assertCurrentPolicy(validated: ValidatedOptions): EngagementSpec {
  assertTrustBinding(validated);
  let spec: EngagementSpec;
  try {
    spec = validated.policyStore.current();
  } catch {
    fail('blackbox_unavailable', 'authenticated blackbox policy is unavailable');
  }
  if (spec.engagementId !== validated.options.engagementId) {
    fail('capability_denied', 'operator engagement policy does not match');
  }
  if (resolve(spec.operatorRoot) !== resolve(validated.productionTrust.identity.operatorRoot) ||
      resolve(spec.operatorRoot) !== resolve(validated.policyStore.operatorRoot)) {
    fail('blackbox_unavailable', 'authenticated policy operator root does not match production trust');
  }
  for (const role of ROLES) {
    const reference = validated.roleProfiles[role];
    if (!spec.providerProfiles.includes(reference)) {
      fail('blackbox_unavailable', `exact ${role} profile is outside the authenticated provider pool`);
    }
    const matches = validated.options.profiles.list().filter((profile) => profile.profile === reference);
    if (matches.length !== 1) {
      fail('blackbox_unavailable', `exact ${role} trusted profile is not uniquely enabled`);
    }
  }
  if ((validated.comparatorIds.length === 0 && spec.comparators.length !== 0) ||
      (validated.comparatorIds.length !== 0 && validated.comparatorIds.some((id) =>
        !spec.comparators.some((comparator) => comparator.id === id)))) {
    fail('comparator_denied', 'exact operator comparator matrix is outside authenticated policy');
  }
  const keyDirectory = resolve(spec.operatorRoot, '.shadow', 'blackbox', 'keys');
  for (const name of ['evidence-signing-private.json', 'evidence-signing-public.json', 'claim-signing-private.json', 'claim-signing-public.json']) {
    if (!existsSync(join(keyDirectory, name))) fail('blackbox_unavailable', 'signed evidence/claim custody is incomplete');
  }
  return spec;
}

function lstatOrNull(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertRealDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('blackbox capability ancestor must be a real directory');
}

function assertDirectoryChain(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  assertRealDirectory(root);
  let current = root;
  for (const segment of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, segment);
    assertRealDirectory(current);
  }
}

function prepareDirectory(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  assertRealDirectory(root);
  let current = root;
  for (const segment of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (!lstatOrNull(current)) mkdirSync(current, { mode: 0o700 });
    assertRealDirectory(current);
  }
  chmodSync(absolute, 0o700);
  assertDirectoryChain(absolute);
}

function assertRegularFile(path: string): void {
  const stat = lstatOrNull(path);
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('blackbox capability database must be a regular file');
}

function secureDatabaseFiles(path: string): void {
  prepareDirectory(dirname(path));
  assertRegularFile(path);
  if (!lstatOrNull(path)) {
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const candidate = path + suffix;
    assertRegularFile(candidate);
    if (existsSync(candidate)) chmodSync(candidate, 0o600);
  }
  assertDirectoryChain(dirname(path));
}

interface CapabilityInvocation {
  readonly context: BlackboxHostFactoryContext;
  readonly toolCallId: string;
  readonly task: string;
  readonly comparatorIds: readonly string[];
  readonly now: number;
  readonly rootRemainingMs: number;
}

/** Durable idempotency identity. A changed request never receives a fresh spending identity. */
class CapabilityInvocationStore {
  constructor(private readonly path: string) {}

  resolve(validated: ValidatedOptions, invocation: CapabilityInvocation): RunCapability {
    const { context, toolCallId, task, comparatorIds, now } = invocation;
    if (!toolCallId || toolCallId.length > 512 || !context.sessionId || context.sessionId.length > 512) {
      fail('binding_denied', 'production requires stable host session and tool-call identities');
    }
    const spec = assertCurrentPolicy(validated);
    const requestHash = sha256(canonicalJson({
      domain: 'shadow.blackbox.web-acp-invocation.v1',
      origin: context.origin,
      sessionId: context.sessionId,
      toolCallId,
      workspaceRoot: resolve(context.workspaceRoot),
      additionalRoots: context.additionalRoots.map((root) => resolve(root)),
      engagementId: spec.engagementId,
      policyGeneration: spec.policyGeneration,
      policyDigest: spec.policyDigest,
      roleProfiles: validated.roleProfiles,
      task,
      comparatorIds,
    }));
    secureDatabaseFiles(this.path);
    const db = new DatabaseSync(this.path);
    let capability: RunCapability | undefined;
    try {
      db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;');
      db.exec('BEGIN IMMEDIATE');
      try {
        const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
        const applicationId = (db.prepare('PRAGMA application_id').get() as { application_id: number }).application_id;
        if (version === 0) {
          const objects = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
          if (applicationId !== 0 || objects.length !== 0) throw new Error('unrecognized capability registry');
          db.exec(`CREATE TABLE invocations (
            origin TEXT NOT NULL,
            session_id TEXT NOT NULL,
            tool_call_id TEXT NOT NULL,
            request_hash TEXT NOT NULL,
            capability_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(origin, session_id, tool_call_id)
          );
          PRAGMA application_id=${CAPABILITY_STORE_APPLICATION_ID};
          PRAGMA user_version=${CAPABILITY_STORE_VERSION};`);
        } else if (version !== CAPABILITY_STORE_VERSION || applicationId !== CAPABILITY_STORE_APPLICATION_ID) {
          throw new Error('unsupported capability registry identity');
        }
        const row = db.prepare('SELECT request_hash, capability_json FROM invocations WHERE origin=? AND session_id=? AND tool_call_id=?').get(
          context.origin, context.sessionId, toolCallId,
        ) as { request_hash: string; capability_json: string } | undefined;
        if (row) {
          if (row.request_hash !== requestHash) fail('binding_denied', 'tool-call request conflicts with its durable capability');
          const parsed = runCapabilitySchema.parse(JSON.parse(row.capability_json));
          if (canonicalJson(parsed) !== row.capability_json) throw new Error('noncanonical stored capability');
          capability = parsed;
        } else {
          const remainingWallMs = Math.floor((validated.policyStore.current().maxWallClockSec) * 1000);
          const configuredTtl = validated.options.capabilityTtlMs ?? remainingWallMs;
          const ttlMs = Math.min(configuredTtl, remainingWallMs, invocation.rootRemainingMs);
          if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) fail('capability_denied', 'no positive run wall-clock authority remains');
          capability = validated.policyStore.issueCapability({
            engagementId: spec.engagementId,
            maxDepth: 0,
            ttlMs,
            now,
          });
          const encoded = canonicalJson(capability);
          db.prepare('INSERT INTO invocations(origin,session_id,tool_call_id,request_hash,capability_json,created_at) VALUES (?,?,?,?,?,?)').run(
            context.origin, context.sessionId, toolCallId, requestHash, encoded, now,
          );
        }
        db.exec('COMMIT');
      } catch (error) {
        try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
        throw error;
      }
    } finally {
      try { db.close(); } catch { /* preserve the original failure */ }
    }
    if (!capability) fail('blackbox_unavailable', 'capability invocation did not resolve');
    try {
      const authorized = validated.policyStore.authorizeSnapshot(capability, now);
      if (canonicalJson(authorized) !== canonicalJson(spec)) fail('capability_denied', 'policy changed during capability resolution');
    } catch (error) {
      if (error instanceof BlackboxHostCompositionError) throw error;
      fail('capability_denied', 'stored capability is not currently authorized');
    }
    secureDatabaseFiles(this.path);
    return capability;
  }
}

function sameRoots(context: BlackboxHostFactoryContext, ctx: ToolContext): boolean {
  if (resolve(ctx.workspaceRoot) !== resolve(context.workspaceRoot)) return false;
  const expected = context.additionalRoots.map((root) => resolve(root));
  const actual = (ctx.additionalRoots ?? []).map((root) => resolve(root));
  return canonicalJson(actual) === canonicalJson(expected);
}

function assertContext(context: BlackboxHostFactoryContext, ctx: ToolContext): void {
  if (!sameRoots(context, ctx)) fail('binding_denied', 'turn jail differs from the session-bound hardened host jail');
  if (!ctx.rootBudget) fail('blackbox_unavailable', 'production requires the real turn rootBudget');
  if (ctx.signal.aborted) fail('blackbox_cancelled', 'the hardened turn was cancelled');
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('blackbox operation aborted');
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function combinedSignal(signals: readonly (AbortSignal | undefined)[], deadline: AbortSignal): AbortSignal {
  return AbortSignal.any([...signals.filter((signal): signal is AbortSignal => signal !== undefined), deadline]);
}

function guardProfile(profile: ResolvedModelProfile, assertDispatch: () => void, deadline: AbortSignal): ResolvedModelProfile {
  const client = profile.client;
  const guarded = new Proxy(client, {
    get(target, property) {
      if (property === 'send') {
        return async function* (request: Parameters<Provider['send']>[0]) {
          assertDispatch();
          const signal = combinedSignal([request.signal], deadline);
          const stream = target.send({ ...request, signal })[Symbol.asyncIterator]();
          let completed = false;
          try {
            while (true) {
              const next = await raceWithAbort(stream.next(), signal);
              if (next.done) { completed = true; break; }
              assertDispatch();
              yield next.value;
            }
          } finally {
            if (!completed) void stream.return?.().catch(() => {});
          }
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  });
  return { ...profile, client: guarded };
}

/** Build the reusable explicit operator factory consumed by WebServerOptions/AcpHostOptions. */
export function makeBlackboxProductionHostFactory(options: BlackboxHostCompositionOptions): BlackboxHostFactory {
  // Validate eagerly enough to refuse ambiguous operator wiring, while invocation/readiness still
  // revalidates live policy, profiles, custody, and dependencies. No legacy fallback exists.
  const validated = validateOptions(options);
  const store = new CapabilityInvocationStore(validated.capabilityRegistryPath);
  return async (context: BlackboxHostFactoryContext): Promise<BlackboxHostHandle> => {
    if ((context.origin !== 'web' && context.origin !== 'acp') || !context.sessionId ||
        !isAbsolute(context.workspaceRoot) || context.additionalRoots.some((root) => !isAbsolute(root))) {
      fail('binding_denied', 'invalid Web/ACP hardened host session binding');
    }
    if (resolve(context.workspaceRoot) !== resolve(validated.productionTrust.identity.workspaceRoot)) {
      fail('binding_denied', 'host workspace root does not match production trust');
    }
    const pinnedContext: BlackboxHostFactoryContext = Object.freeze({
      ...context,
      workspaceRoot: resolve(context.workspaceRoot),
      additionalRoots: Object.freeze(context.additionalRoots.map((root) => resolve(root))),
    });
    let closing = false;
    const assertReady = (): void => {
      if (closing) fail('blackbox_unavailable', 'hardened host is closing');
      assertCurrentPolicy(validated);
    };
    assertReady();
    return {
      assertReady,
      close: () => { closing = true; },
      handler: async (input: BlackboxHostInput, ctx: ToolContext): Promise<ToolResult> => {
        assertReady();
        assertContext(pinnedContext, ctx);
        const now = validated.options.now?.() ?? Date.now();
        const rootBudget = ctx.rootBudget!;
        const remaining = rootBudget.inheritableCeilings(now).maxWallClockSec;
        const capability = store.resolve(validated, {
          context: pinnedContext,
          toolCallId: ctx.toolCallId ?? '',
          task: input.task,
          comparatorIds: validated.comparatorIds,
          now,
          rootRemainingMs: remaining === undefined ? Number.MAX_SAFE_INTEGER : Math.floor(remaining * 1000),
        });
        const deadlineController = new AbortController();
        const abortFromTurn = (): void => deadlineController.abort(new BlackboxHostCompositionError('blackbox_cancelled', 'hardened turn cancelled'));
        if (ctx.signal.aborted) abortFromTurn();
        else ctx.signal.addEventListener('abort', abortFromTurn, { once: true });
        const deadlineMs = Math.max(0, Math.min(
          capability.expiresAt - now,
          remaining === undefined ? Number.MAX_SAFE_INTEGER : Math.floor(remaining * 1000),
        ));
        const deadlineTimer = setTimeout(() => deadlineController.abort(
          new BlackboxHostCompositionError('capability_denied', 'root or capability wall-clock deadline expired'),
        ), deadlineMs);
        deadlineTimer.unref?.();
        const assertDispatch = (): void => {
          if (closing) fail('blackbox_unavailable', 'hardened host closed before dispatch');
          if (ctx.signal.aborted) fail('blackbox_cancelled', 'hardened turn cancelled before dispatch');
          if (deadlineController.signal.aborted) throw abortError(deadlineController.signal);
          const current = validated.options.now?.() ?? Date.now();
          if (rootBudget.checkSpending(current)) fail('capability_denied', 'the real turn root budget is exhausted');
          try { validated.policyStore.authorizeSnapshot(capability, current); } catch {
            fail('capability_denied', 'capability is no longer authorized at dispatch');
          }
        };
        const resolveProfile = async (reference: string, _role: BlackboxRole): Promise<ResolvedModelProfile> => {
          assertDispatch();
          const profile = await validated.options.profiles.resolve(reference, { signal: deadlineController.signal });
          assertDispatch();
          if (profile.profile !== reference) fail('binding_denied', 'trusted profile resolver returned a different identity');
          return guardProfile(profile, assertDispatch, deadlineController.signal);
        };
        const provisioner = new BlackboxProductionProvisioner({
          policyStore: validated.policyStore,
          productionTrust: validated.productionTrust,
          roleProfiles: validated.roleProfiles,
          resolveProfile,
          accounting: validated.accounting,
          ...(validated.providerWireBytes ? { providerWireBytes: validated.providerWireBytes } : {}),
          provisionCredentials: async (provisionInput, registerCleanup) => {
            assertDispatch();
            let credentials: Awaited<ReturnType<BlackboxProductionProvisioningOptions['provisionCredentials']>> | undefined;
            try {
              credentials = await validated.options.provisionCredentials(provisionInput, registerCleanup);
              assertDispatch();
              return credentials;
            } catch (error) {
              if (credentials?.close) await credentials.close();
              throw error;
            }
          },
          ...(validated.options.operatorImpactAttestation ? { operatorImpactAttestation: validated.options.operatorImpactAttestation } : {}),
          ...(validated.options.registryPath ? { registryPath: validated.options.registryPath } : {}),
          ...(validated.options.resourceDirectory ? { resourceDirectory: validated.options.resourceDirectory } : {}),
          ...(validated.options.fetch ? { fetch: async (url, init, signal, transportTelemetry) => {
            assertDispatch();
            const combined = combinedSignal([signal, ctx.signal], deadlineController.signal);
            return raceWithAbort(Promise.resolve(validated.options.fetch!(url, init, combined, transportTelemetry)), combined);
          } } : {}),
          workspaceRoot: pinnedContext.workspaceRoot,
          ...(validated.options.now ? { now: validated.options.now } : {}),
        });
        const deps: BlackboxHostFactoryDeps = {
          policyStore: validated.policyStore,
          roleProfiles: validated.roleProfiles,
          resolveProfile,
          data: provisioner.data,
          accounting: validated.accounting,
          requireRunPathTemplates: true,
          ...(validated.options.operatorImpactAttestation ? { operatorImpactAttestation: validated.options.operatorImpactAttestation } : {}),
          ...(validated.providerWireBytes ? { providerWireBytes: validated.providerWireBytes } : {}),
          ...(validated.options.now ? { now: validated.options.now } : {}),
          provisionRun: (provisionInput) => provisioner.provisionRun(provisionInput),
          provisionRunOutcome: (provisionInput: BlackboxProvisionRunInput) =>
            provisioner.provisionRunOutcome(provisionInput),
        };
        const production = makeBlackboxHostHandler(deps);
        try {
          const result = await production({
            version: 'blackbox-v1',
            capability,
            task: input.task,
            comparatorIds: [...validated.comparatorIds],
          }, ctx);
          if (ctx.signal.aborted && !result.ok && result.error?.code === 'blackbox_failed') {
            return {
              ...result,
              error: { code: 'blackbox_cancelled', message: 'blackbox-v1 was cancelled.', recoverable: false },
            };
          }
          return result;
        } finally {
          clearTimeout(deadlineTimer);
          ctx.signal.removeEventListener('abort', abortFromTurn);
        }
      },
    };
  };
}

/** Concise alias for operator composition roots. */
export const makeBlackboxHostComposition = makeBlackboxProductionHostFactory;

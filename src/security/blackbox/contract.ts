import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
export type { SecretBinding } from './secretStore.js';

/**
 * blackbox-v1 public data contracts. These schemas describe data, not authority.
 * Host-issued capabilities and operator-owned policy are resolved by runtime.ts;
 * accepting one of these objects from a model never proves approval.
 */
export const BLACKBOX_VERSION = 'blackbox-v1' as const;
export const LEGACY_VERSION = 'legacy-v1' as const;

export const httpMethodSchema = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
export const roleSchema = z.enum(['thinker', 'worker', 'verifier']);
export const executionStatusSchema = z.enum(['running', 'completed', 'partial', 'failed', 'cancelled', 'denied']);
export const verificationStatusSchema = z.enum([
  'not_requested', 'claim_recorded', 'observation_reproduced', 'security_impact_verified',
  'refuted', 'inconclusive', 'denied', 'stale',
]);
export const receiptKindSchema = z.enum(['observation', 'denial', 'negative_control']);
export const claimKindSchema = z.enum(['finding_claim', 'verifier_opinion']);

export const targetRuleSchema = z.object({
  origin: z.string().url().max(2048),
  pathPrefix: z.string().max(2048).default('/'),
}).strict();

export const requestTemplateSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  method: httpMethodSchema,
  url: z.string().url().max(4096),
  headers: z.record(z.string().max(128), z.string().max(8192)).default({}),
  body: z.string().max(131072).optional(),
  replayable: z.boolean().default(true),
}).strict();

export const comparatorSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  description: z.string().min(1).max(2000),
  baselineTemplateId: z.string().min(1),
  testTemplateId: z.string().min(1),
  baselineIdentityHandle: z.string().min(1),
  testIdentityHandle: z.string().min(1),
  expect: z.enum(['status_differential', 'status_equal', 'body_differential', 'body_equal']),
  expectedBaselineStatus: z.number().int().min(100).max(599).optional(),
  expectedTestStatus: z.number().int().min(100).max(599).optional(),
  impact: z.enum(['observation_only', 'authorization_bypass', 'authentication_bypass', 'csrf', 'other']).default('observation_only'),
}).strict();

export const engagementSpecSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  engagementId: z.string().regex(/^engagement_[a-zA-Z0-9_-]{1,120}$/),
  operatorRoot: z.string().min(1).max(4096),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targets: z.array(targetRuleSchema).min(1).max(100),
  excludedTargets: z.array(targetRuleSchema).max(100).default([]),
  allowedMethods: z.array(httpMethodSchema).min(1).max(7),
  followRedirects: z.boolean().default(false),
  allowStateChangingRedirects: z.boolean().default(false),
  allowRequestOverrides: z.boolean().default(false),
  maxRedirects: z.number().int().min(0).max(10).default(0),
  maxRequests: z.number().int().min(1).max(100000),
  maxBytes: z.number().int().min(1).max(1024 * 1024 * 1024),
  maxRounds: z.number().int().min(1).max(4).default(1),
  maxDepth: z.number().int().min(0).max(8).default(0),
  maxWallClockSec: z.number().int().min(5).max(86400),
  maxTokens: z.number().int().min(1).max(10_000_000),
  maxCostUSD: z.number().positive().max(10000).optional(),
  providerProfiles: z.array(z.string().min(1)).min(1).max(8),
  identities: z.array(z.object({
    handle: z.string().regex(/^identity_[a-zA-Z0-9_-]{1,100}$/),
    label: z.string().min(1).max(200),
    origins: z.array(z.string().url()).min(1).max(100),
    requestTemplateIds: z.array(z.string()).max(1000),
  })).min(1).max(20),
  requestTemplates: z.array(requestTemplateSchema).min(1).max(1000),
  // An engagement may be observation-only; verification is then not_requested
  // rather than forcing a meaningless comparator into the operator policy.
  comparators: z.array(comparatorSchema).max(1000).default([]),
  trustedEvidenceHeadPath: z.string().min(1).max(4096),
  /** Optional only for legacy exact-path fixtures; production provisioning requires it. */
  trustedClaimHeadPath: z.string().min(1).max(4096).optional(),
}).strict();
export type EngagementSpec = z.infer<typeof engagementSpecSchema>;

/**
 * Resolve an operator-authenticated trusted-head path for one run. Exact paths
 * remain valid for existing single-run embedders. New production provisioning
 * passes requireTemplate=true for BOTH heads, preventing genesis-head reuse.
 */
export function resolveBlackboxRunPath(template: string, runId: string, requireTemplate = false): string {
  if (!/^run_[a-f0-9]{32}$/.test(runId) || !isAbsolute(template)) {
    throw new Error('blackbox trusted-head template and runId are invalid');
  }
  const templated = template.includes('{runId}');
  if (requireTemplate && !templated) throw new Error('blackbox production trusted-head paths require {runId}');
  const resolved = resolve(templated ? template.split('{runId}').join(runId) : template);
  if (!isAbsolute(resolved) || resolved.includes('{runId}')) throw new Error('blackbox trusted-head path did not resolve safely');
  return resolved;
}

export function resolveBlackboxEvidenceHeadPath(
  spec: Pick<EngagementSpec, 'trustedEvidenceHeadPath'>,
  runId: string,
  requireTemplate = false,
): string {
  return resolveBlackboxRunPath(spec.trustedEvidenceHeadPath, runId, requireTemplate);
}

export function resolveBlackboxClaimHeadPath(
  spec: Pick<EngagementSpec, 'trustedClaimHeadPath'>,
  runId: string,
  requireTemplate = false,
): string | undefined {
  if (spec.trustedClaimHeadPath === undefined) {
    if (requireTemplate) throw new Error('blackbox production requires an authenticated trustedClaimHeadPath template');
    return undefined;
  }
  return resolveBlackboxRunPath(spec.trustedClaimHeadPath, runId, requireTemplate);
}

/** Host-issued bearer capability. The model cannot mint or extend this object. */
export const runCapabilitySchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  engagementId: z.string().min(1),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  maxDepth: z.number().int().min(0).max(8),
  publicKeyId: z.string().min(1).max(200),
  signature: z.string().regex(/^[a-f0-9]+$/),
}).strict();
export type RunCapability = z.infer<typeof runCapabilitySchema>;

export const blackboxHttpInputSchema = z.object({
  capability: runCapabilitySchema,
  role: roleSchema,
  identityHandle: z.string().min(1).max(200),
  templateId: z.string().min(1).max(80),
  url: z.string().url().max(4096).optional(),
  method: httpMethodSchema.optional(),
  headers: z.record(z.string().max(128), z.string().max(8192)).optional(),
  body: z.string().max(131072).optional(),
  followRedirects: z.boolean().optional(),
}).strict();
export type BlackboxHttpInput = z.infer<typeof blackboxHttpInputSchema>;

export const evidenceReferenceSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * Canonical model/host claim input. Finding and claim IDs are minted by the
 * signed host store; raw receipt IDs and model-selected finding IDs are not
 * accepted. Verifier opinions name an existing worker parentClaimId.
 */
export const claimInputSchema = z.object({
  capability: runCapabilitySchema,
  role: roleSchema,
  kind: claimKindSchema,
  title: z.string().min(1).max(500),
  description: z.string().max(16000),
  evidenceRefs: z.array(evidenceReferenceSchema).min(1).max(100),
  parentClaimId: z.string().regex(/^claim_[a-f0-9]{32}$/).optional(),
}).strict();
export type ClaimInput = z.infer<typeof claimInputSchema>;
/** @deprecated Exact-path fixture adapter fields; never accepted by claimInputSchema. */
export interface LegacyClaimAdapterFields {
  findingId: string;
  receiptIds: string[];
}
/**
 * Adapter input admits deprecated raw-ID fields only so the production boundary
 * can reject them explicitly. ClaimInput remains the canonical model contract;
 * making the legacy fields required here would incorrectly narrow valid runtime
 * branches to `never` and force every caller to supply both representations.
 */
export type BlackboxClaimAdapterInput = ClaimInput & Partial<LegacyClaimAdapterFields>;

export const stageEnvelopeSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  role: roleSchema,
  sequence: z.number().int().nonnegative(),
  payload: z.record(z.unknown()),
}).strict();
export type StageEnvelope = z.infer<typeof stageEnvelopeSchema>;

export const thinkerPayloadSchema = z.object({
  task: z.string().min(1).max(16000),
  providerProfile: z.string().min(1).max(200).optional(),
  rationale: z.string().max(4000).optional(),
}).strict();
export const workerPayloadSchema = z.object({
  summary: z.string().min(1).max(16000),
  claimIds: z.array(z.string().regex(/^claim_[a-f0-9]{32}$/)).max(100).default([]),
  openQuestions: z.array(z.string().max(2000)).max(20).default([]),
}).strict();
export const verifierPayloadSchema = z.object({
  recommendation: z.enum(['retest', 'refute', 'inconclusive']),
  /** Production names the host-minted worker parent, never a finding ID. */
  parentClaimId: z.string().regex(/^claim_[a-f0-9]{32}$/).optional(),
  /** Legacy exact-path fixtures only; production runtime rejects this field. */
  findingId: z.string().regex(/^finding_[a-f0-9]{32}$/).optional(),
  comparatorId: z.string().min(1),
  rationale: z.string().min(1).max(16000),
}).strict().refine((value) => (value.parentClaimId === undefined) !== (value.findingId === undefined), {
  message: 'exactly one of parentClaimId or legacy findingId is required',
});

export const receiptSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  receiptId: z.string().regex(/^receipt_[a-f0-9]{32}$/),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  engagementId: z.string().min(1),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  kind: receiptKindSchema,
  findingId: z.string().regex(/^finding_[a-f0-9]{32}$/).optional(),
  identityHandle: z.string().min(1).max(200),
  templateId: z.string().min(1).max(80),
  requestedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative(),
  method: httpMethodSchema,
  url: z.string().url().max(4096),
  status: z.number().int().min(0).max(599),
  headers: z.record(z.string(), z.string()),
  bodySha256: z.string().regex(/^[a-f0-9]{64}$/),
  bodyPreview: z.string().max(32000).optional(),
  bodyBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  elapsedMs: z.number().int().nonnegative(),
  parentReceiptIds: z.array(z.string()).max(20).default([]),
  denialCode: z.string().max(100).optional(),
  previousHead: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  sequence: z.number().int().nonnegative(),
  headHash: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().regex(/^[a-f0-9]+$/),
}).strict();
export type EvidenceReceipt = z.infer<typeof receiptSchema>;

export const signedHeadSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  // -1 is the signed genesis head for an empty ledger; receipt sequences start at 0.
  sequence: z.number().int().min(-1),
  headHash: z.string().regex(/^[a-f0-9]{64}$/),
  receiptCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  publicKeyId: z.string().min(1).max(200),
  signature: z.string().regex(/^[a-f0-9]+$/),
}).strict();
export type SignedEvidenceHead = z.infer<typeof signedHeadSchema>;

/** Host/operator-only impact decision bound to one exact comparator snapshot. */
export interface OperatorImpactAttestationInput {
  capability: RunCapability;
  comparatorId: string;
  baselineReceiptId: string;
  testReceiptId: string;
  evidenceHead: SignedEvidenceHead;
  evidenceHeadDigest: string;
}
export type OperatorImpactAttestation = (
  input: OperatorImpactAttestationInput,
) => boolean | Promise<boolean>;

export const blackboxResultSchema = z.object({
  version: z.literal(BLACKBOX_VERSION),
  runId: z.string().regex(/^run_[a-f0-9]{32}$/),
  engagementId: z.string().min(1),
  policyGeneration: z.number().int().nonnegative(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  executionStatus: executionStatusSchema,
  verificationStatus: verificationStatusSchema,
  findingIds: z.array(z.string()).default([]),
  claimIds: z.array(z.string()).default([]),
  receiptIds: z.array(z.string()).default([]),
  evidenceHead: signedHeadSchema.optional(),
  roster: z.array(z.object({
    role: roleSchema,
    providerProfile: z.string(),
    provider: z.string(),
    model: z.string(),
    modelFingerprint: z.string().optional(),
  })).default([]),
  denials: z.array(z.object({ code: z.string(), reason: z.string(), at: z.number().int().nonnegative() })).default([]),
  resourceUsage: z.object({
    requests: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUSD: z.number().nonnegative().optional(),
    costConfidence: z.enum(['known', 'unknown']),
    survivingSideEffects: z.array(z.string()).default([]),
  }),
  answer: z.string().max(64000),
}).strict();
export type BlackboxResult = z.infer<typeof blackboxResultSchema>;

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

const OMIT = Symbol('omit');

/**
 * Deterministic JSON for signed payloads. Object keys are sorted and undefined
 * object properties are omitted (the same distinction as JSON.stringify), while
 * unsupported values fail closed instead of producing implementation-dependent
 * signatures. Arrays preserve order and use null for an undefined array item.
 */
export function canonicalJson(value: unknown): string {
  const normalized = normalizeCanonical(value, false);
  if (normalized === OMIT) throw new Error('cannot canonicalize an undefined root value');
  const serialized = JSON.stringify(normalized);
  if (serialized === undefined) throw new Error('cannot canonicalize value');
  return serialized;
}

function normalizeCanonical(value: unknown, inArray: boolean): unknown | typeof OMIT {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite numbers are not canonical JSON');
    return Object.is(value, -0) ? 0 : value;
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    if (inArray) return null;
    return OMIT;
  }
  if (typeof value === 'bigint') throw new Error('bigint is not canonical JSON');
  if (Array.isArray(value)) return value.map((item) => normalizeCanonical(item, true) ?? null);
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error('non-plain objects are not canonical JSON');
    // Null-prototype accumulator prevents an own `__proto__` key from changing
    // the result's prototype or disappearing during signed canonicalization.
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const normalized = normalizeCanonical((value as Record<string, unknown>)[key], false);
      if (normalized !== OMIT) result[key] = normalized;
    }
    return result;
  }
  return OMIT;
}

export function newId(prefix: 'run' | 'finding' | 'claim' | 'receipt', randomBytes: (size: number) => Buffer): string {
  return `${prefix}_${randomBytes(16).toString('hex')}`;
}

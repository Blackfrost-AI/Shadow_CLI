import { z } from 'zod';
import {
  blackboxHttpInputSchema,
  canonicalJson,
  runCapabilitySchema,
  sha256,
  type BlackboxHttpInput,
  type EvidenceReceipt,
  type RunCapability,
} from './contract.js';
import { canonicalizeUrl } from './policy.js';
import type { BlackboxHttpBroker, BrokerRequestResult } from './httpBroker.js';
import type { BlackboxEvidenceStore } from './evidence.js';
import type { BlackboxPolicyStore } from './policyStore.js';
import { receiptReferenceContext, type BlackboxEvidenceReferences, type PendingEvidenceReference } from './references.js';
import { readAuthenticatedEvidenceSnapshot, type AuthenticatedEvidenceSnapshot } from './evidenceSnapshot.js';
import type { BlackboxClaimStore } from './claims.js';
import { claimSubmissionSchema } from './claims.js';
import {
  projectUntrustedHandoff,
  serializeModelProjection,
  type ProviderResponseProjection,
} from './projection.js';
import { authorizeBlackboxToolCall, type BlackboxRole } from './roles.js';
import {
  projectBlackboxDenial,
  publicDenialCode,
  publicSideEffects,
} from './denialProjection.js';
import type { Tool, ToolResult, ToolRisk } from '../../tools/types.js';
import { fail, ok } from '../../tools/types.js';

export type BlackboxModelToolResult = ToolResult<undefined>;
const DEFAULT_PROJECTION_BYTES = 16_000;

function success(summary: string, started: number, now: () => number, tool = 'blackbox_model', risk: ToolRisk = 'read'): BlackboxModelToolResult {
  return { ...ok<undefined>(tool, risk, Math.max(0, now() - started), summary, undefined), summaryOnly: true };
}

function denied(code: string, started: number, now: () => number, tool = 'blackbox_model', risk: ToolRisk = 'read'): BlackboxModelToolResult {
  const result = fail(tool, risk, Math.max(0, now() - started), code, 'The black-box result could not be safely projected.');
  return { ...result, summaryOnly: true };
}

function urlFields(value: string): { origin: string; pathSha256: string; querySha256: string } {
  const url = new URL(canonicalizeUrl(value));
  if (url.username || url.password) throw new Error('userinfo is not projectable');
  return { origin: url.origin, pathSha256: sha256(url.pathname), querySha256: sha256(url.search) };
}

function headerNames(receipt: EvidenceReceipt): string[] {
  return Object.keys(receipt.headers).map((name) => name.toLowerCase())
    .filter((name) => name === 'accept' || name === 'content-type')
    .filter((name, index, all) => all.indexOf(name) === index).sort();
}

function responseProjection(receipt: EvidenceReceipt, data?: BrokerRequestResult): ProviderResponseProjection {
  if (receipt.status < 100 || receipt.status > 599) throw new Error('receipt has no HTTP response status');
  return {
    schema: 'blackbox.provider-response.v1',
    requestMethod: receipt.method,
    ...urlFields(receipt.url),
    status: receipt.status,
    bodyBytes: receipt.bodyBytes,
    bodySha256: receipt.bodySha256,
    truncated: receipt.truncated,
    headerNames: headerNames(receipt),
    // A response proves delivery, not the absence of remote effects.
    survivingSideEffects: data && data.survivingSideEffects.length > 0
      ? publicSideEffects(data.survivingSideEffects)
      : ['response_received', 'unknown_remote_effects'],
  };
}

function denialProjection(receipt: EvidenceReceipt | undefined, data: BrokerRequestResult) {
  return projectBlackboxDenial({
    ...(receipt ? { receipt } : {}),
    finalUrl: data.finalUrl,
    finalMethod: data.finalMethod,
    ...(data.denial ? { denial: data.denial } : {}),
    survivingSideEffects: data.survivingSideEffects,
  });
}

function latestObservation(data: BrokerRequestResult): EvidenceReceipt | undefined {
  for (let index = data.receipts.length - 1; index >= 0; index--) {
    const receipt = data.receipts[index]!;
    if (receipt.kind === 'observation' || receipt.kind === 'negative_control') return receipt;
  }
  return undefined;
}

/**
 * Project a raw host broker result without returning raw receipts, URLs, bodies,
 * headers, or receipt IDs to the model. The optional callback is host-only and
 * receives the raw result for the runtime's signed evidence/comparator path.
 */
export interface BrokerProjectionVerification {
  readonly evidence: BlackboxEvidenceStore;
  readonly policyStore: BlackboxPolicyStore;
  readonly now?: () => number;
}

function authenticateBrokerReceipts(
  data: BrokerRequestResult,
  capability: RunCapability,
  verification: BrokerProjectionVerification | undefined,
): AuthenticatedEvidenceSnapshot {
  if (!verification) throw new Error('signed evidence verification is required before projection');
  const now = verification.now?.() ?? Date.now();
  const spec = verification.policyStore.authorize(capability, now);
  const evidence = verification.evidence;
  if (evidence.runId !== capability.runId || evidence.engagementId !== spec.engagementId ||
      evidence.policyGeneration !== spec.policyGeneration || evidence.policyDigest !== spec.policyDigest) {
    throw new Error('evidence store binding mismatch');
  }
  const snapshot = readAuthenticatedEvidenceSnapshot(evidence, now);
  const verified = new Map(snapshot.receipts.map((receipt) => [receipt.receiptId, receipt]));
  const seen = new Set<string>();
  for (const receipt of data.receipts) {
    if (seen.has(receipt.receiptId)) throw new Error('duplicate broker receipt');
    seen.add(receipt.receiptId);
    const authoritative = verified.get(receipt.receiptId);
    // Compare the complete receipt, not just its ID: a forged object must not
    // borrow a valid receipt's identity to obtain an opaque reference.
    if (!authoritative || canonicalJson(authoritative) !== canonicalJson(receipt)) {
      throw new Error('broker receipt is not present in the verified signed ledger');
    }
  }
  const finalReceipt = data.receipts.at(-1);
  if (!finalReceipt) throw new Error('broker result has no signed outcome receipt');
  if (data.denial) {
    if (finalReceipt.kind !== 'denial' || finalReceipt.status !== 0 ||
        publicDenialCode(data.denial.code) !== publicDenialCode(finalReceipt.denialCode) ||
        data.finalMethod !== finalReceipt.method ||
        canonicalizeUrl(data.finalUrl) !== canonicalizeUrl(finalReceipt.url)) {
      throw new Error('broker denial does not match its signed outcome receipt');
    }
  } else {
    if ((finalReceipt.kind !== 'observation' && finalReceipt.kind !== 'negative_control') ||
        finalReceipt.status !== data.finalStatus || data.finalMethod !== finalReceipt.method ||
        canonicalizeUrl(data.finalUrl) !== canonicalizeUrl(finalReceipt.url)) {
      throw new Error('broker response does not match its signed outcome receipt');
    }
  }
  return snapshot;
}

function handoffWithPendingReferences<T>(
  items: readonly T[],
  prepare: (item: T) => PendingEvidenceReference,
  build: (references: string[]) => string | null,
  failure: string,
): string {
  const pending = items.map(prepare);
  try {
    const handoff = build(pending.map((item) => item.reference));
    if (handoff === null) {
      pending.forEach((item) => item.discard());
      throw new Error(failure);
    }
    // References become resolvable only after the entire fixed-schema,
    // bounded, untrusted handoff has succeeded.
    pending.forEach((item) => item.commit());
    return handoff;
  } catch (error) {
    pending.forEach((item) => item.discard());
    throw error;
  }
}

function projectAuthenticatedBrokerResult(
  data: BrokerRequestResult,
  references: BlackboxEvidenceReferences,
  maxBytes: number,
  context: { role: BlackboxRole; identityHandle: string },
): string {
  // Private boundary: snapshots can only originate from authenticateBrokerReceipts.
  if (!context) throw new Error('host reference context is required');
  const observation = latestObservation(data);
  if (!data.denial && !observation) throw new Error('successful broker result has no observation');
  const prepareReceipt = (receipt: EvidenceReceipt): PendingEvidenceReference => {
    if (receipt.identityHandle !== context.identityHandle) {
      throw new Error('broker receipt identity does not match the authorized request identity');
    }
    return references.prepare(receipt, receiptReferenceContext(context.role, receipt));
  };
  if (!data.denial) {
    const projection = responseProjection(observation!, data);
    const validated = serializeModelProjection(projection, { maxBytes, provenance: 'host-evidence-projection' });
    if (validated === null) throw new Error('response projection exceeded its safe budget');
    return handoffWithPendingReferences(
      data.receipts,
      prepareReceipt,
      (evidenceRefs) => projectUntrustedHandoff({
        content: JSON.stringify({ response: projection, evidenceRefs }),
        provenance: 'host-evidence-projection', maxBytes,
      }),
      'Response projection exceeded its safe budget',
    );
  }
  const lastReceipt = data.receipts.at(-1);
  const projection = denialProjection(lastReceipt?.kind === 'denial' ? lastReceipt : undefined, data);
  return handoffWithPendingReferences(
    data.receipts,
    prepareReceipt,
    (evidenceRefs) => projectUntrustedHandoff({
      content: JSON.stringify({ denial: projection, evidenceRefs }),
      provenance: 'host-evidence-projection', maxBytes,
    }),
    'Denial projection exceeded its safe budget',
  );
}

export function projectBrokerResult(
  data: BrokerRequestResult,
  references: BlackboxEvidenceReferences,
  capability: RunCapability,
  maxBytes = DEFAULT_PROJECTION_BYTES,
  verification?: BrokerProjectionVerification,
  context?: { role: BlackboxRole; identityHandle: string },
): string {
  if (!context) throw new Error('host reference context is required');
  authenticateBrokerReceipts(data, capability, verification);
  return projectAuthenticatedBrokerResult(data, references, maxBytes, context);
}

/** Model-safe HTTP tool. Raw BrokerRequestResult never enters ToolResult.data. */
export function makeProjectedBlackboxHttpTool(options: {
  broker: BlackboxHttpBroker;
  references: BlackboxEvidenceReferences;
  capability: RunCapability;
  role: BlackboxRole;
  /** Required in hardened mode: projection is allowed only after chain verification. */
  policyStore: BlackboxPolicyStore;
  evidence: BlackboxEvidenceStore;
  maxBytes?: number;
  now?: () => number;
  onHostResult?: (result: BrokerRequestResult, snapshot: AuthenticatedEvidenceSnapshot) => void;
}): Tool<BlackboxHttpInput, undefined> {
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? DEFAULT_PROJECTION_BYTES;
  return {
    name: 'blackbox_http', description: 'Execute an operator-approved HTTP template; returns only a fixed sanitized projection and opaque evidence references.',
    risk: 'network', deferred: false, inputSchema: blackboxHttpInputSchema,
    async run(input, ctx): Promise<BlackboxModelToolResult> {
      const started = now();
      if (ctx.dryRun) return denied('dry_run_denied', started, now, 'blackbox_http', 'network');
      let brokerReturned = false;
      let ambiguityResult: BrokerRequestResult | undefined;
      try {
        if (canonicalJson(input.capability) !== canonicalJson(options.capability) || input.role !== options.role) {
          return denied('capability_binding_denied', started, now, 'blackbox_http', 'network');
        }
        const gate = authorizeBlackboxToolCall(options.role, 'blackbox_http');
        if (!gate.allowed) return denied(gate.code, started, now, 'blackbox_http', 'network');
        const { data } = await options.broker.request(input, ctx);
        brokerReturned = true;
        // Preserve the pre-callback outcome for honest post-request ambiguity
        // reporting even if a host callback mutates its input or throws.
        ambiguityResult = JSON.parse(canonicalJson(data)) as BrokerRequestResult;
        const verification = { evidence: options.evidence, policyStore: options.policyStore, now };
        const authenticated = authenticateBrokerReceipts(data, options.capability, verification);
        const authenticatedResult = canonicalJson(data);
        // Record authenticated host provenance before model handoff. A later
        // projection failure must not erase evidence/accounting, while opaque
        // references remain staged until the complete handoff succeeds.
        options.onHostResult?.(data, authenticated);
        if (canonicalJson(data) !== authenticatedResult) {
          throw new Error('broker result changed after authenticated host callback');
        }
        const summary = projectAuthenticatedBrokerResult(
          data, options.references, maxBytes,
          { role: options.role, identityHandle: input.identityHandle },
        );
        if (data.denial) {
          const result = fail('blackbox_http', 'network', Math.max(0, now() - started), publicDenialCode(data.denial.code),
            'The black-box HTTP request was denied; remote effects may be unknown.', false);
          return { ...result, summary, summaryOnly: true, data: undefined };
        }
        return success(summary, started, now, 'blackbox_http', 'network');
      } catch {
        if (brokerReturned && ambiguityResult?.socketAttempted === true) {
          // Only an actual socket attempt makes remote effects ambiguous. A
          // pre-socket policy/evidence denial must remain an ordinary denial.
          const ambiguous = fail('blackbox_http', 'network', Math.max(0, now() - started),
            'ambiguous_remote_effects',
            'The request may have reached the target; delivery and remote side effects are unknown.', false);
          let summary = 'Remote delivery and side effects are unknown.';
          try {
            const projection = projectBlackboxDenial({
              finalUrl: ambiguityResult?.finalUrl ?? 'http://blackbox.invalid/',
              finalMethod: ambiguityResult?.finalMethod ?? 'GET',
              denial: { code: 'ambiguous_remote_effects', reason: 'Post-request outcome is ambiguous.' },
              survivingSideEffects: ['unknown_remote_effects'],
            });
            summary = projectUntrustedHandoff({
              content: JSON.stringify(projection),
              provenance: 'host-evidence-projection', maxBytes,
            }) ?? summary;
          } catch {
            // Fixed public fallback; never echo adapter exception text.
          }
          return {
            ...ambiguous,
            summary,
            summaryOnly: true,
            data: undefined,
            // Keep the shared ToolResult metadata schema unchanged. The public
            // error code and fixed summary carry the ambiguity; host-only state
            // remains in hostResult rather than leaking into model metadata.
            meta: { ...ambiguous.meta, tool: ambiguityResult ? 'blackbox_http_post_request' : 'blackbox_http' },
          };
        }
        return denied('projection_failed', started, now, 'blackbox_http', 'network');
      }
    },
  };
}

export const evidenceReadInputSchema = z.object({
  capability: runCapabilitySchema,
  role: z.enum(['thinker', 'verifier']),
  evidenceRefs: z.array(z.string().regex(/^[A-Za-z0-9_-]{43}$/)).max(100).optional(),
  maxReceipts: z.number().int().min(1).max(100).default(20),
}).strict();
export type EvidenceReadInput = z.infer<typeof evidenceReadInputSchema>;

/** Fixed-schema evidence reader for thinker/verifier roles; no raw receipt data. */
export function makeBlackboxEvidenceTool(options: {
  policyStore: BlackboxPolicyStore;
  evidence: BlackboxEvidenceStore;
  references: BlackboxEvidenceReferences;
  capability: RunCapability;
  role: 'thinker' | 'verifier';
  toolName: 'blackbox_evidence_read' | 'blackbox_evidence_projection';
  maxBytes?: number;
  now?: () => number;
}): Tool<EvidenceReadInput, undefined> {
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? DEFAULT_PROJECTION_BYTES;
  return {
    name: options.toolName,
    description: 'Read host-verified evidence through fixed sanitized projections and opaque references; raw receipts remain host-side.',
    risk: 'read', deferred: false, inputSchema: evidenceReadInputSchema,
    async run(input, ctx): Promise<BlackboxModelToolResult> {
      const started = now();
      if (ctx.dryRun) return denied('dry_run_denied', started, now, options.toolName, 'read');
      try {
        if (input.role !== options.role || canonicalJson(input.capability) !== canonicalJson(options.capability)) {
          return denied('capability_binding_denied', started, now, options.toolName, 'read');
        }
        const gate = authorizeBlackboxToolCall(options.role, options.toolName);
        if (!gate.allowed) return denied(gate.code, started, now, options.toolName, 'read');
        const spec = options.policyStore.authorize(input.capability, now());
        const evidence = options.evidence;
        if (evidence.runId !== input.capability.runId || evidence.engagementId !== spec.engagementId ||
            evidence.policyGeneration !== spec.policyGeneration || evidence.policyDigest !== spec.policyDigest) {
          return denied('evidence_binding_denied', started, now, options.toolName, 'read');
        }
        let all: EvidenceReceipt[];
        try {
          all = readAuthenticatedEvidenceSnapshot(evidence, now()).receipts;
        } catch {
          return denied('evidence_failed', started, now, options.toolName, 'read');
        }
        if (input.evidenceRefs && new Set(input.evidenceRefs).size !== input.evidenceRefs.length) {
          return denied('duplicate_evidence_reference', started, now, options.toolName, 'read');
        }
        const selected = input.evidenceRefs?.length
          ? input.evidenceRefs.map((reference) => {
              const resolved = options.references.resolveHost(reference, input.capability, options.role);
              const receipt = all.find((item) => item.receiptId === resolved.receiptId);
              if (!receipt) throw new Error('unknown evidence reference');
              const actualContext = receiptReferenceContext(options.role, receipt);
              if (canonicalJson(resolved.context) !== canonicalJson(actualContext)) {
                throw new Error('evidence reference identity/origin binding mismatch');
              }
              return receipt;
            })
          : all.slice(-input.maxReceipts);
        if (selected.length > input.maxReceipts) return denied('evidence_limit', started, now, options.toolName, 'read');
        const handoff = handoffWithPendingReferences(
          selected,
          (receipt) => options.references.prepare(receipt, receiptReferenceContext(options.role, receipt)),
          (references) => {
            const projected = selected.map((receipt, index) => ({
              reference: references[index]!,
              projection: receipt.status >= 100 && receipt.status <= 599
                ? responseProjection(receipt)
                : denialProjection(receipt, {
                    receipts: [receipt], finalStatus: receipt.status, finalUrl: receipt.url,
                    finalMethod: receipt.method, bodyPreview: '', bodyBytes: 0, totalBodyBytes: 0,
                    truncated: false, survivingSideEffects: [],
                    // Projecting an existing receipt performs no new socket attempt.
                    socketAttempted: false,
                    denial: { code: publicDenialCode(receipt.denialCode), reason: 'Denied by host policy.' },
                  }),
            }));
            return projectUntrustedHandoff({
              content: JSON.stringify({ schema: 'blackbox.evidence-set.v1', receipts: projected }),
              provenance: 'host-evidence-projection', maxBytes,
            });
          },
          'Evidence projection exceeded its safe budget',
        );
        return success(handoff, started, now, options.toolName, 'read');
      } catch {
        return denied('projection_failed', started, now, options.toolName, 'read');
      }
    },
  };
}

/** Worker claim submission returns only host-minted IDs, never raw claim text. */
export function makeBlackboxClaimTool(options: {
  claims: BlackboxClaimStore;
  capability: RunCapability;
  maxBytes?: number;
  now?: () => number;
}): Tool<z.infer<typeof claimSubmissionSchema>, undefined> {
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? DEFAULT_PROJECTION_BYTES;
  return {
    name: 'blackbox_claim_submit',
    description: 'Submit a finding claim with opaque evidence references; the host mints claim/finding IDs and validates the signed evidence chain.',
    risk: 'write', deferred: false, inputSchema: claimSubmissionSchema,
    async run(input, ctx): Promise<BlackboxModelToolResult> {
      const started = now();
      if (ctx.dryRun) return denied('dry_run_denied', started, now, 'blackbox_claim_submit', 'write');
      let committedClaim: { claimId: string; findingId: string; sequence: number } | undefined;
      try {
        if (input.role !== 'worker' || canonicalJson(input.capability) !== canonicalJson(options.capability)) {
          return denied('capability_binding_denied', started, now, 'blackbox_claim_submit', 'write');
        }
        const gate = authorizeBlackboxToolCall('worker', 'blackbox_claim_submit');
        if (!gate.allowed) return denied(gate.code, started, now, 'blackbox_claim_submit', 'write');
        const claim = options.claims.submit(input);
        committedClaim = claim;
        const handoff = projectUntrustedHandoff({
          content: JSON.stringify({ schema: 'blackbox.claim-receipt.v1', claimId: claim.claimId, findingId: claim.findingId, sequence: claim.sequence }),
          provenance: 'host-stage-handoff', maxBytes,
        });
        if (handoff === null) {
          const result = fail('blackbox_claim_submit', 'write', Math.max(0, now() - started),
            'claim_committed_projection_failed',
            'The claim was committed, but its model receipt could not be projected. Retry only with the returned IDs.', false);
          return {
            ...result,
            summary: projectUntrustedHandoff({
              content: JSON.stringify({
                schema: 'blackbox.claim-receipt.v1', claimId: claim.claimId,
                findingId: claim.findingId, sequence: claim.sequence, committed: true,
                projectionFailed: true,
              }),
              provenance: 'host-stage-handoff', maxBytes: Math.max(maxBytes, 1024),
            }) ?? 'The claim was committed; its model receipt could not be projected.',
            summaryOnly: true,
            data: undefined,
          };
        }
        return success(handoff, started, now, 'blackbox_claim_submit', 'write');
      } catch {
        if (committedClaim) {
          const result = fail('blackbox_claim_submit', 'write', Math.max(0, now() - started),
            'claim_committed_projection_failed',
            'The claim was committed, but its model receipt could not be projected. Retry only with the returned IDs.', false);
          return {
            ...result,
            summary: projectUntrustedHandoff({
              content: JSON.stringify({
                schema: 'blackbox.claim-receipt.v1', claimId: committedClaim.claimId,
                findingId: committedClaim.findingId, sequence: committedClaim.sequence,
                committed: true, projectionFailed: true,
              }),
              provenance: 'host-stage-handoff', maxBytes: Math.max(maxBytes, 1024),
            }) ?? 'The claim was committed; its model receipt could not be projected.',
            summaryOnly: true,
            data: undefined,
          };
        }
        return denied('claim_denied', started, now, 'blackbox_claim_submit', 'write');
      }
    },
  };
}

import type {
  EngagementSpec,
  EvidenceReceipt,
  RunCapability,
  verificationStatusSchema,
} from './contract.js';
import type { BlackboxEvidenceStore } from './evidence.js';
import type { BlackboxPolicyStore } from './policyStore.js';
import { readAuthenticatedEvidenceSnapshot } from './evidenceSnapshot.js';
import type { z } from 'zod';

export type VerificationStatus = z.infer<typeof verificationStatusSchema>;

export interface ComparatorEvaluationInput {
  spec: EngagementSpec;
  comparatorId: string;
  baseline: EvidenceReceipt;
  test: EvidenceReceipt;
  /** Host-only result of verifying the complete signed evidence chain/head. */
  evidenceValid: boolean;
  evidenceReason?: string;
  /** Operator/host confirmation that the comparator's impact matrix was met. */
  operatorImpactConfirmed?: boolean;
  /** Host timestamp used to reject stale retests. */
  now?: number;
  /** Maximum age of a retest observation; defaults to the run wall clock. */
  maxRetestAgeMs?: number;
}

export interface ComparatorEvaluation {
  status: VerificationStatus;
  comparatorId: string;
  reasons: string[];
  observationReproduced: boolean;
  impactVerified: boolean;
}

export interface HostComparatorEvaluationInput {
  policyStore: BlackboxPolicyStore;
  evidence: BlackboxEvidenceStore;
  capability: RunCapability;
  comparatorId: string;
  baselineReceiptId: string;
  testReceiptId: string;
  /** Host/operator confirmation, never a model verdict. */
  operatorImpactConfirmed?: boolean;
  now?: number;
  maxRetestAgeMs?: number;
}

/**
 * Authenticate and select comparator inputs in the host before evaluating them.
 * This is the preferred entry point for production callers. It deliberately
 * returns fixed public reasons rather than adapter exception text, which can
 * contain target URLs, credentials, or response material.
 */
export function evaluateHostComparator(input: HostComparatorEvaluationInput): ComparatorEvaluation {
  const now = input.now ?? Date.now();
  const denied = (status: VerificationStatus, reason: string): ComparatorEvaluation => ({
    status, comparatorId: input.comparatorId, reasons: [reason],
    observationReproduced: false, impactVerified: false,
  });
  try {
    const spec = input.policyStore.authorize(input.capability, now);
    const capability = input.capability;
    if (capability.version !== 'blackbox-v1' || capability.engagementId !== spec.engagementId ||
        capability.policyGeneration !== spec.policyGeneration || capability.policyDigest !== spec.policyDigest) {
      return denied('denied', 'Capability and authenticated engagement bindings do not match.');
    }
    const evidence = input.evidence;
    if (evidence.runId !== capability.runId || evidence.engagementId !== spec.engagementId ||
        evidence.policyGeneration !== spec.policyGeneration || evidence.policyDigest !== spec.policyDigest) {
      return denied('denied', 'Evidence store and capability bindings do not match.');
    }
    const snapshot = readAuthenticatedEvidenceSnapshot(evidence, now);
    if (snapshot.head.runId !== capability.runId ||
        snapshot.head.policyGeneration !== spec.policyGeneration || snapshot.head.policyDigest !== spec.policyDigest ||
        snapshot.head.receiptCount !== snapshot.receipts.length) {
      return denied('denied', 'Authenticated evidence head and capability bindings do not match.');
    }
    const baseline = snapshot.receipts.find((receipt) => receipt.receiptId === input.baselineReceiptId);
    const test = snapshot.receipts.find((receipt) => receipt.receiptId === input.testReceiptId);
    if (!baseline || !test) return denied('denied', 'Comparator receipts are absent from the authenticated evidence snapshot.');
    if (baseline.runId !== capability.runId || test.runId !== capability.runId) {
      return denied('stale', 'Comparator receipts belong to a different run.');
    }
    return evaluateComparator({
      spec, comparatorId: input.comparatorId, baseline, test, evidenceValid: true,
      operatorImpactConfirmed: input.operatorImpactConfirmed === true,
      now, ...(input.maxRetestAgeMs === undefined ? {} : { maxRetestAgeMs: input.maxRetestAgeMs }),
    });
  } catch {
    return denied('denied', 'Host capability or authenticated evidence verification failed.');
  }
}

function deny(status: VerificationStatus, comparatorId: string, reasons: string[]): ComparatorEvaluation {
  return { status, comparatorId, reasons, observationReproduced: false, impactVerified: false };
}

function sameRunAndPolicy(spec: EngagementSpec, receipt: EvidenceReceipt): boolean {
  return receipt.engagementId === spec.engagementId &&
    receipt.policyGeneration === spec.policyGeneration &&
    receipt.policyDigest === spec.policyDigest;
}

function isObservation(receipt: EvidenceReceipt): boolean {
  return receipt.kind === 'observation' || receipt.kind === 'negative_control';
}

/**
 * Pure host-side comparator. It never accepts a model verdict as evidence and
 * never turns a differential into impact without explicit operator confirmation.
 * Callers must supply receipts minted by BlackboxEvidenceStore and the result of
 * its complete signed-chain verification.
 */
export function evaluateComparator(input: ComparatorEvaluationInput): ComparatorEvaluation {
  const comparator = input.spec.comparators.find((item) => item.id === input.comparatorId);
  if (!comparator) return deny('denied', input.comparatorId, ['comparator is not in the operator policy']);
  // Keep adapter diagnostics in host-only logs. Evidence verification errors
  // can contain target URLs, credentials, or response material.
  if (!input.evidenceValid) return deny('denied', comparator.id, ['Authenticated evidence verification failed.']);
  const reasons: string[] = [];
  if (!sameRunAndPolicy(input.spec, input.baseline) || !sameRunAndPolicy(input.spec, input.test)) {
    return deny('stale', comparator.id, ['receipt run/policy binding does not match the active engagement']);
  }
  if (!isObservation(input.baseline) || !isObservation(input.test)) {
    return deny('inconclusive', comparator.id, ['both comparator inputs must be host-minted observations or negative controls']);
  }
  if (input.baseline.denialCode || input.test.denialCode || input.baseline.status === 0 || input.test.status === 0) {
    return deny('inconclusive', comparator.id, ['a denied or transport-less receipt cannot prove a comparator']);
  }
  if (input.baseline.templateId !== comparator.baselineTemplateId || input.test.templateId !== comparator.testTemplateId) {
    return deny('denied', comparator.id, ['receipt template IDs do not match the comparator']);
  }
  if (input.baseline.identityHandle !== comparator.baselineIdentityHandle || input.test.identityHandle !== comparator.testIdentityHandle) {
    return deny('denied', comparator.id, ['receipt identity handles do not match the comparator']);
  }
  if (input.baseline.receiptId === input.test.receiptId) {
    return deny('inconclusive', comparator.id, ['baseline and retest must be distinct observations']);
  }
  const now = input.now ?? Date.now();
  const maxAge = input.maxRetestAgeMs ?? input.spec.maxWallClockSec * 1000;
  if (input.test.completedAt < input.baseline.completedAt || now - input.test.completedAt > maxAge || input.test.completedAt > now + 60_000) {
    return deny('stale', comparator.id, ['retest is stale, predates the baseline, or has an invalid timestamp']);
  }
  if (comparator.expectedBaselineStatus !== undefined && input.baseline.status !== comparator.expectedBaselineStatus) {
    reasons.push(`baseline status ${input.baseline.status} did not equal expected ${comparator.expectedBaselineStatus}`);
  }
  if (comparator.expectedTestStatus !== undefined && input.test.status !== comparator.expectedTestStatus) {
    reasons.push(`test status ${input.test.status} did not equal expected ${comparator.expectedTestStatus}`);
  }
  let reproduced: boolean;
  switch (comparator.expect) {
    case 'status_differential': reproduced = input.baseline.status !== input.test.status; break;
    case 'status_equal': reproduced = input.baseline.status === input.test.status; break;
    case 'body_differential': reproduced = input.baseline.bodySha256 !== input.test.bodySha256; break;
    case 'body_equal': reproduced = input.baseline.bodySha256 === input.test.bodySha256; break;
  }
  if (!reproduced) reasons.push(`comparator relation ${comparator.expect} was not reproduced`);
  if (reasons.length > 0) return deny('refuted', comparator.id, reasons);

  // A reproduced observation is not automatically a security impact. Only an
  // explicit host/operator impact confirmation can advance the second status.
  const impactVerified = comparator.impact !== 'observation_only' && input.operatorImpactConfirmed === true;
  return {
    status: impactVerified ? 'security_impact_verified' : 'observation_reproduced',
    comparatorId: comparator.id,
    reasons: impactVerified ? [] : ['observation reproduced; security impact requires explicit operator confirmation'],
    observationReproduced: true,
    impactVerified,
  };
}

/** Aggregate independent comparator results without allowing one failure to be hidden. */
export function aggregateVerification(evaluations: ComparatorEvaluation[]): VerificationStatus {
  if (evaluations.length === 0) return 'not_requested';
  if (evaluations.some((item) => item.status === 'denied')) return 'denied';
  if (evaluations.some((item) => item.status === 'stale')) return 'stale';
  if (evaluations.some((item) => item.status === 'inconclusive')) return 'inconclusive';
  if (evaluations.some((item) => item.status === 'refuted')) return 'refuted';
  if (evaluations.every((item) => item.status === 'security_impact_verified')) return 'security_impact_verified';
  if (evaluations.every((item) => item.observationReproduced)) return 'observation_reproduced';
  return 'claim_recorded';
}

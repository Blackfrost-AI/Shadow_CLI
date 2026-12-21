import type { EvidenceReceipt, SignedEvidenceHead } from './contract.js';
import type { BlackboxEvidenceStore } from './evidence.js';

export interface AuthenticatedEvidenceSnapshot {
  readonly receipts: EvidenceReceipt[];
  readonly head: SignedEvidenceHead;
}

/**
 * Return the exact receipt array and head produced by one authenticated read.
 * Consumers must use this array directly; never call readReceipts() again for
 * projection or comparison. A later cross-process writer can still change the
 * ledger after this return, so durable multi-process use additionally requires
 * the evidence store's append locking/atomic snapshot boundary.
 */
export function readAuthenticatedEvidenceSnapshot(
  evidence: BlackboxEvidenceStore,
  now: number,
): AuthenticatedEvidenceSnapshot {
  return evidence.verifySnapshot(now);
}

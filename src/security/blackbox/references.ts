import { randomBytes } from 'node:crypto';
import { canonicalJson, type EvidenceReceipt, type RunCapability } from './contract.js';
import type { BlackboxRole } from './roles.js';

export interface EvidenceReferenceBinding {
  readonly runId: string;
  readonly engagementId: string;
  readonly policyGeneration: number;
  readonly policyDigest: string;
}

/** Host-resolved context; model-supplied values are only compared with this binding. */
export interface EvidenceReferenceContext {
  readonly role: BlackboxRole;
  readonly identityHandle: string;
  /** Canonical HTTP origin, never a path/query/userinfo-bearing URL. */
  readonly origin: string;
}

export interface ResolvedEvidenceReference {
  readonly receiptId: string;
  readonly context: EvidenceReferenceContext;
}

interface ReferenceEntry extends ResolvedEvidenceReference {
  readonly receiptCanonical: string;
  readonly contextCanonical: string;
}

export interface PendingEvidenceReference {
  readonly reference: string;
  /** Atomically publish this reference after the complete projection succeeds. */
  commit(): void;
  /** Abandon an unpublished reference after a failed projection. */
  discard(): void;
}

function canonicalOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('evidence reference origin is invalid'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('evidence reference origin must be HTTP(S)');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('evidence reference context must be a bare HTTP(S) origin');
  }
  return url.origin;
}

function canonicalContext(context: EvidenceReferenceContext): EvidenceReferenceContext {
  if (!context || !['thinker', 'worker', 'verifier'].includes(context.role)) {
    throw new Error('evidence reference role is invalid');
  }
  if (typeof context.identityHandle !== 'string' || !context.identityHandle || context.identityHandle.length > 200) {
    throw new Error('evidence reference identity is invalid');
  }
  return { role: context.role, identityHandle: context.identityHandle, origin: canonicalOrigin(context.origin) };
}

export function receiptReferenceContext(role: BlackboxRole, receipt: EvidenceReceipt): EvidenceReferenceContext {
  return canonicalContext({ role, identityHandle: receipt.identityHandle, origin: new URL(receipt.url).origin });
}

/**
 * Host-only opaque references to signed receipts. Every reference is bound to
 * the complete run capability AND role/identity/canonical-origin context. Model
 * tools must use resolve(); host claim/evidence adapters may use resolveHost()
 * and must compare the returned binding with the authoritative signed receipt.
 */
export class BlackboxEvidenceReferences {
  private readonly byReference = new Map<string, ReferenceEntry>();
  private readonly byReceiptContext = new Map<string, string>();
  private readonly capabilityCanonical: string;

  constructor(private readonly capability: RunCapability) {
    this.capabilityCanonical = canonicalJson(capability);
  }

  get binding(): EvidenceReferenceBinding {
    return {
      runId: this.capability.runId,
      engagementId: this.capability.engagementId,
      policyGeneration: this.capability.policyGeneration,
      policyDigest: this.capability.policyDigest,
    };
  }

  prepare(receipt: EvidenceReceipt, context?: EvidenceReferenceContext): PendingEvidenceReference {
    if (!context) throw new Error('evidence reference role/identity/origin context is required');
    this.assertCapability(this.capability);
    this.assertReceiptBinding(receipt);
    const normalized = canonicalContext(context);
    const canonical = canonicalJson(receipt);
    const contextCanonical = canonicalJson(normalized);
    const key = `${receipt.receiptId}:${contextCanonical}`;
    const existingReference = this.byReceiptContext.get(key);
    if (existingReference) {
      const existing = this.byReference.get(existingReference)!;
      // An ID is not proof of content. Never let an altered object borrow the
      // opaque reference already issued for the authoritative receipt/context.
      if (existing.receiptCanonical !== canonical) throw new Error('evidence reference receipt content mismatch');
      return { reference: existingReference, commit: () => {}, discard: () => {} };
    }
    const reference = randomBytes(32).toString('base64url');
    let settled = false;
    return {
      reference,
      commit: () => {
        if (settled) return;
        settled = true;
        this.byReference.set(reference, { receiptId: receipt.receiptId, context: normalized, receiptCanonical: canonical, contextCanonical });
        this.byReceiptContext.set(key, reference);
      },
      discard: () => { settled = true; },
    };
  }

  issue(receipt: EvidenceReceipt, context?: EvidenceReferenceContext): string {
    const pending = this.prepare(receipt, context);
    pending.commit();
    return pending.reference;
  }

  /** Strict model-facing resolution: capability AND exact role/identity/origin must match. */
  resolve(reference: string, capability: RunCapability, context?: EvidenceReferenceContext): string {
    if (!context) throw new Error('evidence reference role/identity/origin context is required');
    const entry = this.resolveHost(reference, capability, context.role);
    if (entry.contextCanonical !== canonicalJson(canonicalContext(context))) {
      throw new Error('evidence reference role/identity/origin binding mismatch');
    }
    return entry.receiptId;
  }

  /**
   * Host-only resolution for evidence/claim adapters that handle multiple
   * identities/origins. The caller MUST compare entry.context with the signed
   * receipt's identityHandle and canonical URL origin before using the receipt.
   */
  resolveHost(reference: string, capability: RunCapability, expectedRole: BlackboxRole): ResolvedEvidenceReference & { contextCanonical: string } {
    this.assertCapability(capability);
    const entry = this.byReference.get(reference);
    if (!entry) throw new Error('unknown or expired evidence reference');
    if (entry.context.role !== expectedRole) throw new Error('evidence reference role binding mismatch');
    return entry;
  }

  clear(): void {
    this.byReference.clear();
    this.byReceiptContext.clear();
  }

  private assertCapability(capability: RunCapability): void {
    if (canonicalJson(capability) !== this.capabilityCanonical) {
      throw new Error('evidence reference capability binding mismatch');
    }
  }

  private assertReceiptBinding(receipt: EvidenceReceipt): void {
    if (receipt.runId !== this.capability.runId || receipt.engagementId !== this.capability.engagementId ||
        receipt.policyGeneration !== this.capability.policyGeneration || receipt.policyDigest !== this.capability.policyDigest) {
      throw new Error('evidence reference receipt binding mismatch');
    }
  }
}

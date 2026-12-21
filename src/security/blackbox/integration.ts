import { canonicalJson, sha256 } from './contract.js';
import type { BlackboxHttpInput } from './contract.js';
import type { ToolContext } from '../../tools/types.js';
import {
  BlackboxRunResources,
  zeroUsage,
  type OperationLease,
  type ResourceUsage,
  type RootHandle,
} from './resources.js';
import type { BlackboxSecretStore, SecretBinding } from './secretStore.js';
import type { BlackboxCredentialResolver, CredentialBinding } from './httpSession.js';

/** Adapt the durable ledger to the broker's narrow asynchronous resource port. */
export interface BrokerResourcePort {
  reserve(ctx: ToolContext, input: { kind: 'http-request'; bytes: number; templateId: string; identityHandle: string }): Promise<{
    operationId: string;
    usage: { requests: number; bytes: number };
  }>;
  settle(operationId: string, outcome: {
    bytes: number;
    status: 'completed' | 'denied' | 'failed' | 'cancelled';
    evidenceHash?: string;
    socketAttempted?: boolean;
    byteConfidence?: 'known' | 'unknown';
  }): Promise<void>;
  usage(): { requests: number; bytes: number };
  readonly cancellationLinearizationPoint?: number;
}

function safeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label} exceeds safe JavaScript integer range`);
  return Number(value);
}

function usageNumber(value: ResourceUsage): { requests: number; bytes: number } {
  return { requests: safeNumber(value.requests, 'requests'), bytes: safeNumber(value.bytes, 'bytes') };
}

function httpEstimate(bytes: number): ResourceUsage {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('invalid HTTP byte estimate');
  return { ...zeroUsage(), requests: 1n, bytes: BigInt(bytes), costConfidence: 'known' };
}

/**
 * Host-only adapter. RootHandle and OperationLease are bearer secrets and are
 * never accepted from model input. Each HTTP hop gets its own durable operation;
 * settlement is idempotent in the ledger, including late/concurrent completion.
 */
export class DurableBrokerResources implements BrokerResourcePort {
  private readonly leases = new Map<string, OperationLease>();

  constructor(
    private readonly resources: BlackboxRunResources,
    private readonly root: RootHandle,
    private readonly options: {
      role?: 'thinker' | 'worker' | 'verifier';
      depth?: number;
      requestHash?: (input: { templateId: string; identityHandle: string; bytes: number }) => string;
      evidenceHash?: (operationId: string, outcome: { bytes: number; status: string; byteConfidence?: 'known' | 'unknown' }) => string;
    } = {},
  ) {}

  async reserve(_ctx: ToolContext, input: { kind: 'http-request'; bytes: number; templateId: string; identityHandle: string }) {
    if (input.kind !== 'http-request') throw new Error('unsupported broker resource kind');
    const lease = this.resources.issueOperation(this.root);
    const requestHash = this.options.requestHash?.(input) ?? sha256(canonicalJson({
      templateId: input.templateId,
      identityHandle: input.identityHandle,
      bytes: input.bytes,
    }));
    const receipt = this.resources.reserve(lease, {
      role: this.options.role ?? 'worker',
      depth: this.options.depth ?? 0,
      kind: 'http',
      estimate: httpEstimate(input.bytes),
      requestHash,
    });
    if (!receipt.dispatchAllowed) throw new Error(receipt.blockingReason ?? 'resource dispatch denied');
    this.leases.set(lease.operationId, lease);
    return { operationId: lease.operationId, usage: usageNumber(this.resources.snapshot(this.root).projected) };
  }

  async settle(operationId: string, outcome: {
    bytes: number;
    status: 'completed' | 'denied' | 'failed' | 'cancelled';
    evidenceHash?: string;
    socketAttempted?: boolean;
    byteConfidence?: 'known' | 'unknown';
  }): Promise<void> {
    const lease = this.leases.get(operationId);
    if (!lease) throw new Error('unknown host operation lease');
    if (!Number.isSafeInteger(outcome.bytes) || outcome.bytes < 0) throw new Error('invalid settled byte count');
    if (outcome.byteConfidence !== undefined && outcome.byteConfidence !== 'known' && outcome.byteConfidence !== 'unknown') {
      throw new Error('invalid settled byte confidence');
    }
    const preSend = outcome.socketAttempted === false;
    const remoteUnproven = outcome.socketAttempted === undefined || outcome.byteConfidence === undefined;
    // Only an explicit false proves that no socket occurred. Legacy omissions
    // fail closed: they cannot become known zero-byte/no-remote-effect actuals.
    const byteConfidence = preSend ? 'known'
      : outcome.socketAttempted === true ? outcome.byteConfidence ?? 'unknown' : 'unknown';
    const settledOutcome = preSend ? { ...outcome, bytes: 0, byteConfidence: 'known' as const } : { ...outcome, byteConfidence };
    const actual: ResourceUsage = {
      ...zeroUsage(),
      requests: preSend ? 0n : 1n,
      bytes: BigInt(settledOutcome.bytes),
      costConfidence: 'known',
      byteConfidence: settledOutcome.byteConfidence,
    };
    const evidenceHash = outcome.evidenceHash ?? this.options.evidenceHash?.(operationId, settledOutcome) ??
      sha256(canonicalJson({
        operationId, status: settledOutcome.status, bytes: settledOutcome.bytes, byteConfidence: settledOutcome.byteConfidence,
      }));
    this.resources.settle(lease, {
      actual,
      evidenceHash,
      remoteOutcome: preSend ? 'none' : remoteUnproven ? 'unknown' : outcome.status === 'completed' ? 'completed' : 'unknown',
    });
    // Keep the lease for idempotent late/duplicate settlement. The durable
    // ledger, not this map, is authoritative after a restart.
  }

  usage(): { requests: number; bytes: number } {
    return usageNumber(this.resources.snapshot(this.root).projected);
  }

  get cancellationLinearizationPoint(): number | undefined {
    return this.resources.snapshot(this.root).cancellation?.cancelledAt;
  }

  snapshot() {
    return this.resources.snapshot(this.root);
  }
}

/** Adapt the sealed custody store to the identity session resolver interface. */
export class SecretStoreCredentialResolver implements BlackboxCredentialResolver {
  constructor(private readonly store: BlackboxSecretStore) {}

  async resolve(handle: string, binding: CredentialBinding): Promise<Buffer> {
    // Method and exact body digest are mandatory for this custody namespace.
    // Older broker drafts that omit them fail explicitly rather than weakening
    // the handle's origin/method/body binding.
    if (!binding.method || !binding.bodySha256) {
      throw new Error('credential resolution requires exact method and bodySha256 binding');
    }
    const secretBinding: SecretBinding = {
      runId: binding.runId,
      policyGeneration: binding.policyGeneration,
      policyDigest: binding.policyDigest,
      role: binding.role,
      identity: binding.identityHandle,
      origin: binding.origin,
      method: binding.method,
      bodySha256: binding.bodySha256,
      ...(binding.templateId !== undefined ? { templateId: binding.templateId } : {}),
    };
    return this.store.createBrokerResolver().resolveForAuthorizedSend(handle, secretBinding);
  }
}

/** Build a resolver from an already provisioned host custody store. */
export function credentialResolverForStore(store: BlackboxSecretStore): BlackboxCredentialResolver {
  return new SecretStoreCredentialResolver(store);
}

/** Hash only non-secret request metadata for resource idempotency. */
export function blackboxRequestHash(input: Pick<BlackboxHttpInput, 'templateId' | 'identityHandle'> & { bytes: number }): string {
  return sha256(canonicalJson(input));
}

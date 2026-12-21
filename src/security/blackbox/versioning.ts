import { BLACKBOX_VERSION, LEGACY_VERSION } from './contract.js';

export type NegotiatedVersion = typeof BLACKBOX_VERSION | typeof LEGACY_VERSION;
export type VersionNegotiation =
  | { ok: true; version: NegotiatedVersion; explicit: boolean }
  | { ok: false; code: 'unknown_version' | 'ambiguous_version'; reason: string };

/**
 * Version negotiation is deliberately separate from orchestration. Versionless
 * legacy calls remain legacy-v1 forever; enabling blackbox-v1 must not reinterpret
 * them. Unknown or ambiguous versions fail closed rather than selecting a mode.
 */
export function negotiateVersion(value: unknown): VersionNegotiation {
  // Only an absent field is versionless legacy. Null, empty strings, and
  // non-string values are supplied but ambiguous input and must fail closed.
  if (value === undefined) return { ok: true, version: LEGACY_VERSION, explicit: false };
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, code: 'ambiguous_version', reason: 'version must be a non-empty string' };
  // Exact version negotiation: whitespace-padded values are ambiguous, not
  // silently normalized into a different dispatch mode.
  if (value === LEGACY_VERSION) return { ok: true, version: LEGACY_VERSION, explicit: true };
  if (value === BLACKBOX_VERSION) return { ok: true, version: BLACKBOX_VERSION, explicit: true };
  const normalized = value.trim();
  if (normalized.toLowerCase() === 'legacy' || normalized.toLowerCase() === 'blackbox' ||
      normalized === LEGACY_VERSION || normalized === BLACKBOX_VERSION) {
    return { ok: false, code: 'ambiguous_version', reason: 'use the exact unpadded version string' };
  }
  // Do not reflect caller-controlled version text into logs, tool results, or
  // provider-visible errors; it can contain sensitive engagement material.
  return { ok: false, code: 'unknown_version', reason: 'unsupported conductor version' };
}

export function assertBlackboxVersion(value: unknown): typeof BLACKBOX_VERSION {
  const negotiated = negotiateVersion(value);
  if (!negotiated.ok || negotiated.version !== BLACKBOX_VERSION || !negotiated.explicit) {
    throw new Error(negotiated.ok ? 'blackbox-v1 must be selected explicitly' : negotiated.reason);
  }
  return BLACKBOX_VERSION;
}

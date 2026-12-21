import { z } from 'zod';
import { sha256, type EvidenceReceipt } from './contract.js';
import { canonicalizeUrl } from './policy.js';

export const BLACKBOX_DENIAL_CODES = [
  'denied', 'invalid_input', 'capability_denied', 'role_binding_denied', 'tool_denied',
  'invalid_role', 'delegation_denied', 'evidence_binding_denied', 'evidence_failed',
  'template_denied', 'identity_template_denied', 'identity_origin_denied',
  'identity_session_denied', 'request_override_denied', 'credential_override_denied',
  'resource_usage_failed', 'resource_reserve_failed', 'resource_protocol_failed',
  'resource_settle_failed', 'resource_fault', 'cancelled', 'transport_failed',
  'response_read_failed', 'response_limit', 'internal_error', 'request_limit',
  'byte_limit', 'target_denied', 'target_excluded', 'method_denied', 'invalid_url',
  'invalid_redirect', 'https_downgrade_denied', 'credentialed_cross_origin',
  'cross_origin_credentials_denied', 'state_changing_redirect_denied',
  'non_replayable_redirect', 'redirect_not_followed', 'redirect_limit',
  'dry_run_denied', 'projection_failed', 'invalid_policy', 'excluded_target',
  'redirects_disabled', 'unsupported_redirect', 'https_downgrade',
  'ambiguous_remote_effects', 'response_read_failed',
] as const;

export const denialProjectionSchema = z.object({
  schema: z.literal('blackbox.denial.v1'),
  code: z.enum(BLACKBOX_DENIAL_CODES),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  origin: z.string().url(),
  pathSha256: z.string().regex(/^[a-f0-9]{64}$/),
  querySha256: z.string().regex(/^[a-f0-9]{64}$/),
  survivingSideEffects: z.array(z.enum(['unknown_remote_effects', 'response_received'])).max(2),
}).strict();
export type BlackboxDenialProjection = z.infer<typeof denialProjectionSchema>;

export interface DenialProjectionInput {
  receipt?: EvidenceReceipt;
  finalUrl: string;
  finalMethod: EvidenceReceipt['method'];
  denial?: { code: string; reason: string };
  survivingSideEffects: readonly string[];
}

const RESPONSE_EFFECTS_TEXT = 'A remote response was received; remote side effects cannot be excluded.';
const codes = new Set<string>(BLACKBOX_DENIAL_CODES);

/** Unknown adapter strings never become model-facing codes. */
export function publicDenialCode(value: string | undefined): BlackboxDenialProjection['code'] {
  return value && codes.has(value) ? value as BlackboxDenialProjection['code'] : 'denied';
}

/** Fixed outcome flags only; arbitrary host error text is never copied. */
export function publicSideEffects(values: readonly string[]): Array<'unknown_remote_effects' | 'response_received'> {
  const projected = new Set<'unknown_remote_effects' | 'response_received'>();
  for (const value of values) {
    if (value === RESPONSE_EFFECTS_TEXT) {
      // Delivery is known; the absence of other remote effects is not.
      projected.add('response_received');
      projected.add('unknown_remote_effects');
    } else {
      projected.add('unknown_remote_effects');
    }
  }
  return [...projected];
}

export function denialUrlFields(value: string): Pick<BlackboxDenialProjection, 'origin' | 'pathSha256' | 'querySha256'> {
  const url = new URL(canonicalizeUrl(value));
  if (url.username || url.password) throw new Error('userinfo is not projectable');
  return { origin: url.origin, pathSha256: sha256(url.pathname), querySha256: sha256(url.search) };
}

/** Build and validate a denial without ever treating status 0 as an HTTP response. */
export function projectBlackboxDenial(input: DenialProjectionInput): BlackboxDenialProjection {
  if (input.receipt && input.receipt.kind !== 'denial') {
    throw new Error('denial projection requires a host-minted denial receipt');
  }
  if (input.receipt && input.receipt.status !== 0) {
    throw new Error('denial receipt must not contain an HTTP response status');
  }
  const receipt = input.receipt;
  if (receipt) {
    if (input.finalMethod !== receipt.method ||
        canonicalizeUrl(input.finalUrl) !== canonicalizeUrl(receipt.url)) {
      throw new Error('denial data does not match its signed receipt');
    }
    if (input.denial && publicDenialCode(input.denial.code) !== publicDenialCode(receipt.denialCode)) {
      throw new Error('denial code does not match its signed receipt');
    }
  }
  return denialProjectionSchema.parse({
    schema: 'blackbox.denial.v1',
    code: publicDenialCode(input.denial?.code ?? receipt?.denialCode),
    method: receipt?.method ?? input.finalMethod,
    ...denialUrlFields(receipt?.url ?? input.finalUrl),
    survivingSideEffects: publicSideEffects(input.survivingSideEffects),
  });
}

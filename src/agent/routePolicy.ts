import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CostConfidence } from './resourceUsage.js';

const metadataText = z.string().trim().min(1).max(256).regex(/^[^\r\n\u0000]+$/);

/** Metadata-only policy. There is deliberately no prompt, task body, URL, or route executor. */
export const routePolicySchema = z.object({
  taskCategory: metadataText,
  coupling: z.enum(['isolated', 'loosely-coupled', 'tightly-coupled']),
  acceptanceRisk: z.enum(['low', 'medium', 'high']),
  provider: metadataText,
  model: metadataText,
  fingerprint: metadataText.optional(),
  endpointTrust: z.enum(['local', 'operator-approved', 'untrusted', 'unknown']),
  workspaceSensitivity: z.enum(['public', 'internal', 'sensitive', 'restricted', 'unknown']),
  priceConfidence: z.enum(['known', 'partial', 'unknown']),
  execution: z.literal('explicit-only'),
  classification: z.literal('local-metadata-only'),
}).strict();

export type RoutePolicy = z.infer<typeof routePolicySchema>;
export type RoutePriceConfidence = CostConfidence;

export function parseRoutePolicy(input: unknown): RoutePolicy {
  return routePolicySchema.parse(input);
}

export function fingerprintRoutePolicy(policy: RoutePolicy): string {
  const canonical = routePolicySchema.parse(policy);
  return 'route-v1:' + createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Render locally before any explicit route request. No task content is accepted by this API. */
export function formatRouteDisclosure(policy: RoutePolicy): string {
  return [
    'Explicit route disclosure (no automatic routing):',
    `  task: ${policy.taskCategory}; coupling: ${policy.coupling}; acceptance risk: ${policy.acceptanceRisk}`,
    `  provider/model: ${policy.provider}/${policy.model}${policy.fingerprint ? `; fingerprint: ${policy.fingerprint}` : ''}`,
    `  endpoint trust: ${policy.endpointTrust}; workspace sensitivity: ${policy.workspaceSensitivity}`,
    `  configured-price confidence: ${policy.priceConfidence}`,
    '  No task content was sent to another endpoint for classification.',
    '  No route has been executed; explicit operator confirmation is still required.',
  ].join('\n');
}

export interface RouteDisclosureReceipt {
  policyFingerprint: string;
  disclosureHash: string;
  surface: 'tui' | 'repl' | 'web';
  shownAt: string;
}

const routeDisclosureReceiptSchema = z.object({
  policyFingerprint: z.string().min(1),
  disclosureHash: z.string().min(1),
  surface: z.enum(['tui', 'repl', 'web']),
  shownAt: z.string().datetime(),
}).strict();

/** UI-only constructor: call after formatRouteDisclosure has actually been displayed. */
export function createRouteDisclosureReceipt(
  policy: RoutePolicy,
  surface: RouteDisclosureReceipt['surface'],
  shownAt = new Date().toISOString(),
): RouteDisclosureReceipt {
  const disclosure = formatRouteDisclosure(policy);
  return {
    policyFingerprint: fingerprintRoutePolicy(policy),
    disclosureHash: createHash('sha256').update(disclosure).digest('hex'),
    surface,
    shownAt,
  };
}

export interface ExplicitRouteRequest {
  policy: RoutePolicy;
  disclosure: RouteDisclosureReceipt;
  operatorConfirmed: true;
}

/** Data validation only. This function does not select a provider, mutate config, or send content. */
export function createExplicitRouteRequest(
  policy: RoutePolicy,
  disclosure: RouteDisclosureReceipt | undefined,
  operatorConfirmed: boolean,
): ExplicitRouteRequest {
  if (!disclosure) throw new Error('A user-visible route disclosure receipt is required');
  const receipt = routeDisclosureReceiptSchema.parse(disclosure);
  if (!operatorConfirmed) throw new Error('Explicit operator confirmation is required');
  if (receipt.policyFingerprint !== fingerprintRoutePolicy(policy)) {
    throw new Error('Route disclosure does not match this policy');
  }
  const expectedDisclosureHash = createHash('sha256').update(formatRouteDisclosure(policy)).digest('hex');
  if (receipt.disclosureHash !== expectedDisclosureHash) throw new Error('Route disclosure hash does not match the displayed policy');
  return { policy, disclosure: receipt, operatorConfirmed: true };
}

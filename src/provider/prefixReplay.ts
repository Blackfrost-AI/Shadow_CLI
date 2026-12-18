import { createHash } from 'node:crypto';
import type { CompletionRequest } from './provider.js';
import { buildAnthropicBody } from './anthropic.js';
import { buildOpenAIBody } from './openai.js';
import { buildResponsesBody } from './responses.js';

export type PrefixProvider = 'anthropic' | 'openai' | 'responses';
export type PrefixComponent =
  | 'stableSystemProjection'
  | 'toolSchemaProjection'
  | 'conversationHistory'
  | 'volatileRequestSuffix';
export interface PrefixDigest {
  component: PrefixComponent;
  sha256: string;
  bytes: number;
}
export interface PrefixReplayReceipt {
  provider: PrefixProvider;
  registryRevision?: number;
  components: PrefixDigest[];
  bodySha256: string;
  bodyBytes: number;
  /** Runtime security is re-evaluated at dispatch; it is never a stable replay component. */
  runtimeSecurityState: 'live';
}
export type PrefixBuilderOptions = Parameters<typeof buildOpenAIBody>[3] & {
  chatgptPlan?: boolean;
};

function digest(component: PrefixComponent, value: unknown): PrefixDigest {
  const serialized = JSON.stringify(value ?? null);
  return {
    component,
    bytes: Buffer.byteLength(serialized),
    sha256: createHash('sha256').update(serialized).digest('hex'),
  };
}

/** Build the actual provider body, retaining only deterministic hashes and byte sizes. */
export function replayPrefix(
  request: CompletionRequest,
  provider: PrefixProvider,
  options: {
    registryRevision?: number;
    stream?: boolean;
    builderOptions?: PrefixBuilderOptions;
  } = {},
): PrefixReplayReceipt {
  const stream = options.stream ?? true;
  const opts = options.builderOptions ?? {};
  let body: Record<string, unknown>;
  let system: unknown;
  let tools: unknown;
  if (provider === 'anthropic') {
    body = buildAnthropicBody(request, request.model, stream, opts);
    system = body.system;
    tools = body.tools;
  } else if (provider === 'openai') {
    body = buildOpenAIBody(request, request.model, stream, opts);
    const messages = body.messages as Array<Record<string, unknown>>;
    system = messages[0];
    tools = body.tools;
  } else {
    body = buildResponsesBody(request, request.model, stream, opts);
    system = body.instructions;
    tools = body.tools;
  }
  const suffix = request.systemVolatileSuffix;
  // Providers append volatile text to their message/input field. Compare a body built without it
  // so persisted-history bytes remain distinguishable from the request-only suffix.
  const persistedBody =
    provider === 'anthropic'
      ? buildAnthropicBody(
          { ...request, systemVolatileSuffix: undefined },
          request.model,
          stream,
          opts,
        )
      : provider === 'openai'
        ? buildOpenAIBody(
            { ...request, systemVolatileSuffix: undefined },
            request.model,
            stream,
            opts,
          )
        : buildResponsesBody(
            { ...request, systemVolatileSuffix: undefined },
            request.model,
            stream,
            opts,
          );
  const persistedHistory =
    provider === 'anthropic'
      ? persistedBody.messages
      : provider === 'openai'
        ? (persistedBody.messages as unknown[]).slice(1)
        : persistedBody.input;
  const components = [
    digest('stableSystemProjection', system),
    digest('toolSchemaProjection', tools),
    digest('conversationHistory', persistedHistory),
    digest('volatileRequestSuffix', suffix),
  ];
  return {
    provider,
    ...(options.registryRevision !== undefined
      ? { registryRevision: options.registryRevision }
      : {}),
    components,
    bodySha256: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
    bodyBytes: Buffer.byteLength(JSON.stringify(body)),
    runtimeSecurityState: 'live',
  };
}

/** First changed component, in provider prefix order; suffix changes do not invalidate the prefix. */
export function firstPrefixDifference(
  before: PrefixReplayReceipt,
  after: PrefixReplayReceipt,
): PrefixComponent | undefined {
  if (before.provider !== after.provider) return undefined;
  // A volatile suffix change is not a stable-prefix mutation.
  return before.components
    .filter((part) => part.component !== 'volatileRequestSuffix')
    .find((part) => {
      const next = after.components.find((candidate) => candidate.component === part.component);
      return next?.sha256 !== part.sha256;
    })?.component;
}

/**
 * Non-streaming response parsers — map a complete JSON message/completion into
 * the same ProviderEvent sequence the SSE parsers emit, so streamWithRetry can
 * fall back without the agent loop knowing which transport was used.
 */
import type { ModelCapabilities } from '../config.js';
import type { ProviderEvent, StopReason } from './provider.js';
import { parseToolArgs } from './toolJson.js';
import { ThinkingSplitter } from '../util/thinkingTags.js';

// Kept local to avoid a provider adapter ↔ fallback-parser module cycle. This mirrors the inline-
// thinking predicate in openai.ts; model-aware tests pin both streaming and non-stream behavior.
function nonStreamEmitsInlineThinking(model: string): boolean {
  const qwenReasoner = /\bqwq\b/i.test(model) || /qwen[\w.-]*think/i.test(model);
  const deepSeekReasoner = /deepseek[-_ ]?r(?:1|easoner)/i.test(model) || /(^|[-_/])r1[-_]?(distill|0528)/i.test(model);
  return deepSeekReasoner || qwenReasoner || /minimax|glm|yi-|internlm|skywork/i.test(model);
}

interface AntContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string; // redacted_thinking payload
  id?: string;
  name?: string;
  input?: unknown;
}

interface AntMessage {
  content?: AntContentBlock[];
  stop_reason?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  error?: { type?: string; message?: string };
}

interface OAICompletion {
  error?: { message?: string; code?: string | number; type?: string };
  choices?: {
    message?: {
      content?: string | null;
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: {
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
        extra_content?: { google?: { thought_signature?: string } };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

/** Parse a complete Anthropic Messages API JSON body into ProviderEvents. */
export function* eventsFromAnthropicMessage(msg: unknown): Generator<ProviderEvent> {
  const m = msg as AntMessage;
  if (m.error) {
    const code = m.error.type ?? 'api_error';
    const recoverable = code === 'overloaded_error' || code === 'api_error';
    yield { type: 'error', recoverable, code, message: m.error.message ?? 'api error' };
    return;
  }

  let stopReason: StopReason = m.stop_reason ? mapAnthropicStop(m.stop_reason) : 'end_turn';
  let sawToolUse = false;

  for (const block of m.content ?? []) {
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text) {
          yield { type: 'text', delta: block.text };
        }
        break;
      case 'thinking': {
        const thinking = block.thinking ?? '';
        const signature = block.signature ?? '';
        if (thinking) yield { type: 'thinking', delta: thinking };
        if (thinking || signature) yield { type: 'thinking_block', thinking, signature };
        break;
      }
      case 'redacted_thinking': {
        const data = block.data ?? '';
        if (data) yield { type: 'redacted_thinking_block', data };
        break;
      }
      case 'tool_use': {
        sawToolUse = true;
        if (!m.stop_reason) break;
        const name = block.name ?? '';
        const id = block.id ?? '';
        const raw = block.input;
        const args =
          raw === undefined || raw === null
            ? '{}'
            : typeof raw === 'string'
              ? raw
              : JSON.stringify(raw);
        const parsed = parseToolArgs(args);
        if (parsed.ok) {
          yield { type: 'tool_call', call: { id, name, input: parsed.value } };
        } else {
          yield {
            type: 'error',
            recoverable: true,
            code: 'bad_tool_json',
            message: `tool "${name}" ${parsed.error}`,
          };
        }
        break;
      }
      default:
        break;
    }
  }

  const u = m.usage;
  const inputTokens = typeof u?.input_tokens === 'number' ? u.input_tokens : 0;
  const outputTokens = typeof u?.output_tokens === 'number' ? u.output_tokens : 0;
  const cacheReadTokens = typeof u?.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
  const cacheWriteTokens =
    typeof u?.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;

  if (sawToolUse && !m.stop_reason) {
    yield { type: 'error', recoverable: true, code: 'stream_incomplete', message: 'Anthropic tool response has no stop_reason.' };
  } else if (sawToolUse && stopReason === 'end_turn') stopReason = 'tool_use';

  yield { type: 'usage', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  yield { type: 'done', stopReason };
}

/** Parse a complete OpenAI Chat Completions JSON body into ProviderEvents. */
export function* eventsFromOpenAICompletion(
  obj: unknown,
  model = '',
  preserveQwenReasoning = false,
  capabilities?: ModelCapabilities,
): Generator<ProviderEvent> {
  const o = obj as OAICompletion;

  if (o.error) {
    const message = o.error.message ?? 'provider returned an error';
    const code = o.error.code ?? o.error.type ?? 'provider_error';
    yield { type: 'error', recoverable: true, code: String(code), message: String(message) };
    return;
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let reasoningTokens: number | undefined;
  // Match the SSE path, including explicit capability overrides.
  const splitInline = capabilities?.reasoning !== undefined
    ? capabilities.reasoning !== 'hidden'
    : model === '' || nonStreamEmitsInlineThinking(model);
  const splitter = new ThinkingSplitter();

  if (o.usage) {
    const cached = o.usage.prompt_tokens_details?.cached_tokens ?? 0;
    cacheReadTokens = cached;
    if (typeof o.usage.prompt_tokens === 'number') inputTokens = Math.max(0, o.usage.prompt_tokens - cached);
    if (typeof o.usage.completion_tokens === 'number') outputTokens = o.usage.completion_tokens;
    const reasoning = o.usage.completion_tokens_details?.reasoning_tokens;
    if (typeof reasoning === 'number' && Number.isFinite(reasoning)) reasoningTokens = Math.max(0, reasoning);
  }

  const choice = o.choices?.[0];
  const message = choice?.message;
  let stopReason = choice?.finish_reason ? mapOpenAIFinish(choice.finish_reason) : 'end_turn';
  const toolCalls = message?.tool_calls ?? [];
  if (message) {
    const reasoningField =
      typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0
        ? 'reasoning_content'
        : typeof message.reasoning === 'string' && message.reasoning.length > 0
          ? 'reasoning'
          : typeof message.reasoning_content === 'string'
            ? 'reasoning_content'
            : typeof message.reasoning === 'string'
              ? 'reasoning'
              : undefined;
    const reasoning = reasoningField ? message[reasoningField] : undefined;
    if (typeof reasoning === 'string' && reasoning) {
      yield { type: 'thinking', delta: reasoning };
      if (preserveQwenReasoning) yield { type: 'reasoning_block', text: reasoning, field: reasoningField! };
    }

    if (typeof message.content === 'string' && message.content) {
      const structuredReasoning =
        capabilities?.reasoning !== 'interleaved' &&
        capabilities?.reasoning !== 'inline' &&
        (reasoningField !== undefined || message.reasoning_content === null || message.reasoning === null);
      if (!splitInline || structuredReasoning) {
        yield { type: 'text', delta: message.content };
      } else {
        for (const span of splitter.push(message.content)) {
          yield span.kind === 'thinking' ? { type: 'thinking', delta: span.text } : { type: 'text', delta: span.text };
        }
      }
    }

    let idx = 0;
    const usedIds = new Set<string>();
    if (toolCalls.length > 0 && !choice?.finish_reason) {
      yield { type: 'error', recoverable: true, code: 'stream_incomplete', message: 'Chat tool response has no finish_reason.' };
    }
    for (const tc of choice?.finish_reason ? toolCalls : []) {
      const name = tc.function?.name ?? '';
      const rawArgs = tc.function?.arguments as unknown;
      // Several compatible endpoints (Ollama among them) send arguments as an already-decoded
      // OBJECT, not the JSON string the OpenAI wire specifies. Passing that straight to
      // parseToolArgs threw on `raw.trim()` — an unhandled TypeError in the middle of a turn. The
      // SSE parser serializes the same shape; do it here too so both wires agree.
      const args =
        typeof rawArgs === 'string' ? rawArgs : rawArgs == null ? '' : JSON.stringify(rawArgs);
      if (!name && !args) continue;
      let id = tc.id || `call_${idx}`;
      let suffix = usedIds.size;
      while (usedIds.has(id)) id = `call_${idx}_${suffix++}`;
      usedIds.add(id);
      const sig = tc.extra_content?.google?.thought_signature;
      // A call with args but NO name must not be emitted as `name: ''` — that becomes
      // `unknown tool: ` downstream and burns a round trip. The SSE parser reports the identical
      // case as a recoverable `nameless_tool_call`, which is what its comment claims parity with.
      if (!name) {
        yield {
          type: 'error',
          recoverable: true,
          code: 'nameless_tool_call',
          message: 'tool call returned without a name (endpoint omitted the function name) — resend the call',
        };
        idx++;
        continue;
      }
      const parsed = parseToolArgs(args);
      if (parsed.ok) {
        yield {
          type: 'tool_call',
          call: { id, name, input: parsed.value, ...(typeof sig === 'string' && sig ? { signature: sig } : {}) },
        };
      } else {
        yield {
          type: 'error',
          recoverable: true,
          code: 'bad_tool_json',
          message: `tool "${name}" ${parsed.error}`,
        };
      }
      idx++;
    }

    // Some compatible servers pair calls with "stop". Only infer tool use for normal completion.
    // An explicit cap or refusal must survive even when a valid call precedes a truncated one.
    if (choice?.finish_reason && toolCalls.length > 0 && stopReason === 'end_turn') stopReason = 'tool_use';
  }

  if (splitInline) {
    for (const span of splitter.flush()) {
      yield span.kind === 'thinking' ? { type: 'thinking', delta: span.text } : { type: 'text', delta: span.text };
    }
  }

  yield { type: 'usage', inputTokens, outputTokens, cacheReadTokens, ...(reasoningTokens !== undefined ? { reasoningTokens } : {}) };
  yield { type: 'done', stopReason };
}

export function mapAnthropicStop(reason: string): StopReason {
  switch (reason) {
    case 'tool_use':
      return 'tool_use';
    case 'length':
    case 'max_tokens':
      return 'max_tokens';
    case 'pause_turn':
      return 'pause_turn';
    case 'refusal':
      return 'refusal';
    case 'end_turn':
    case 'stop_sequence':
    default:
      return 'end_turn';
  }
}

export function mapOpenAIFinish(reason: string): StopReason {
  switch (reason) {
    case 'tool_calls':
      return 'tool_use';
    case 'length':
    case 'max_tokens':
    case 'max_output_tokens':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case 'stop':
    default:
      return 'end_turn';
  }
}

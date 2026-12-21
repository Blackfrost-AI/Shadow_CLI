import {
  BLACKBOX_VERSION,
  stageEnvelopeSchema,
  thinkerPayloadSchema,
  workerPayloadSchema,
  verifierPayloadSchema,
} from './contract.js';
import type { StageEnvelope } from './contract.js';
import { isBlackboxRole } from './roles.js';
import type { BlackboxRole } from './roles.js';

const OPEN = '<blackbox-stage>';
const CLOSE = '</blackbox-stage>';
const MARKER_PREFIX = /<\/?blackbox-stage(?:\s|>)/g;
const MARKER_IN_PAYLOAD = /<\/?blackbox-stage(?:\s|>)/;
const MAX_STAGE_CHARACTERS = 131072;

export type ThinkerStagePayload = ReturnType<typeof thinkerPayloadSchema.parse>;
export type WorkerStagePayload = ReturnType<typeof workerPayloadSchema.parse>;
export type VerifierStagePayload = ReturnType<typeof verifierPayloadSchema.parse>;

export interface BlackboxStageBinding {
  readonly runId: string;
  readonly role: BlackboxRole;
  readonly sequence: number;
  readonly version?: string;
}

export type ParsedBlackboxStage =
  | { readonly version: typeof BLACKBOX_VERSION; readonly runId: string; readonly role: 'thinker'; readonly sequence: number; readonly payload: ThinkerStagePayload }
  | { readonly version: typeof BLACKBOX_VERSION; readonly runId: string; readonly role: 'worker'; readonly sequence: number; readonly payload: WorkerStagePayload }
  | { readonly version: typeof BLACKBOX_VERSION; readonly runId: string; readonly role: 'verifier'; readonly sequence: number; readonly payload: VerifierStagePayload };

export type BlackboxStageErrorCode =
  | 'invalid_input'
  | 'stage_too_large'
  | 'envelope_required'
  | 'multiple_stages'
  | 'marker_collision'
  | 'invalid_json'
  | 'duplicate_json_key'
  | 'invalid_envelope'
  | 'binding_mismatch'
  | 'invalid_payload';

export class BlackboxStageProtocolError extends Error {
  constructor(readonly code: BlackboxStageErrorCode, message: string) {
    super(message);
    this.name = 'BlackboxStageProtocolError';
  }
}

function fail(code: BlackboxStageErrorCode, message: string): never {
  throw new BlackboxStageProtocolError(code, message);
}

/**
 * JSON.parse silently keeps the last duplicate key.  This lexical pass tracks
 * each object independently and compares decoded keys, so "a" and "\u0061"
 * cannot smuggle duplicate authority fields past the schema parser.
 */
function assertNoDuplicateJsonKeys(json: string): void {
  interface ObjectFrame { readonly kind: 'object'; readonly keys: Set<string>; expectingKey: boolean }
  interface ArrayFrame { readonly kind: 'array' }
  const stack: Array<ObjectFrame | ArrayFrame> = [];

  for (let index = 0; index < json.length;) {
    const character = json[index];
    if (character === '"') {
      const start = index++;
      let escaped = false;
      while (index < json.length) {
        const current = json[index++];
        if (escaped) {
          escaped = false;
        } else if (current === '\\') {
          escaped = true;
        } else if (current === '"') {
          break;
        }
      }
      const raw = json.slice(start, index);
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw) as unknown;
      } catch {
        // JSON.parse below reports the authoritative syntax error.
        continue;
      }
      const frame = stack.at(-1);
      if (frame?.kind === 'object' && frame.expectingKey && typeof decoded === 'string') {
        if (frame.keys.has(decoded)) fail('duplicate_json_key', `Duplicate JSON key: ${decoded}`);
        frame.keys.add(decoded);
        frame.expectingKey = false;
      }
      continue;
    }
    if (character === '{') {
      stack.push({ kind: 'object', keys: new Set<string>(), expectingKey: true });
    } else if (character === '[') {
      stack.push({ kind: 'array' });
    } else if (character === '}' || character === ']') {
      stack.pop();
    } else if (character === ',' && stack.at(-1)?.kind === 'object') {
      const frame = stack.at(-1) as ObjectFrame;
      frame.expectingKey = true;
    }
    index++;
  }
}

function extractPayload(text: string): string {
  if (typeof text !== 'string' || text.length === 0) fail('invalid_input', 'Stage output must be a non-empty string.');
  if (text.length > MAX_STAGE_CHARACTERS) fail('stage_too_large', 'Stage output exceeds the protocol size limit.');
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) {
    fail('envelope_required', 'Output must contain exactly one bare <blackbox-stage> envelope and no surrounding text.');
  }
  const markers = text.match(MARKER_PREFIX) ?? [];
  if (markers.length > 2) fail('multiple_stages', 'Multiple or nested stage markers are forbidden.');
  const payload = text.slice(OPEN.length, -CLOSE.length);
  // Marker-like text inside a JSON string is data, but accepting it makes
  // nested/collision-safe upstream projection ambiguous.  Fail closed instead.
  if (MARKER_IN_PAYLOAD.test(payload)) fail('marker_collision', 'Stage markers are forbidden inside the payload.');
  if (payload.includes(OPEN) || payload.includes(CLOSE) || payload.includes('<blackbox-stage') || payload.includes('</blackbox-stage')) {
    fail('marker_collision', 'Stage marker collision in payload.');
  }
  return payload;
}

/**
 * Parse exactly one un-fenced envelope, validate its schema and host binding,
 * then validate the payload against the schema for the bound role.
 * Any leading/trailing whitespace or text is rejected.
 */
export function parseBlackboxStage(text: string, binding: BlackboxStageBinding): ParsedBlackboxStage {
  const payloadText = extractPayload(text);
  if (!isBlackboxRole(binding.role)) fail('binding_mismatch', 'The expected role is not canonical.');
  assertNoDuplicateJsonKeys(payloadText);

  let json: unknown;
  try {
    json = JSON.parse(payloadText) as unknown;
  } catch {
    return fail('invalid_json', 'The stage payload is not valid JSON.');
  }
  const envelopeResult = stageEnvelopeSchema.safeParse(json);
  if (!envelopeResult.success) fail('invalid_envelope', 'The stage envelope does not match blackbox-v1.');
  const envelope: StageEnvelope = envelopeResult.data;
  const expectedVersion = binding.version ?? BLACKBOX_VERSION;
  if (
    envelope.version !== expectedVersion
    || envelope.runId !== binding.runId
    || envelope.role !== binding.role
    || envelope.sequence !== binding.sequence
  ) {
    fail('binding_mismatch', 'The stage envelope does not match the host-issued run, role, sequence, and version binding.');
  }

  switch (envelope.role) {
    case 'thinker': {
      const parsed = thinkerPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) fail('invalid_payload', 'Invalid thinker stage payload.');
      return { version: BLACKBOX_VERSION, runId: envelope.runId, role: 'thinker', sequence: envelope.sequence, payload: parsed.data };
    }
    case 'worker': {
      const parsed = workerPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) fail('invalid_payload', 'Invalid worker stage payload.');
      return { version: BLACKBOX_VERSION, runId: envelope.runId, role: 'worker', sequence: envelope.sequence, payload: parsed.data };
    }
    case 'verifier': {
      const parsed = verifierPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) fail('invalid_payload', 'Invalid verifier stage payload.');
      return { version: BLACKBOX_VERSION, runId: envelope.runId, role: 'verifier', sequence: envelope.sequence, payload: parsed.data };
    }
  }
}

export type StageParseResult =
  | { readonly ok: true; readonly stage: ParsedBlackboxStage }
  | { readonly ok: false; readonly code: BlackboxStageErrorCode; readonly reason: string };

/** Non-throwing adapter for loop boundaries; all failures remain closed. */
export function tryParseBlackboxStage(text: string, binding: BlackboxStageBinding): StageParseResult {
  try {
    return { ok: true, stage: parseBlackboxStage(text, binding) };
  } catch (error) {
    if (error instanceof BlackboxStageProtocolError) return { ok: false, code: error.code, reason: error.message };
    return { ok: false, code: 'invalid_input', reason: 'Stage parsing failed closed.' };
  }
}

/** Construct the sole accepted wire representation for host-driven tests/adapters. */
export function serializeBlackboxStage(stage: ParsedBlackboxStage): string {
  const envelope = {
    version: stage.version,
    runId: stage.runId,
    role: stage.role,
    sequence: stage.sequence,
    payload: stage.payload,
  };
  return `${OPEN}${JSON.stringify(envelope)}${CLOSE}`;
}

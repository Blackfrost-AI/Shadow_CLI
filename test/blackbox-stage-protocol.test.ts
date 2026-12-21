import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BlackboxStageProtocolError,
  parseBlackboxStage,
  serializeBlackboxStage,
  tryParseBlackboxStage,
} from '../src/security/blackbox/stageProtocol.js';
import type { BlackboxStageBinding, ParsedBlackboxStage } from '../src/security/blackbox/stageProtocol.js';

const runId = `run_${'a'.repeat(32)}`;
const findingId = `finding_${'b'.repeat(32)}`;
const claimId = `claim_${'c'.repeat(32)}`;
const binding: BlackboxStageBinding = { runId, role: 'thinker', sequence: 7, version: 'blackbox-v1' };

function envelope(role: 'thinker' | 'worker' | 'verifier', payload: Record<string, unknown>): string {
  return `<blackbox-stage>${JSON.stringify({ version: 'blackbox-v1', runId, role, sequence: 7, payload })}</blackbox-stage>`;
}

function validStage(role: 'thinker' | 'worker' | 'verifier'): ParsedBlackboxStage {
  if (role === 'thinker') {
    return { version: 'blackbox-v1', runId, role, sequence: 7, payload: { task: 'Review the projected evidence.' } };
  }
  if (role === 'worker') {
    return { version: 'blackbox-v1', runId, role, sequence: 7, payload: { summary: 'Observed a differential.', claimIds: [claimId], openQuestions: [] } };
  }
  return {
    version: 'blackbox-v1', runId, role, sequence: 7,
    payload: { recommendation: 'retest', findingId, comparatorId: 'status', rationale: 'Fresh receipts are required.' },
  };
}

function expectCode(text: string, code: string, expectedBinding: BlackboxStageBinding = binding) {
  assert.throws(
    () => parseBlackboxStage(text, expectedBinding),
    (error: unknown) => error instanceof BlackboxStageProtocolError && error.code === code,
  );
}

test('accepts exactly one valid envelope for each canonical role and validates its payload', () => {
  for (const role of ['thinker', 'worker', 'verifier'] as const) {
    const stage = validStage(role);
    const parsed = parseBlackboxStage(serializeBlackboxStage(stage), { ...binding, role });
    assert.deepEqual(parsed, stage);
  }
  const worker = parseBlackboxStage(envelope('worker', { summary: 'Observed.' }), { ...binding, role: 'worker' });
  assert.equal(worker.role, 'worker');
  if (worker.role === 'worker') {
    assert.deepEqual(worker.payload.claimIds, []);
    assert.deepEqual(worker.payload.openQuestions, []);
  }
});

test('host binding mismatch denies run, role, sequence, and version substitution', () => {
  const text = envelope('thinker', { task: 'Review.' });
  expectCode(text, 'binding_mismatch', { ...binding, runId: `run_${'d'.repeat(32)}` });
  expectCode(text, 'binding_mismatch', { ...binding, role: 'worker' });
  expectCode(text, 'binding_mismatch', { ...binding, sequence: 8 });
  expectCode(text, 'binding_mismatch', { ...binding, version: 'blackbox-v2' });
  expectCode(envelope('thinker', { task: 'Review.' }).replace('"sequence":7', '"sequence":8'), 'binding_mismatch');
});

test('leading, trailing, fenced, multiple, nested, and empty outputs are rejected', () => {
  const valid = envelope('thinker', { task: 'Review.' });
  for (const text of [
    ` ${valid}`,
    `${valid}\n`,
    `prefix${valid}`,
    `${valid}suffix`,
    `\`\`\`json\n${valid}\n\`\`\``,
    `${valid}${valid}`,
    valid.replace('{"version"', '<blackbox-stage>{"version"'),
    '<blackbox-stage></blackbox-stage>',
    '',
  ]) {
    assert.equal(tryParseBlackboxStage(text, binding).ok, false, JSON.stringify(text));
  }
});

test('marker collisions inside strings and marker-like attributes fail closed', () => {
  expectCode(envelope('thinker', { task: 'Review <blackbox-stage> literally' }), 'multiple_stages');
  expectCode(envelope('thinker', { task: 'Review </blackbox-stage> literally' }), 'multiple_stages');
  assert.equal(tryParseBlackboxStage('<blackbox-stage data-x="1">{}</blackbox-stage>', binding).ok, false);
});

test('malformed JSON and non-object envelopes never reach payload acceptance', () => {
  expectCode('<blackbox-stage>{not json}</blackbox-stage>', 'invalid_json');
  expectCode('<blackbox-stage>null</blackbox-stage>', 'invalid_envelope');
  expectCode('<blackbox-stage>[]</blackbox-stage>', 'invalid_envelope');
  expectCode('<blackbox-stage>"text"</blackbox-stage>', 'invalid_envelope');
});

test('strict envelope schema rejects missing, unknown, and incorrectly typed authority fields', () => {
  const valid = { version: 'blackbox-v1', runId, role: 'thinker', sequence: 7, payload: { task: 'Review.' } };
  for (const value of [
    { ...valid, extra: true },
    { ...valid, version: 'legacy-v1' },
    { ...valid, runId: 'run_model-selected' },
    { ...valid, role: 'admin' },
    { ...valid, sequence: -1 },
    { ...valid, sequence: 1.5 },
    { version: valid.version, runId: valid.runId, role: valid.role, sequence: valid.sequence },
  ]) {
    expectCode(`<blackbox-stage>${JSON.stringify(value)}</blackbox-stage>`, 'invalid_envelope');
  }
});

test('role payload schemas reject cross-role confusion, unknown keys, and forged identifiers', () => {
  expectCode(envelope('thinker', { summary: 'Wrong role payload.' }), 'invalid_payload');
  expectCode(envelope('thinker', { task: 'Review.', verificationStatus: 'security_impact_verified' }), 'invalid_payload');
  expectCode(envelope('worker', { summary: '', claimIds: [] }), 'invalid_payload', { ...binding, role: 'worker' });
  expectCode(envelope('worker', { summary: 'Claim.', claimIds: ['claim_model-minted'] }), 'invalid_payload', { ...binding, role: 'worker' });
  expectCode(envelope('verifier', {
    recommendation: 'security_impact_verified', findingId, comparatorId: 'status', rationale: 'Forged status.',
  }), 'invalid_payload', { ...binding, role: 'verifier' });
  expectCode(envelope('verifier', {
    recommendation: 'retest', findingId: 'finding_forged', comparatorId: 'status', rationale: 'Forged id.',
  }), 'invalid_payload', { ...binding, role: 'verifier' });
});

test('duplicate JSON keys are rejected, including escaped-equivalent and nested duplicates', () => {
  const duplicateRun = `<blackbox-stage>{"version":"blackbox-v1","runId":"${runId}","\\u0072unId":"${runId}","role":"thinker","sequence":7,"payload":{"task":"Review."}}</blackbox-stage>`;
  expectCode(duplicateRun, 'duplicate_json_key');
  const duplicatePayload = `<blackbox-stage>{"version":"blackbox-v1","runId":"${runId}","role":"thinker","sequence":7,"payload":{"task":"First","task":"Second"}}</blackbox-stage>`;
  expectCode(duplicatePayload, 'duplicate_json_key');
  const duplicateNested = `<blackbox-stage>{"version":"blackbox-v1","runId":"${runId}","role":"worker","sequence":7,"payload":{"summary":"Ok","claimIds":[],"openQuestions":[],"nested":{"x":1,"x":2}}}</blackbox-stage>`;
  expectCode(duplicateNested, 'duplicate_json_key');
});

test('non-throwing adapter returns structured denial and oversized input fails before JSON parsing', () => {
  const result = tryParseBlackboxStage('not a stage', binding);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'envelope_required');
  expectCode(`<blackbox-stage>${' '.repeat(131072)}</blackbox-stage>`, 'stage_too_large');
});

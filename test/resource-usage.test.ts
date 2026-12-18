import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateResourceRecords,
  outputCapClassification,
  type RequestResourceRecord,
} from '../src/agent/resourceUsage.js';
import { openAIOutputCapDiagnostic } from '../src/provider/openai.js';
import { outputCapFromBody } from '../src/provider/stream.js';
import { OpenAIStreamDiagnostics } from '../src/provider/streamDiagnostics.js';
import { eventsFromOpenAICompletion } from '../src/provider/nonStream.js';
import type { CompletionRequest } from '../src/provider/provider.js';

function record(patch: Partial<RequestResourceRecord> = {}): RequestResourceRecord {
  return {
    logicalTurnId: 'turn_1',
    requestAttemptId: 'turn_1_provider_1',
    purpose: 'main',
    attemptNumber: 1,
    provider: 'openai',
    model: 'test-model',
    wallMs: 10,
    costConfidence: 'unknown',
    coverage: 'complete',
    ...patch,
  };
}

function request(maxOutputTokens = 65_536): CompletionRequest {
  return { model: 'test-model', system: '', messages: [], tools: [], maxOutputTokens };
}

test('resource aggregation keeps reasoning as a subset and preserves coverage', () => {
  const totals = aggregateResourceRecords([
    record({ outputTokens: 100, reasoningTokens: 80, uncachedInputTokens: 20, cacheReadTokens: 30 }),
    record({ requestAttemptId: 'turn_1_provider_2', attemptNumber: 2, isRetry: true, purpose: 'compaction', outputTokens: 10, coverage: 'partial' }),
  ]);
  assert.equal(totals.outputTokens, 110);
  assert.equal(totals.reasoningTokens, 80);
  assert.equal(totals.requests, 2);
  assert.equal(totals.retries, 1);
  assert.equal(totals.compactionCalls, 1);
  assert.equal(totals.coverage, 'partial');
  assert.equal(totals.missingUsage, 1);
});

test('cap classification distinguishes exhaustion, policy, shrink, fallback, and inconsistency', () => {
  const base = {
    logicalTurnId: 'turn_1', requestAttemptId: 'a1', attemptNumber: 1,
    provider: 'openai', model: 'm', configuredOutputCap: 65_536,
    wireOutputCap: 8_192, capSource: 'family' as const,
    visibleAnswerChars: 0, usageCoverage: 'complete' as const,
  };
  assert.equal(outputCapClassification({ ...base, outputTokens: 8_192 }), 'budget-exhausted');
  assert.equal(outputCapClassification({ ...base, outputTokens: 7_000 }), 'shadow-policy');
  assert.equal(outputCapClassification({ ...base, outputTokens: 1_000 }), 'inconsistent');
  assert.equal(outputCapClassification({ ...base, capSource: 'shrink-ladder', outputTokens: 7_000 }), 'server-or-shrink');
  assert.equal(outputCapClassification({ ...base, capSource: 'fallback', outputTokens: 7_000 }), 'fallback');
});

test('output cap body reader supports all provider wire fields', () => {
  assert.deepEqual(outputCapFromBody({ max_tokens: 1024 }), { field: 'max_tokens', value: 1024 });
  assert.deepEqual(outputCapFromBody({ max_completion_tokens: 2048 }), { field: 'max_completion_tokens', value: 2048 });
  assert.deepEqual(outputCapFromBody({ max_output_tokens: 4096 }), { field: 'max_output_tokens', value: 4096 });
  assert.deepEqual(outputCapFromBody({}), {});
});

test('OpenAI cap provenance identifies configured, profile, family, and server-advertised sources', () => {
  const req = request();
  assert.equal(openAIOutputCapDiagnostic(req, 'm', { max_tokens: 65_536 }, {}).capSource, 'configured');
  const profile = openAIOutputCapDiagnostic(req, 'm', { max_tokens: 16_384 }, { capabilities: { maxOutputTokens: 16_384 } });
  assert.equal(profile.capSource, 'profile');
  assert.deepEqual(profile.capProvenance, ['configured', 'profile']);
  const family = openAIOutputCapDiagnostic(req, 'm', { max_tokens: 8_192 }, {});
  assert.equal(family.capSource, 'family');
  const server = openAIOutputCapDiagnostic(req, 'm', { max_tokens: 8_192 }, { learnedOutputCap: 8_192 });
  assert.equal(server.capSource, 'server-advertised');
});

test('stream diagnostics appends shrink provenance without retaining request content', () => {
  const diagnostics = new OpenAIStreamDiagnostics();
  diagnostics.observeOutputCap({ configuredOutputCap: 65_536, wireOutputCap: 65_536, wireField: 'max_tokens', capSource: 'configured', capProvenance: ['configured'] });
  diagnostics.observeOutputCapRetry('shrink-ladder', '400 token-overflow shrink retry', { wireOutputCap: 32_768, wireField: 'max_tokens' });
  const event = diagnostics.event();
  assert.equal(event.data.outputCap?.wireOutputCap, 32_768);
  assert.equal(event.data.outputCap?.capSource, 'shrink-ladder');
  assert.deepEqual(event.data.outputCap?.capProvenance, ['configured', 'shrink-ladder']);
  assert.equal(event.data.outputCap?.retryReason, '400 token-overflow shrink retry');
});

test('OpenAI non-stream usage exposes reasoning as an optional output subset', () => {
  const events = [...eventsFromOpenAICompletion({
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 6 } },
  })];
  const usage = events.find((event) => event.type === 'usage');
  assert.equal(usage?.type, 'usage');
  if (usage?.type === 'usage') {
    assert.equal(usage.outputTokens, 8);
    assert.equal(usage.reasoningTokens, 6);
  }
});

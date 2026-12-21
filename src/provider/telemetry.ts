/**
 * Opt-in, host-owned transport telemetry for provider HTTP attempts.
 *
 * This module only coordinates recorders supplied by the egress transport. It never
 * estimates wire bytes from application payloads and installs no global hooks.
 */
import {
  createTransportTelemetryRecorder,
  unknownTransportTelemetry,
  type TransportTelemetryRecorder,
  type TransportTelemetryResult,
} from '../safety/egress.js';
import type { ProviderTransportTelemetry } from './provider.js';

/** Maximum time a provider or host waits for one transport terminal result. */
export const PROVIDER_TRANSPORT_TELEMETRY_TIMEOUT_MS = 250;

export interface ProviderTransportTelemetryCaptureOptions {
  /** Bound for each recorder wait. Defaults to 250 ms. */
  timeoutMs?: number;
  /** Test/host override; the default is the egress transport's recorder. */
  createRecorder?: () => TransportTelemetryRecorder;
  /** Host hook invoked once when late evidence invalidates the capture. */
  onInvalidate?: (reason: string) => void;
}

export interface ProviderTransportTelemetrySummary {
  /** Raw transport results in recorder creation (attempt) order. */
  readonly attempts: readonly TransportTelemetryResult[];
  /** True only for a non-empty capture whose every attempt is strictly exact. */
  readonly allExact: boolean;
  /**
   * Safe lower bounds over observed transport counters. Null/ambiguous values contribute
   * zero but make allExact false. Null here means invalid input or safe-integer overflow,
   * not a measured zero. No application-byte estimates are included.
   */
  readonly requestBytesLowerBound: number | null;
  readonly responseBytesLowerBound: number | null;
  readonly totalBytesLowerBound: number | null;
}

export interface ProviderTransportTelemetryCapture extends ProviderTransportTelemetry {
  /**
   * Settle the recorders created so far. Close the provider async iterator before calling
   * this so no later attempt can be omitted. Repeated calls return the same settlement.
   */
  settle(): Promise<ProviderTransportTelemetrySummary>;
  /** Force every current/future attempt non-exact after uncertain iterator closure. */
  invalidate(reason: string): void;
}

interface AttemptTelemetryState {
  readonly timeoutMs: number;
  settlement?: Promise<TransportTelemetryResult>;
}

/** One timeout and one first-result-wins settlement shared by provider and host cleanup. */
const attemptTelemetryStates = new WeakMap<TransportTelemetryRecorder, AttemptTelemetryState>();

/** Private capture registration keeps failure accounting independent of mutable public methods. */
const captureFailureRegistrars = new WeakMap<ProviderTransportTelemetry, (reason: string) => TransportTelemetryRecorder>();

function validTimeout(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : PROVIDER_TRANSPORT_TELEMETRY_TIMEOUT_MS;
}

function unknownResult(reason: string): TransportTelemetryResult {
  return unknownTransportTelemetry(reason);
}

function failedAttemptRecorder(reason: string): TransportTelemetryRecorder {
  const result = unknownResult(reason);
  return {
    // First-result-wins: later transport callbacks cannot upgrade this attempt.
    callback: () => {},
    done: Promise.resolve(result),
  };
}

function usableRecorder(value: TransportTelemetryRecorder): boolean {
  return Boolean(value && typeof value.callback === 'function' && value.done &&
    typeof (value.done as Promise<TransportTelemetryResult>).then === 'function');
}

function validTelemetryResult(value: unknown): value is TransportTelemetryResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return typeof result.complete === 'boolean' &&
    (result.confidence === 'http1-socket-exact' || result.confidence === 'http1-socket-partial' || result.confidence === 'unknown') &&
    typeof result.limitation === 'string' &&
    (result.requestBytes === null || validByteCount(result.requestBytes)) &&
    (result.responseBytes === null || validByteCount(result.responseBytes));
}

/** Create one recorder for one actual fetch attempt; failures become explicit unknown attempts. */
export function createProviderAttemptTelemetryRecorder(
  factory: ProviderTransportTelemetry | undefined,
): TransportTelemetryRecorder | undefined {
  if (!factory) return undefined;
  let reason: string;
  try {
    const recorder = factory.createRecorder();
    if (usableRecorder(recorder)) return recorder;
    reason = 'transport recorder factory returned an invalid recorder';
  } catch (error) {
    reason = `transport recorder factory failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  // A capture must see creation failures too. Without this hook its exact
  // recorders could otherwise produce an allExact summary while this attempt
  // disappeared from the attempt list.
  const registerFailure = captureFailureRegistrars.get(factory);
  if (registerFailure) {
    try {
      const recorder = registerFailure(reason);
      if (usableRecorder(recorder)) return recorder;
    } catch {
      // Telemetry remains observational; use the local unknown fallback below.
    }
  }
  return failedAttemptRecorder(reason);
}

/**
 * Await a recorder without allowing transport settlement to hang provider/runtime cleanup.
 * Timeout or a broken recorder produces an explicit unknown result. The egress recorder is
 * first-result-wins, so a late transport result cannot overwrite an earlier timeout fallback.
 */
export function finalizeProviderAttemptTelemetry(
  recorder: TransportTelemetryRecorder | undefined,
  timeoutMs = PROVIDER_TRANSPORT_TELEMETRY_TIMEOUT_MS,
): Promise<TransportTelemetryResult | undefined> {
  if (!recorder) return Promise.resolve(undefined);
  let state = attemptTelemetryStates.get(recorder);
  if (!state) {
    state = { timeoutMs: validTimeout(timeoutMs) };
    attemptTelemetryStates.set(recorder, state);
  }
  // A capture registers its host bound when the recorder is created. The provider's earlier
  // cleanup therefore cannot preempt a longer host timeout, and both callers await one result.
  state.settlement ??= settleProviderAttemptTelemetry(recorder, state.timeoutMs);
  return state.settlement;
}

async function settleProviderAttemptTelemetry(
  recorder: TransportTelemetryRecorder,
  bound: number,
): Promise<TransportTelemetryResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = (reason: string): TransportTelemetryResult => {
    const result = unknownResult(reason);
    try {
      recorder.callback(result);
    } catch {
      // Telemetry is observational and must not change provider behavior.
    }
    return result;
  };
  const timeout = new Promise<TransportTelemetryResult>((resolve) => {
    timer = setTimeout(() => {
      resolve(fallback(`transport telemetry did not settle within ${bound}ms`));
    }, bound);
  });
  try {
    const result: unknown = await Promise.race([
      recorder.done.catch(() => fallback('transport telemetry recorder failed')),
      timeout,
    ]);
    return validTelemetryResult(result)
      ? result
      : fallback('transport telemetry recorder returned an invalid result');
  } catch {
    return fallback('transport telemetry recorder failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Strict exactness predicate; partial, incomplete, unknown, null, and invalid counts fail. */
export function isExactProviderTransportTelemetry(result: TransportTelemetryResult): boolean {
  if (!validTelemetryResult(result)) return false;
  return result.complete === true &&
    result.confidence === 'http1-socket-exact' &&
    result.limitation === '' &&
    validByteCount(result.requestBytes) &&
    validByteCount(result.responseBytes);
}

function validByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function summedLowerBound(
  results: readonly TransportTelemetryResult[],
  fields: readonly ('requestBytes' | 'responseBytes')[],
): number | null {
  let total = 0;
  for (const result of results) {
    for (const field of fields) {
      const value = result[field];
      // Unknown/ambiguous attribution contributes no measured bytes to a lower bound.
      if (value === null) continue;
      if (!validByteCount(value) || total > Number.MAX_SAFE_INTEGER - value) return null;
      total += value;
    }
  }
  return total;
}

export function summarizeProviderTransportTelemetry(
  attempts: readonly TransportTelemetryResult[],
): ProviderTransportTelemetrySummary {
  const results = attempts.map((result) => validTelemetryResult(result)
    ? result
    : unknownResult('invalid transport telemetry result'));
  return {
    attempts: results,
    allExact: results.length > 0 && results.every(isExactProviderTransportTelemetry),
    requestBytesLowerBound: summedLowerBound(results, ['requestBytes']),
    responseBytesLowerBound: summedLowerBound(results, ['responseBytes']),
    totalBytesLowerBound: summedLowerBound(results, ['requestBytes', 'responseBytes']),
  };
}

/** Create a per-send capture. Pass the capture itself as CompletionRequest.transportTelemetry. */
export function createProviderTransportTelemetryCapture(
  options: ProviderTransportTelemetryCaptureOptions = {},
): ProviderTransportTelemetryCapture {
  const recorders: TransportTelemetryRecorder[] = [];
  const timeoutMs = validTimeout(options.timeoutMs);
  const makeRecorder = options.createRecorder ?? createTransportTelemetryRecorder;
  let settlement: Promise<ProviderTransportTelemetrySummary> | undefined;
  let lastSummary: ProviderTransportTelemetrySummary | undefined;
  let invalidation: string | undefined;
  const latchInvalidation = (reason: string): void => {
    if (invalidation !== undefined) return;
    invalidation = reason;
    try { options.onInvalidate?.(reason); } catch { /* the host latches its own accounting fault */ }
  };
  const invalidateRecorder = (recorder: TransportTelemetryRecorder): void => {
    if (invalidation === undefined) return;
    try { recorder.callback(unknownResult(invalidation)); } catch { /* observational only */ }
  };
  const invalidateSummary = (summary: ProviderTransportTelemetrySummary, reason: string): void => {
    // Mutate the published object too: callers holding an earlier settlement
    // must not retain an exact result or stale byte bounds after a late failure.
    const attempts = summary.attempts.map(() => unknownResult(reason));
    Object.assign(summary, summarizeProviderTransportTelemetry(attempts));
  };
  const invalidateCachedSettlement = (reason: string): void => {
    if (lastSummary) invalidateSummary(lastSummary, reason);
    if (settlement) {
      settlement = Promise.resolve(settlement).then((summary) => {
        invalidateSummary(summary, reason);
        return summary;
      });
    }
  };
  const registerRecorder = (recorder: TransportTelemetryRecorder): TransportTelemetryRecorder => {
    if (settlement) {
      // A recorder created after the snapshot must be included in the next
      // settlement and must invalidate any previously published exact result.
      latchInvalidation('transport recorder created after capture settlement');
      invalidateCachedSettlement(invalidation!);
      settlement = undefined;
    }
    if (!attemptTelemetryStates.has(recorder)) {
      attemptTelemetryStates.set(recorder, { timeoutMs });
    }
    recorders.push(recorder);
    invalidateRecorder(recorder);
    return recorder;
  };
  const registerFailure = (reason: string): TransportTelemetryRecorder => {
    latchInvalidation(reason);
    return registerRecorder(failedAttemptRecorder(reason));
  };
  const capture: ProviderTransportTelemetryCapture = {
    createRecorder(): TransportTelemetryRecorder {
      let recorder: TransportTelemetryRecorder;
      try {
        recorder = makeRecorder();
        if (!usableRecorder(recorder)) throw new Error('invalid recorder');
      } catch (error) {
        return registerFailure(`transport recorder factory failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return registerRecorder(recorder);
    },
    invalidate(reason: string): void {
      latchInvalidation(reason);
      for (const recorder of recorders) invalidateRecorder(recorder);
      // Prevent a first settle from caching an exact result before invalidation.
      invalidateCachedSettlement(invalidation!);
    },
    settle(): Promise<ProviderTransportTelemetrySummary> {
      if (!settlement) {
        // Snapshot at settlement: the host must close the provider iterator first. Promise.all
        // bounds the wait by the slowest recorder, not by the number of retry attempts.
        const attempts = [...recorders];
        settlement = Promise.all(
          attempts.map((recorder) => finalizeProviderAttemptTelemetry(recorder, timeoutMs)),
        ).then((results) => {
          const summary = summarizeProviderTransportTelemetry(
            results.map((result) => result ?? unknownResult('transport telemetry recorder returned no result')),
          );
          const reason = invalidation;
          if (reason !== undefined) invalidateSummary(summary, reason);
          lastSummary = summary;
          return summary;
        });
      }
      return settlement;
    },
  };
  captureFailureRegistrars.set(capture, registerFailure);
  return capture;
}

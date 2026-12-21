import { canonicalJson } from '../security/blackbox/contract.js';
import type { BlackboxResult } from '../security/blackbox/contract.js';
import {
  BlackboxRuntime,
  BlackboxRuntimeError,
  type BlackboxStageResult,
} from '../security/blackbox/runtime.js';

export interface BlackboxConductorInput {
  /** Operator/host task. Target-derived content must already be a host projection. */
  task: string;
  /** Host-selected comparator matrix; model output cannot add or substitute IDs. */
  comparatorIds: readonly string[];
}

/**
 * Thin orchestration only. Authentication, role/profile binding, tools,
 * projections, accounting, and verification remain in BlackboxRuntime and the
 * canonical host services. No legacy workspace reviewer or fixture agent is used.
 */
export class BlackboxConductor {
  constructor(private readonly runtime: BlackboxRuntime) {}

  async run(input: BlackboxConductorInput): Promise<BlackboxResult> {
    const comparatorIds = [...input.comparatorIds];
    try {
      const observationOnly = comparatorIds.length === 0;
      if (new Set(comparatorIds).size !== comparatorIds.length ||
          (observationOnly ? this.runtime.spec.comparators.length !== 0 :
            comparatorIds.some((id) => !this.runtime.spec.comparators.some((comparator) => comparator.id === id)))) {
        throw new BlackboxRuntimeError('comparator_denied', 'The host-selected comparator matrix does not exactly match authenticated policy.');
      }
      // Resolve the complete matrix before the first provider call. Missing
      // comparator dependencies therefore cannot cause partial provider spend.
      for (const comparatorId of comparatorIds) await this.runtime.preflightComparator(comparatorId);

      const thinker = await this.runtime.runStage('thinker', 0, { task: input.task });
      const worker = await this.runtime.runStage('worker', 1, {
        task: this.runtime.handoff(canonicalJson({ thinker: thinker.stage.payload })),
      });
      if (observationOnly) {
        const answer = this.runtime.handoff(canonicalJson({
          thinker: thinker.stage.payload,
          worker: worker.stage.payload,
          verificationStatus: 'not_requested',
        }));
        return this.runtime.resultStatus('completed', 'not_requested', answer);
      }
      const verifier = await this.runtime.runStage('verifier', 2, {
        task: this.runtime.handoff(canonicalJson({ worker: worker.stage.payload })),
      });
      if (verifier.stage.role !== 'verifier' || !comparatorIds.includes(verifier.stage.payload.comparatorId)) {
        throw new BlackboxRuntimeError('comparator_denied', 'Verifier opinion names a comparator outside the host-selected matrix.');
      }

      // The recommendation and rationale are recorded only as a model opinion.
      // They never select receipts, impact confirmation, or verification status.
      const comparator = await this.runtime.comparatorReceiptIds(verifier.stage.payload.comparatorId);
      await this.runtime.recordVerifierOpinion(verifier.stage, [comparator.baselineReceiptId, comparator.testReceiptId]);
      const verification = await this.runtime.verify(comparatorIds);
      const answer = this.runtime.handoff(canonicalJson({
        thinker: thinker.stage.payload,
        worker: worker.stage.payload,
        verifierOpinion: verifier.stage.payload,
        verificationStatus: verification.status,
      }));
      return this.runtime.resultStatus('completed', verification.status, answer);
    } catch (error) {
      const code = error instanceof BlackboxRuntimeError ? error.code : 'conductor_failed';
      const executionStatus = /denied|denial|missing|invalid|binding|fault|protocol|cancelled/.test(code) ? 'denied' as const : 'failed' as const;
      // Do not propagate adapter exception text: it can contain target material.
      return this.runtime.resultStatus(executionStatus, 'not_requested', canonicalJson({ error: code }));
    }
  }
}

export async function runBlackboxConductor(runtime: BlackboxRuntime, input: BlackboxConductorInput): Promise<BlackboxResult> {
  return new BlackboxConductor(runtime).run(input);
}

// Keep this type referenced in the public module surface for host adapters that
// script real AgentLoop providers and assert each parsed stage independently.
export type { BlackboxStageResult };

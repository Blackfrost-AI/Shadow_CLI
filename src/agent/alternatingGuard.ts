import { createHash } from 'node:crypto';
import type { ToolCall } from '../provider/provider.js';
import type { ToolResult } from '../tools/types.js';
import { verificationFailure, VERIFICATION_FAILED } from '../tools/verification.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const editTools = new Set(['edit_file', 'multi_edit', 'write_file', 'apply_patch']);

interface Observation {
  action: string;
  outcome: string;
  failed: boolean;
}

export interface CycleNotice {
  fatal: boolean;
  message: string;
}

/**
 * Compare only a confirmed test runner's failed summary across display widths.
 * This weaker comparison can trigger advice, never block a tool or stop the run.
 */
function failedCheck(call: ToolCall, result: ToolResult): string | undefined {
  if (
    call.name !== 'run_shell' ||
    result.ok ||
    (result.error?.code !== VERIFICATION_FAILED && result.error?.code !== 'nonzero_exit')
  )
    return;
  const input = call.input as Record<string, unknown> | undefined;
  const data = result.data as { stdout?: string; stderr?: string } | undefined;
  if (typeof input?.command !== 'string' || !data) return;
  const summary = verificationFailure(
    input.command,
    typeof data.stdout === 'string' ? data.stdout : '',
    typeof data.stderr === 'string' ? data.stderr : '',
  );
  if (!summary) return;
  // Do not change the command or its admission key. Match display-only filters
  // at the end of a recognized test pipeline, preserving its other arguments.
  const command = input.command.replace(/\|\s*tail\s+(?:-\d+|-n\s*\d+|--lines=\d+)\s*$/, '').trim();
  const options = Object.keys(input)
    .sort()
    .filter((k) => k !== 'command' && k !== 'description');
  return hash(JSON.stringify([command, options.map((k) => [k, input[k]]), summary]));
}

/** Per-run, bounded evidence from completed single-tool turns. Never use the
 * completion order of parallel siblings as a sequence of model decisions. */
export class AlternatingGuard {
  private previous?: Observation;
  private older?: Observation;
  private count = 0;
  private check?: { key: string; attemptedEdit: boolean; intervening: number };

  reset(): void {
    this.older = this.previous = undefined;
    this.check = undefined;
    this.count = 0;
  }

  observe(step: {
    call: ToolCall;
    result?: ToolResult;
    deniedByGuard: boolean;
    signature: string;
    output: string;
    readOnly: boolean;
    nudge: number;
    fatal: number;
  }): CycleNotice | undefined {
    const { call, result, deniedByGuard, signature, output, readOnly, nudge, fatal } = step;
    const failedEdit = editTools.has(call.name) && (deniedByGuard || result?.ok === false);
    if ((!result && !failedEdit) || (result?.ok && !readOnly)) {
      this.reset();
      return;
    }

    // A blocked edit is evidence that nothing changed. New reads can help the
    // model recover, so allow a short inspection between an edit and a recheck.
    const key = result && failedCheck(call, result);
    const repeatedCheck = key && key === this.check?.key && this.check.attemptedEdit;
    if (key) this.check = { key, attemptedEdit: false, intervening: 0 };
    else if (this.check && (failedEdit || readOnly) && ++this.check.intervening <= 3) {
      this.check.attemptedEdit ||= failedEdit;
    } else this.check = undefined;

    // Detect ABAB with the same arguments AND the same results. All-success
    // polling has its own thresholds. Refusals are not real execution results.
    let repeated = false;
    if (result) {
      const next = { action: hash(signature), outcome: hash(output), failed: !result.ok };
      const sameAsOlder =
        this.older?.action === next.action &&
        this.older.outcome === next.outcome &&
        this.older.failed === next.failed;
      const distinct = this.previous && this.previous.action !== next.action;
      this.count = !distinct ? 1 : sameAsOlder ? this.count + 1 : 2;
      repeated = this.count >= 4 && (next.failed || !!this.previous?.failed);
      this.older = this.previous;
      this.previous = next;
    } else {
      this.older = this.previous = undefined;
      this.count = 0;
    }
    if (repeated && fatal > 0 && this.count >= fatal) {
      return {
        fatal: true,
        message:
          'Shadow stopped an alternating loop. The same two actions kept returning the same results, including a failure. No progress was confirmed.',
      };
    }
    if (nudge > 0 && repeated && this.count >= nudge) {
      return {
        fatal: false,
        message:
          'The same two actions are alternating with unchanged results, including a failure. Change approach or report the blocker. Do not repeat this pair.',
      };
    }
    if (nudge > 0 && repeatedCheck) {
      return {
        fatal: false,
        message:
          'The check still reports the same failure count. No successful edit was recorded between checks. Changing the output preview does not fix a failure. Use the latest result and change approach or report the blocker.',
      };
    }
    return;
  }
}

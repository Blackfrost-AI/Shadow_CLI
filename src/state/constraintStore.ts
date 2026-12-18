import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../tools/util.js';

/** Operator-only typed continuity. This module is deliberately not exposed as a model tool. */
export type ConstraintScope =
  | { type: 'workspace' }
  | { type: 'session'; id: string }
  | { type: 'job'; id: string };
export type ConstraintStatus = 'active' | 'superseded' | 'revoked' | 'expired' | 'closed';

export interface OperatorConstraint {
  version: 1;
  id: string;
  kind: 'operator_directive';
  text: string;
  scope: ConstraintScope;
  source: { messageHash: string; messageId?: string };
  status: ConstraintStatus;
  createdAt: number;
  updatedAt: number;
  supersedes: string[];
  supersededBy?: string;
  expiresAt?: number;
  closingReason?: string;
}

interface ConstraintFile { version: 1; constraints: OperatorConstraint[] }

const MAX_CONSTRAINTS = 200;
const MAX_TEXT = 8_000;
const HASH = /^[a-f0-9]{64}$/;

function clone<T>(value: T): T { return structuredClone(value); }
function sameScope(a: ConstraintScope, b: ConstraintScope): boolean {
  return a.type === b.type && ('id' in a ? a.id : undefined) === ('id' in b ? b.id : undefined);
}
function validScope(scope: ConstraintScope): boolean {
  return scope.type === 'workspace' || ((scope.type === 'session' || scope.type === 'job') && /^[A-Za-z0-9._-]{1,200}$/.test(scope.id));
}

/**
 * Small private store for the continuity properties not represented by plans, missions or jobs:
 * explicit operator directives with provenance, supersession, expiry, scope and closure.
 * There is no LLM extraction or model-callable mutation path.
 */
export class ConstraintStore {
  readonly path: string;
  private records: OperatorConstraint[];
  constructor(readonly workspaceRoot: string, private readonly options: { now?: () => number } = {}) {
    this.path = join(workspaceRoot, '.shadow', 'constraints.json');
    this.records = this.read();
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private read(): OperatorConstraint[] {
    if (!existsSync(this.path)) return [];
    const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as ConstraintFile;
    if (parsed.version !== 1 || !Array.isArray(parsed.constraints)) throw new Error('Invalid operator constraint store');
    return parsed.constraints.filter((item) => item?.version === 1 && item.kind === 'operator_directive'
      && typeof item.id === 'string' && typeof item.text === 'string' && validScope(item.scope));
  }
  private persist(): void {
    mkdirSync(join(this.workspaceRoot, '.shadow'), { recursive: true, mode: 0o700 });
    atomicWrite(this.path, JSON.stringify({ version: 1, constraints: this.records } satisfies ConstraintFile, null, 2) + '\n', 0o600);
  }
  private refreshExpiries(): void {
    const now = this.now(); let changed = false;
    for (const record of this.records) {
      if (record.status === 'active' && record.expiresAt !== undefined && record.expiresAt <= now) {
        record.status = 'expired'; record.updatedAt = now; record.closingReason = 'Expiry condition reached.'; changed = true;
      }
    }
    if (changed) this.persist();
  }
  pin(input: {
    text: string; scope: ConstraintScope; source: { messageHash: string; messageId?: string };
    supersedes?: string[]; expiresAt?: number;
  }): OperatorConstraint {
    const text = input.text.trim();
    if (!text) throw new Error('Operator constraint text is required');
    if (text.length > MAX_TEXT) throw new Error(`Operator constraint exceeds ${MAX_TEXT} characters`);
    if (!validScope(input.scope)) throw new Error('Invalid operator constraint scope');
    if (!HASH.test(input.source.messageHash)) throw new Error('A source message hash is required for operator provenance');
    if (input.expiresAt !== undefined && (!Number.isFinite(input.expiresAt) || input.expiresAt <= this.now())) {
      throw new Error('Constraint expiry must be in the future');
    }
    const superseded: OperatorConstraint[] = [];
    for (const id of new Set(input.supersedes ?? [])) {
      const previous = this.records.find((item) => item.id === id && item.status === 'active');
      if (!previous || !sameScope(previous.scope, input.scope)) throw new Error(`Unknown or out-of-scope constraint to supersede: ${id}`);
      superseded.push(previous);
    }
    if (this.records.filter((item) => item.status === 'active').length >= MAX_CONSTRAINTS) {
      throw new Error(`At most ${MAX_CONSTRAINTS} active operator constraints are allowed`);
    }
    const now = this.now();
    const record: OperatorConstraint = {
      version: 1, id: `constraint_${randomUUID()}`, kind: 'operator_directive', text, scope: clone(input.scope),
      source: { ...input.source }, status: 'active', createdAt: now, updatedAt: now, supersedes: superseded.map((item) => item.id),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };
    for (const previous of superseded) {
      previous.status = 'superseded'; previous.supersededBy = record.id; previous.updatedAt = now;
      previous.closingReason = `Superseded by ${record.id}`;
    }
    this.records.push(record); this.persist(); return clone(record);
  }
  close(id: string, reason: string, status: 'revoked' | 'closed' = 'revoked'): OperatorConstraint {
    const record = this.records.find((item) => item.id === id);
    if (!record) throw new Error(`Unknown operator constraint: ${id}`);
    if (record.status !== 'active') return clone(record);
    const closingReason = reason.trim();
    if (!closingReason) throw new Error('A closing reason is required');
    record.status = status; record.closingReason = closingReason.slice(0, 2000); record.updatedAt = this.now();
    this.persist(); return clone(record);
  }
  active(scope: { jobId?: string; sessionId?: string } = {}): OperatorConstraint[] {
    this.refreshExpiries();
    return this.records.filter((record) => record.status === 'active' && (
      record.scope.type === 'workspace'
      || (record.scope.type === 'job' && record.scope.id === scope.jobId)
      || (record.scope.type === 'session' && record.scope.id === scope.sessionId)
    )).sort((a, b) => a.createdAt - b.createdAt).map(clone);
  }
  list(): OperatorConstraint[] { this.refreshExpiries(); return clone(this.records); }
}

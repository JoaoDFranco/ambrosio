// SPDX-License-Identifier: Apache-2.0
// Outcome verification: only independent checks count as evidence of use, never retrieval alone.

import { assertNever } from '@ambrosio/kernel';
import type { UseCheckKind, UseLedgerEntry, VerificationMode } from '@ambrosio/schemas';

export const NON_EVIDENCE_SIGNALS = [
  'retrieval',
  'pack_inclusion',
  'citation_unverified',
  'model_self_assertion',
  'useful_feedback',
] as const;
export type NonEvidenceSignal = (typeof NON_EVIDENCE_SIGNALS)[number];

export type SignalEffect = {
  readonly evidence: 0;
  readonly ledger: 0;
  readonly refreshVerifiedAt: false;
};

/** Every signal other than an independent check leaves evidence and the ledger untouched. */
export function recordSignal(kind: NonEvidenceSignal): SignalEffect {
  switch (kind) {
    case 'retrieval':
    case 'pack_inclusion':
    case 'citation_unverified':
    case 'model_self_assertion':
    case 'useful_feedback':
      return { evidence: 0, ledger: 0, refreshVerifiedAt: false };
    default:
      return assertNever(kind);
  }
}

/** A use enters the ledger only for an outcome flavour, cited in a step output and independently checked. */
export function shouldRecordOutcomeUse(input: {
  readonly verificationMode: VerificationMode;
  readonly citedInStepOutput: boolean;
  readonly independentCheck: UseCheckKind | null;
}): boolean {
  return (
    input.verificationMode === 'outcome' &&
    input.citedInStepOutput &&
    input.independentCheck !== null
  );
}

export type OutcomeUnitState = {
  readonly status: 'current' | 'stale' | 'disputed';
  readonly lastPassAt: Date | null;
};

export type OutcomeResult = {
  readonly status: 'disputed' | 'stale' | 'unchanged';
  readonly proposal: 'check_repair' | null;
};

const MS_PER_DAY = 86_400_000;

/**
 * One failed check disputes the unit and proposes a check and repair. Without a new entry, a unit
 * whose last pass is older than the effective half-life becomes stale; a null half-life never decays.
 */
export function applyOutcome(
  unit: OutcomeUnitState,
  entry: Pick<UseLedgerEntry, 'passed'> | null,
  effectiveHalfLifeDays: number | null,
  now: Date,
): OutcomeResult {
  if (entry !== null && !entry.passed) {
    return { status: 'disputed', proposal: 'check_repair' };
  }
  if (entry !== null) {
    return { status: 'unchanged', proposal: null };
  }
  if (effectiveHalfLifeDays === null || unit.status === 'stale') {
    return { status: 'unchanged', proposal: null };
  }
  const expired =
    unit.lastPassAt === null ||
    now.getTime() - unit.lastPassAt.getTime() > effectiveHalfLifeDays * MS_PER_DAY;
  return { status: expired ? 'stale' : 'unchanged', proposal: null };
}

/** Clean usage score in [0, 1] from the distinct work items passed in the last 180 days. */
export function computeCleanOutcomeUsage(n: number): number {
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  return Math.min(1, Math.log(1 + n) / Math.log(11));
}

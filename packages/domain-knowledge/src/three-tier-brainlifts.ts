// SPDX-License-Identifier: Apache-2.0
// Three-tier BrainLifts: only owners change locked T1 principles, T1 fits a fixed token budget
// shared by writer and reviewer, and T3 appendices retire only after clean probe results.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { LiftTier } from '@ambrosio/schemas';

export const NORMATIVE_FLAVOURS = ['brainlift', 'policy-rule', 'point-of-view', 'insight'] as const;

export const T1_TOKEN_BUDGET = 1000;

export const T3_RETIREMENT_PROBE_COUNT = 3;

export type TierState = {
  readonly locked: boolean;
  readonly tier: LiftTier | null;
};

export const TIER_CHANGE_KINDS = [
  'edit',
  'decay',
  'outcome_weight',
  'deprecate',
  'unlock',
  'retier',
  'question',
  'counter_evidence',
] as const;
export type TierChangeKind = (typeof TIER_CHANGE_KINDS)[number];

export type TierChangeInput = {
  readonly flavour: string;
  readonly from: TierState;
  readonly to: TierState;
  readonly actor: 'owner' | 'machine';
  readonly statementChanged: boolean;
  readonly change: TierChangeKind;
};

function flavourName(flavour: string): string {
  const slash = flavour.lastIndexOf('/');
  return slash >= 0 ? flavour.slice(slash + 1) : flavour;
}

export function isNormativeFlavour(flavour: string): boolean {
  const name = flavourName(flavour);
  return NORMATIVE_FLAVOURS.some((candidate) => candidate === name);
}

/** Validates a tier or lock change; machines may only add a question or counter-evidence. */
export function assertTierChange(input: TierChangeInput): Result<void, AppError> {
  const fromTierAtEntry = input.from.tier;
  const becomesPinned = input.to.tier === 'T1' || input.to.locked;
  if (becomesPinned && !isNormativeFlavour(input.flavour)) {
    return err(
      appError('validation_failed', 'Only normative flavours may be T1 or locked', {
        flavour: input.flavour,
      }),
    );
  }
  if (input.actor === 'owner') {
    return ok(undefined);
  }
  const machineMayAnnotate = input.change === 'question' || input.change === 'counter_evidence';
  if (input.from.tier === 'T1' || input.from.locked) {
    const unchanged =
      input.to.locked === input.from.locked &&
      input.to.tier === input.from.tier &&
      !input.statementChanged;
    if (!machineMayAnnotate || !unchanged) {
      return err(
        appError('invariant_violated', 'Locked or T1 principles change only by owner action', {
          change: input.change,
        }),
      );
    }
    return ok(undefined);
  }
  const pinnedByMachine =
    (input.to.locked && !input.from.locked) ||
    (input.to.tier === 'T1' && fromTierAtEntry !== 'T1');
  if (pinnedByMachine) {
    return err(
      appError('invariant_violated', 'Only an owner may lock a principle or move it to T1', {
        change: input.change,
      }),
    );
  }
  return ok(undefined);
}

export type T1Candidate = {
  readonly id: string;
  readonly tokens: number;
  readonly ownerRank: number;
};

export type T1Selection = {
  readonly included: readonly string[];
  readonly overflow: readonly string[];
  readonly ownerChoiceRequired: boolean;
};

/** Takes principles by owner rank until the budget is full; overflow is reported, never dropped. */
export function selectT1ForBundle(principles: readonly T1Candidate[]): T1Selection {
  const ordered = [...principles].sort((left, right) => {
    if (left.ownerRank !== right.ownerRank) {
      return left.ownerRank - right.ownerRank;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const included: string[] = [];
  const overflow: string[] = [];
  let used = 0;
  for (const principle of ordered) {
    if (overflow.length === 0 && used + principle.tokens <= T1_TOKEN_BUDGET) {
      included.push(principle.id);
      used += principle.tokens;
    } else {
      overflow.push(principle.id);
    }
  }
  return { included, overflow, ownerChoiceRequired: overflow.length > 0 };
}

/** Retire a T3 appendix only when exactly three probes all scored a perfect 1.0. */
export function t3RetirementDecision(scores: readonly number[]): 'retire' | 'retain' {
  if (scores.length !== T3_RETIREMENT_PROBE_COUNT) {
    return 'retain';
  }
  return scores.every((score) => score === 1.0) ? 'retire' : 'retain';
}

export type T3Appendix = {
  readonly targetSubject: string;
  readonly libraryVersion: string;
  readonly probeSuiteId: string;
};

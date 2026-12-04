// SPDX-License-Identifier: Apache-2.0
// Deterministic intake depth from the first snapshot and human-only lowering rules.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  INTAKE_DEPTHS as SCHEMA_INTAKE_DEPTHS,
  type IntakeDepth,
  type WorkOrigin,
} from '@ambrosio/schemas';

export const INTAKE_DEPTHS = SCHEMA_INTAKE_DEPTHS;
export type { IntakeDepth };

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const DEPTH_REASONS = [
  'not created by Ticket Studio',
  'local work item without a ticket',
  'spec drifted',
  'new comments since publishing or last intake',
  'new links since publishing or last intake',
  'waited longer than the standard threshold since publishing or last intake',
  'code areas changed since publishing or last intake',
  'definition of ready fails',
  'spans multiple profiles',
  'spans multiple repositories',
  'production change',
  'migration',
  'conflicts with code',
  'conflicts with brain',
  'conflict found during intake',
  'unknown linked document',
  "someone else's open pull request on the same paths",
] as const;

export type DepthReason = (typeof DEPTH_REASONS)[number];

const REASON_ORDER = new Map<DepthReason, number>(
  DEPTH_REASONS.map((reason, index) => [reason, index]),
);

export type ComputeIntakeDepthInput = {
  readonly origin: WorkOrigin;
  readonly importedMinimumDepth: IntakeDepth;
  readonly standardAfterDays: number;
  readonly asOf: Date;
  readonly anchorInstant: Date;
  readonly hasSpecDrift: boolean;
  readonly hasNewComments: boolean;
  readonly hasNewLinks: boolean;
  readonly codeAreasChanged: boolean;
  readonly definitionOfReadyFails: boolean;
  readonly spansMultipleProfiles: boolean;
  readonly spansMultipleRepositories: boolean;
  readonly isProductionChange: boolean;
  readonly isMigration: boolean;
  readonly hasCodeConflict: boolean;
  readonly hasBrainConflict: boolean;
};

export type IntakeDepthResult = {
  readonly depth: IntakeDepth;
  readonly reasons: readonly DepthReason[];
};

export const ESCALATION_FINDINGS = [
  'conflict',
  'unknown_linked_document',
  'open_pr_on_same_paths',
] as const;

export type EscalationFinding = (typeof ESCALATION_FINDINGS)[number];

const ESCALATION_REASON: Record<EscalationFinding, DepthReason> = {
  conflict: 'conflict found during intake',
  unknown_linked_document: 'unknown linked document',
  open_pr_on_same_paths: "someone else's open pull request on the same paths",
};

export type DepthActor = 'human' | 'agent' | 'run';

export function compareDepth(left: IntakeDepth, right: IntakeDepth): number {
  return INTAKE_DEPTHS.indexOf(left) - INTAKE_DEPTHS.indexOf(right);
}

function wholeDaysBetween(start: Date, end: Date): number {
  return Math.floor((end.getTime() - start.getTime()) / MS_PER_DAY);
}

function sortReasons(reasons: readonly DepthReason[]): readonly DepthReason[] {
  return [...reasons].sort((left, right) => {
    const leftOrder = REASON_ORDER.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = REASON_ORDER.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder;
  });
}

function maxDepth(depths: readonly IntakeDepth[]): IntakeDepth {
  return depths.reduce((current, candidate) =>
    compareDepth(candidate, current) > 0 ? candidate : current,
  );
}

function deepTriggerReasons(input: ComputeIntakeDepthInput): DepthReason[] {
  const reasons: DepthReason[] = [];
  if (input.definitionOfReadyFails) {
    reasons.push('definition of ready fails');
  }
  if (input.spansMultipleProfiles) {
    reasons.push('spans multiple profiles');
  }
  if (input.spansMultipleRepositories) {
    reasons.push('spans multiple repositories');
  }
  if (input.isProductionChange) {
    reasons.push('production change');
  }
  if (input.isMigration) {
    reasons.push('migration');
  }
  if (input.hasCodeConflict) {
    reasons.push('conflicts with code');
  }
  if (input.hasBrainConflict) {
    reasons.push('conflicts with brain');
  }
  return reasons;
}

function standardTriggerReasons(input: ComputeIntakeDepthInput): DepthReason[] {
  const reasons: DepthReason[] = [];
  if (input.hasSpecDrift) {
    reasons.push('spec drifted');
  }
  if (input.hasNewComments) {
    reasons.push('new comments since publishing or last intake');
  }
  if (input.hasNewLinks) {
    reasons.push('new links since publishing or last intake');
  }
  if (wholeDaysBetween(input.anchorInstant, input.asOf) > input.standardAfterDays) {
    reasons.push('waited longer than the standard threshold since publishing or last intake');
  }
  if (input.codeAreasChanged) {
    reasons.push('code areas changed since publishing or last intake');
  }
  return reasons;
}

export function computeIntakeDepth(input: ComputeIntakeDepthInput): IntakeDepthResult {
  const reasons: DepthReason[] = [];
  const depthCandidates: IntakeDepth[] = [];

  if (input.origin === 'imported') {
    reasons.push('not created by Ticket Studio');
    depthCandidates.push(maxDepth([input.importedMinimumDepth, 'standard']));
  }

  if (input.origin === 'local') {
    reasons.push('local work item without a ticket');
    depthCandidates.push('standard');
  }

  const deepReasons = deepTriggerReasons(input);
  if (deepReasons.length > 0) {
    reasons.push(...deepReasons);
    depthCandidates.push('deep');
  }

  if (input.origin === 'studio') {
    const standardReasons = standardTriggerReasons(input);
    if (standardReasons.length > 0) {
      reasons.push(...standardReasons);
      depthCandidates.push('standard');
    } else if (deepReasons.length === 0) {
      depthCandidates.push('baseline');
    }
  }

  const depth =
    depthCandidates.length === 0 ? ('baseline' as IntakeDepth) : maxDepth(depthCandidates);

  return {
    depth,
    reasons: sortReasons([...new Set(reasons)]),
  };
}

export function escalateDepth(
  current: IntakeDepth,
  findings: readonly EscalationFinding[],
): IntakeDepthResult {
  if (findings.length === 0) {
    return { depth: current, reasons: [] };
  }
  const reasons = sortReasons(findings.map((finding) => ESCALATION_REASON[finding]));
  if (compareDepth(current, 'deep') >= 0) {
    return { depth: 'deep', reasons };
  }
  return { depth: 'deep', reasons };
}

export function raiseDepth(current: IntakeDepth): IntakeDepth {
  const index = INTAKE_DEPTHS.indexOf(current);
  if (index < 0 || index >= INTAKE_DEPTHS.length - 1) {
    return 'deep';
  }
  return INTAKE_DEPTHS[index + 1] as IntakeDepth;
}

export type LowerDepthInput = {
  readonly actor: DepthActor;
  readonly current: IntakeDepth;
  readonly target: IntakeDepth;
  readonly origin: WorkOrigin;
  readonly reason: string;
};

export function lowerDepth(
  input: LowerDepthInput,
): Result<{ readonly depth: IntakeDepth; readonly reason: string }, AppError> {
  if (input.actor === 'agent' || input.actor === 'run') {
    return err(appError('forbidden', 'agents and runs cannot lower intake depth'));
  }
  if (input.reason.trim().length === 0) {
    return err(appError('validation_failed', 'lowering depth requires a non-empty reason'));
  }
  if (compareDepth(input.target, input.current) >= 0) {
    return err(appError('validation_failed', 'target depth must be lower than the current depth'));
  }
  if (compareDepth(input.target, 'baseline') < 0) {
    return err(appError('validation_failed', 'depth cannot go below baseline'));
  }
  if (input.origin === 'imported' && compareDepth(input.target, 'standard') < 0) {
    return err(appError('validation_failed', 'imported tickets cannot be lowered below standard'));
  }
  return ok({ depth: input.target, reason: input.reason.trim() });
}

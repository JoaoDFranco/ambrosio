// SPDX-License-Identifier: Apache-2.0
// Knowledge unit status transitions, supersession, and restoration.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import {
  CONTENT_CHANGE_KINDS,
  isHumanActor,
  type ChangeKind,
  type KuRevision,
  type ReviewStatus,
} from './revision';
import type { KnowledgeUnit, UnitStatus } from './unit';

const PROPOSED_TARGETS: readonly UnitStatus[] = ['accepted', 'rejected'];

function cloneUnit(unit: KnowledgeUnit, patch: Partial<KnowledgeUnit>): KnowledgeUnit {
  return Object.freeze({ ...unit, ...patch });
}

function validateDecisionRevision(
  revision: KuRevision,
  unit: KnowledgeUnit,
  expectedStatus: ReviewStatus,
  expectedChangeKind?: ChangeKind,
): Result<void, AppError> {
  if (revision.unitId !== unit.id) {
    return err(appError('invariant_violated', 'revision does not belong to this unit'));
  }
  if (revision.reviewStatus !== expectedStatus) {
    return err(appError('invariant_violated', 'revision review status does not match transition'));
  }
  if (revision.reviewedBy === null || revision.reviewedAt === null) {
    return err(appError('invariant_violated', 'revision requires a recorded human decision'));
  }
  if (!isHumanActor(revision.reviewedBy)) {
    return err(appError('forbidden', 'revision decision must come from a human'));
  }
  if (expectedChangeKind !== undefined && revision.changeKind !== expectedChangeKind) {
    return err(appError('invariant_violated', 'revision change kind does not match transition'));
  }
  return ok(undefined);
}

export type TransitionContext = {
  readonly statusRevision?: KuRevision;
  readonly restoreRevision?: KuRevision;
  /** Successor unit; required when an accepted unit moves to superseded. */
  readonly successor?: KnowledgeUnit;
};

/** Applies an allowed unit status transition. */
export function transitionUnit(
  unit: KnowledgeUnit,
  next: UnitStatus,
  context?: TransitionContext,
): Result<KnowledgeUnit, AppError> {
  if (unit.status === next) {
    return err(appError('invariant_violated', 'transition to the same status is not allowed'));
  }
  switch (unit.status) {
    case 'proposed': {
      if (!PROPOSED_TARGETS.includes(next)) {
        return err(appError('invariant_violated', 'transition from proposed is not allowed'));
      }
      if (context?.statusRevision === undefined) {
        return err(
          appError('invariant_violated', 'proposed transitions require a decided revision'),
        );
      }
      if (next === 'accepted') {
        const acceptedCheck = validateDecisionRevision(context.statusRevision, unit, 'accepted');
        if (!acceptedCheck.ok) {
          return acceptedCheck;
        }
        if (!CONTENT_CHANGE_KINDS.includes(context.statusRevision.changeKind)) {
          return err(
            appError('invariant_violated', 'acceptance requires a content revision decision'),
          );
        }
        return ok(
          cloneUnit(unit, {
            status: 'accepted',
            currentRevisionId: context.statusRevision.id,
          }),
        );
      }
      const rejectedCheck = validateDecisionRevision(context.statusRevision, unit, 'rejected');
      if (!rejectedCheck.ok) {
        return rejectedCheck;
      }
      return ok(cloneUnit(unit, { status: 'rejected' }));
    }
    case 'accepted': {
      if (next === 'deprecated') {
        if (context?.statusRevision === undefined) {
          return err(appError('invariant_violated', 'deprecation requires a deprecate revision'));
        }
        const deprecateCheck = validateDecisionRevision(
          context.statusRevision,
          unit,
          'accepted',
          'deprecate',
        );
        if (!deprecateCheck.ok) {
          return deprecateCheck;
        }
        return ok(
          cloneUnit(unit, { status: 'deprecated', currentRevisionId: context.statusRevision.id }),
        );
      }
      if (next === 'superseded') {
        if (context?.statusRevision === undefined || context.successor === undefined) {
          return err(
            appError(
              'invariant_violated',
              'supersession requires a supersede revision and a successor unit',
            ),
          );
        }
        const successor = context.successor;
        if (unit.id === successor.id) {
          return err(appError('validation_failed', 'a unit cannot supersede itself'));
        }
        if (unit.workspaceId !== successor.workspaceId) {
          return err(appError('validation_failed', 'successor must live in the same workspace'));
        }
        if (successor.supersededBy === unit.id) {
          return err(appError('validation_failed', 'supersession would create a direct cycle'));
        }
        const supersedeCheck = validateDecisionRevision(
          context.statusRevision,
          unit,
          'accepted',
          'supersede',
        );
        if (!supersedeCheck.ok) {
          return supersedeCheck;
        }
        return ok(
          cloneUnit(unit, {
            status: 'superseded',
            supersededBy: successor.id,
            currentRevisionId: context.statusRevision.id,
          }),
        );
      }
      return err(
        appError('invariant_violated', 'accepted units can only be deprecated or superseded'),
      );
    }
    case 'deprecated':
    case 'superseded': {
      if (next !== 'accepted') {
        return err(
          appError('invariant_violated', 'deprecated or superseded units can only be restored'),
        );
      }
      if (context?.restoreRevision === undefined) {
        return err(appError('invariant_violated', 'restore requires a restore revision'));
      }
      const restoreCheck = validateDecisionRevision(
        context.restoreRevision,
        unit,
        'accepted',
        'restore',
      );
      if (!restoreCheck.ok) {
        return restoreCheck;
      }
      return ok(
        cloneUnit(unit, {
          status: 'accepted',
          supersededBy: null,
          currentRevisionId: context.restoreRevision.id,
        }),
      );
    }
    case 'rejected':
      return err(appError('invariant_violated', 'rejected status is terminal'));
    default:
      assertNever(unit.status);
  }
}

/** Marks a unit deprecated while keeping history intact. */
export function deprecate(
  unit: KnowledgeUnit,
  revision: KuRevision,
): Result<KnowledgeUnit, AppError> {
  return transitionUnit(unit, 'deprecated', { statusRevision: revision });
}

/** Restores a deprecated or superseded unit through an accepted restore revision. */
export function restore(
  unit: KnowledgeUnit,
  revision: KuRevision,
): Result<KnowledgeUnit, AppError> {
  return transitionUnit(unit, 'accepted', { restoreRevision: revision });
}

/** Supersede validation and successor linkage without hard deletion. */
export function supersede(
  unit: KnowledgeUnit,
  successor: KnowledgeUnit,
  revision: KuRevision,
): Result<KnowledgeUnit, AppError> {
  return transitionUnit(unit, 'superseded', { statusRevision: revision, successor });
}

// SPDX-License-Identifier: Apache-2.0
// Generic external-write outcome states for Slack and GitHub, including outbox send and unknown-result handling.

import { appError, assertNever, type AppError, type Result, err, ok } from '@ambrosio/kernel';

export type ExternalWriteState = 'pending' | 'in-flight' | 'succeeded' | 'failed' | 'unknown';

export type ProviderOperationState = 'pending' | 'in-flight' | 'succeeded' | 'failed';

export type ExternalWriteOutcome =
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'rejected'; readonly statusCode: number; readonly beforeSideEffect: boolean }
  | { readonly kind: 'indeterminate'; readonly sent: boolean };

export type UnknownLookup = 'found' | 'not_found' | 'ambiguous';

export interface ResolveUnknownResult {
  readonly next: ExternalWriteState;
  readonly needsConfirmation: boolean;
  readonly retryAllowed: boolean;
}

export interface WriteStep {
  readonly id: string;
  readonly label: string;
  readonly state: ExternalWriteState;
}

export type WriteSequenceSummary =
  | { readonly kind: 'complete'; readonly succeededStepIds: readonly string[] }
  | {
      readonly kind: 'stopped';
      readonly stoppedAtStepId: string;
      readonly reason: 'failed' | 'unknown' | 'not_started';
      readonly succeededStepIds: readonly string[];
      readonly cleanupChecklist: readonly string[];
      readonly compensatingDeletes: readonly [];
    };

export function classifyOutcome(outcome: ExternalWriteOutcome): ExternalWriteState {
  switch (outcome.kind) {
    case 'confirmed':
      return 'succeeded';
    case 'rejected': {
      const isClientError = outcome.statusCode >= 400 && outcome.statusCode < 500;
      if (isClientError && outcome.beforeSideEffect) {
        return 'failed';
      }
      return 'unknown';
    }
    case 'indeterminate':
      return outcome.sent ? 'unknown' : 'failed';
    default:
      return assertNever(outcome);
  }
}

export function canRetry(state: ExternalWriteState): boolean {
  return state === 'pending' || state === 'failed';
}

export function resolveUnknownOutcome(
  state: ExternalWriteState,
  lookup: UnknownLookup,
): Result<ResolveUnknownResult, AppError> {
  if (state !== 'unknown') {
    return err(appError('conflict', 'resolveUnknownOutcome applies only to unknown state'));
  }
  switch (lookup) {
    case 'found':
      return ok({
        next: 'succeeded',
        needsConfirmation: true,
        retryAllowed: false,
      });
    case 'not_found':
      return ok({
        next: 'failed',
        needsConfirmation: false,
        retryAllowed: true,
      });
    case 'ambiguous':
      return ok({
        next: 'unknown',
        needsConfirmation: true,
        retryAllowed: false,
      });
    default:
      return assertNever(lookup);
  }
}

/** Maps generic write state to the states persisted for ticket-provider operations; unknown becomes in-flight pending recovery. */
export function toProviderOperationState(state: ExternalWriteState): {
  readonly state: ProviderOperationState;
  readonly needsRecoveryConfirmation: boolean;
} {
  if (state === 'unknown') {
    return { state: 'in-flight', needsRecoveryConfirmation: true };
  }
  if (state === 'in-flight') {
    return { state: 'in-flight', needsRecoveryConfirmation: false };
  }
  return { state, needsRecoveryConfirmation: false };
}

export function summariseWriteSequence(steps: readonly WriteStep[]): WriteSequenceSummary {
  const succeededStepIds: string[] = [];
  for (const step of steps) {
    if (step.state === 'failed') {
      return {
        kind: 'stopped',
        stoppedAtStepId: step.id,
        reason: 'failed',
        succeededStepIds,
        cleanupChecklist: [`Review created resources after step "${step.label}" failed`],
        compensatingDeletes: [],
      };
    }
    if (step.state === 'unknown' || step.state === 'in-flight') {
      return {
        kind: 'stopped',
        stoppedAtStepId: step.id,
        reason: 'unknown',
        succeededStepIds,
        cleanupChecklist: [`Confirm whether step "${step.label}" completed before continuing`],
        compensatingDeletes: [],
      };
    }
    if (step.state === 'pending') {
      return {
        kind: 'stopped',
        stoppedAtStepId: step.id,
        reason: 'not_started',
        succeededStepIds,
        cleanupChecklist: [`Step "${step.label}" has not run yet`],
        compensatingDeletes: [],
      };
    }
    if (step.state === 'succeeded') {
      succeededStepIds.push(step.id);
      continue;
    }
    return assertNever(step.state);
  }
  return { kind: 'complete', succeededStepIds };
}

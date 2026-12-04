// SPDX-License-Identifier: Apache-2.0
// Source event rules: which upstream changes are recorded, classification direction and purge authority.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { Classification, SourceEventActor, SourceEventKind } from '@ambrosio/schemas';

import { CLASSIFICATION_RANK } from './effective-classification';

export type UpstreamChange = {
  readonly ownerAction: boolean;
  readonly retentionExpiry: boolean;
  readonly kind: SourceEventKind;
};

/**
 * An upstream retention expiry (for example a recording platform deleting old files) is not a
 * deletion decision by the owner, so it is ignored instead of withdrawing knowledge.
 */
export function classifyUpstreamChange(input: UpstreamChange): 'record' | 'ignore' {
  switch (input.kind) {
    case 'deleted':
      return input.retentionExpiry && !input.ownerAction ? 'ignore' : 'record';
    case 'corrected':
    case 'reclassified':
    case 'access_narrowed':
    case 'purged':
      return 'record';
    default:
      return assertNever(input.kind);
  }
}

/** True when `next` is less restrictive than `current`; classification only tightens. */
export function looserThan(next: Classification, current: Classification): boolean {
  return CLASSIFICATION_RANK[next] < CLASSIFICATION_RANK[current];
}

export const PURGE_APPROVAL_ACTION = 'privacy.purge';

/** Only the owner holding a privacy purge approval may ask for a purge. */
export function canPurge(
  actor: SourceEventActor,
  approval: { readonly action: string } | null,
): Result<void, AppError> {
  if (actor !== 'owner') {
    return err(appError('forbidden', 'only the owner may purge a source'));
  }
  if (approval === null || approval.action !== PURGE_APPROVAL_ACTION) {
    return err(appError('approval_required', 'a purge needs a privacy purge approval'));
  }
  return ok(undefined);
}

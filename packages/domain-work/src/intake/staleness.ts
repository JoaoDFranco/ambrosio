// SPDX-License-Identifier: Apache-2.0
// Dossier input fingerprints and staleness scheduling.

import { diffMinutes } from '@ambrosio/kernel';

import type { WorkItemState } from '../work-item';

export const STALENESS_CHECK_MINUTES = 15;

export const STALENESS_REASONS = [
  'ticket_changed',
  'new_comment',
  'answers_changed',
  'sources_changed',
  'brain_watermark_changed',
  'repository_sha_changed',
] as const;
export type StalenessReason = (typeof STALENESS_REASONS)[number];

export type DossierInputs = {
  readonly ticketSnapshotHash: string;
  readonly commentsHash: string;
  readonly answersHash: string;
  readonly sourcesHash: string;
  readonly brainWatermark: number;
  readonly repositoryShas: Readonly<Record<string, string>>;
};

export type DossierStaleness = {
  readonly isStale: boolean;
  readonly reasons: readonly StalenessReason[];
};

const ACTIVE_WORK_ITEM_STATES: ReadonlySet<WorkItemState> = new Set([
  'intake',
  'planned',
  'running',
]);

function repositoryShasEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (let index = 0; index < leftKeys.length; index += 1) {
    const leftKey = leftKeys[index];
    const rightKey = rightKeys[index];
    if (leftKey === undefined || rightKey === undefined || leftKey !== rightKey) {
      return false;
    }
    if (left[leftKey] !== right[rightKey]) {
      return false;
    }
  }
  return true;
}

export function computeDossierStaleness(
  recorded: DossierInputs,
  current: DossierInputs,
): DossierStaleness {
  const reasons: StalenessReason[] = [];
  if (recorded.ticketSnapshotHash !== current.ticketSnapshotHash) {
    reasons.push('ticket_changed');
  }
  if (recorded.commentsHash !== current.commentsHash) {
    reasons.push('new_comment');
  }
  if (recorded.answersHash !== current.answersHash) {
    reasons.push('answers_changed');
  }
  if (recorded.sourcesHash !== current.sourcesHash) {
    reasons.push('sources_changed');
  }
  if (recorded.brainWatermark !== current.brainWatermark) {
    reasons.push('brain_watermark_changed');
  }
  if (!repositoryShasEqual(recorded.repositoryShas, current.repositoryShas)) {
    reasons.push('repository_sha_changed');
  }
  return { isStale: reasons.length > 0, reasons };
}

export function canReuseDossier(recorded: DossierInputs, current: DossierInputs): boolean {
  return !computeDossierStaleness(recorded, current).isStale;
}

export type StalenessCheckInput = {
  readonly lastCheckedAt: Date | null;
  readonly now: Date;
  readonly workItemState: WorkItemState;
  readonly atStepBoundary: boolean;
};

export function isStalenessCheckDue(input: StalenessCheckInput): boolean {
  if (!ACTIVE_WORK_ITEM_STATES.has(input.workItemState)) {
    return false;
  }
  if (input.atStepBoundary) {
    return true;
  }
  if (input.lastCheckedAt === null) {
    return true;
  }
  return diffMinutes(input.now, input.lastCheckedAt) >= STALENESS_CHECK_MINUTES;
}

// SPDX-License-Identifier: Apache-2.0
// Adaptive PR polling intervals for the sync engine.

import { type SettingValue } from '@ambrosio/schemas';

export type PrPollSettings = {
  readonly 'prsync.activeIntervalSec': SettingValue<'prsync.activeIntervalSec'>;
  readonly 'prsync.idleIntervalMin': SettingValue<'prsync.idleIntervalMin'>;
  readonly 'prsync.postMergeDays': SettingValue<'prsync.postMergeDays'>;
};

export type PrPollInput = {
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly draft: boolean;
  readonly ciState: 'pending' | 'failing' | 'passing';
  readonly reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  readonly mergedAt: Date | null;
  readonly closedAt: Date | null;
};

const DAY_SECONDS = 24 * 60 * 60;

function clampActiveInterval(seconds: number): number {
  if (seconds < 60) {
    return 60;
  }
  if (seconds > 120) {
    return 120;
  }
  return seconds;
}

function isReviewInProgress(input: PrPollInput): boolean {
  return input.reviewDecision === 'REVIEW_REQUIRED' && !input.draft;
}

function isCiActive(input: PrPollInput): boolean {
  return input.ciState === 'pending';
}

function isActiveOpen(input: PrPollInput): boolean {
  return input.state === 'OPEN' && (isCiActive(input) || isReviewInProgress(input));
}

function daysSince(date: Date, now: Date): number {
  const elapsedMs = now.getTime() - date.getTime();
  return elapsedMs / (DAY_SECONDS * 1000);
}

export function nextPollInterval(
  pr: PrPollInput,
  now: Date,
  settings: PrPollSettings,
): number | null {
  if (pr.state === 'CLOSED' && pr.mergedAt === null) {
    // Default chosen: closed unmerged PRs stop polling immediately.
    return null;
  }

  if (pr.state === 'MERGED' || pr.mergedAt !== null) {
    const mergedAt = pr.mergedAt;
    if (mergedAt === null) {
      return null;
    }
    if (daysSince(mergedAt, now) > settings['prsync.postMergeDays']) {
      return null;
    }
    return DAY_SECONDS;
  }

  if (pr.state === 'OPEN') {
    if (isActiveOpen(pr)) {
      return clampActiveInterval(settings['prsync.activeIntervalSec']);
    }
    return settings['prsync.idleIntervalMin'] * 60;
  }

  return null;
}

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { settingDefault } from '@ambrosio/schemas';

import { nextPollInterval, type PrPollInput, type PrPollSettings } from './polling';

const settings: PrPollSettings = {
  'prsync.activeIntervalSec': settingDefault('prsync.activeIntervalSec'),
  'prsync.idleIntervalMin': settingDefault('prsync.idleIntervalMin'),
  'prsync.postMergeDays': settingDefault('prsync.postMergeDays'),
};

function openPr(overrides: Partial<PrPollInput> = {}): PrPollInput {
  return {
    state: 'OPEN',
    draft: false,
    ciState: 'passing',
    reviewDecision: 'APPROVED',
    mergedAt: null,
    closedAt: null,
    ...overrides,
  };
}

describe('nextPollInterval', () => {
  it('polls active PRs every 90 seconds clamped to 60-120 and idle open PRs every 15 minutes', () => {
    expect(
      nextPollInterval(openPr({ ciState: 'pending' }), new Date('2026-01-01T00:00:00Z'), settings),
    ).toBe(90);
    expect(
      nextPollInterval(openPr({ ciState: 'pending' }), new Date('2026-01-01T00:00:00Z'), {
        ...settings,
        'prsync.activeIntervalSec': 59,
      }),
    ).toBe(60);
    expect(
      nextPollInterval(
        openPr({ reviewDecision: 'REVIEW_REQUIRED' }),
        new Date('2026-01-01T00:00:00Z'),
        settings,
      ),
    ).toBe(90);
    expect(nextPollInterval(openPr(), new Date('2026-01-01T00:00:00Z'), settings)).toBe(900);
  });

  it('polls merged PRs daily for seven days then stops and stops closed unmerged PRs', () => {
    const mergedAt = new Date('2026-01-01T00:00:00Z');
    expect(
      nextPollInterval(
        { ...openPr(), state: 'MERGED', mergedAt },
        new Date('2026-01-03T00:00:00Z'),
        settings,
      ),
    ).toBe(86400);
    expect(
      nextPollInterval(
        { ...openPr(), state: 'MERGED', mergedAt },
        new Date('2026-01-10T00:00:00Z'),
        settings,
      ),
    ).toBeNull();
    expect(
      nextPollInterval(
        { ...openPr(), state: 'CLOSED', closedAt: new Date('2026-01-01T00:00:00Z') },
        new Date('2026-01-02T00:00:00Z'),
        settings,
      ),
    ).toBeNull();
  });
});

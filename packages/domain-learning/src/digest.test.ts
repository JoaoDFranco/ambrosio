// SPDX-License-Identifier: Apache-2.0
import { canonicalJson, isErr, isOk } from '@ambrosio/kernel';
import { DIGEST_SECTION_KEYS, type DreamProposal } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  composeDigest,
  DAILY_CARDS_MAX,
  DAILY_CARDS_MIN,
  DIGEST_ACTIONS,
  digestCanonicalJson,
  periodFor,
  type DailyDigestInput,
  type DigestItemDraft,
  type OvernightDigestInput,
  type WeeklyDigestInput,
} from './digest';

function proposal(overrides: Partial<DreamProposal> = {}): DreamProposal {
  return {
    id: 'p1',
    op: 'ADD',
    riskClass: 'B',
    units: ['topic/alpha@r1'],
    evidence: ['run evidence'],
    confidence: 0.9,
    ...overrides,
  };
}

function item(id: string, ref: DigestItemDraft['references'][number]): DigestItemDraft {
  return {
    id,
    statement: `Statement for ${id}`,
    references: [ref],
  };
}

const emptyOvernight = (): OvernightDigestInput => ({
  dream: { shadow: false, proposals: [], shadowProposalCount: 0 },
  ambrosioHealth: [],
  codeDrift: [],
  conflictsAwaitingMe: [],
  preparationForToday: [],
});

const emptyDaily = (asOf: Date): DailyDigestInput => ({
  asOf,
  mergedPrsInWatchedAreas: [],
  prGraph: [],
  myRunsAndReviews: [],
  ticketChangesOnMyTickets: [],
  notesIngested: [],
  dueLearningCards: [],
  suggestedResearchQuestions: [],
});

const emptyWeekly = (): WeeklyDigestInput => ({
  themesOfTheWeek: [],
  knowledgeGrowthByBook: [],
  acceptedAndRejectedProposals: [],
  mostStaleAreas: [],
  learningProgress: [],
  recommendedReading: [],
  retrospectivePatterns: [],
  ecosystemDrift: [],
});

describe('composeDigest section order', () => {
  it('composes overnight, daily and weekly sections in digest order and omits empty sections', () => {
    const overnightInput: OvernightDigestInput = {
      ...emptyOvernight(),
      dream: {
        shadow: false,
        proposals: [
          proposal({ id: 'a1', riskClass: 'A', units: ['u/a@r1'] }),
          proposal({ id: 'b1', riskClass: 'B', units: ['u/b@r1'] }),
        ],
        shadowProposalCount: 0,
      },
      codeDrift: [item('drift1', { kind: 'unit', ref: 'u/drift@r1' })],
      overnightCost: { currency: 'USD', amount: 2 },
    };
    const overnight = composeDigest('overnight', overnightInput, '2026-03-02');
    expect(isOk(overnight)).toBe(true);
    if (!isOk(overnight)) {
      return;
    }
    expect(overnight.value.sections.map((section) => section.key)).toEqual([
      'dreamCycleResults',
      'codeDrift',
      'overnightCost',
    ]);
    expect(overnight.value.sections[0]?.items?.[0]?.id).toBe('a1');
    expect(overnight.value.sections[0]?.items?.[1]?.id).toBe('b1');

    const dailyInput: DailyDigestInput = {
      ...emptyDaily(new Date('2026-03-02T08:00:00.000Z')),
      mergedPrsInWatchedAreas: [item('m1', { kind: 'pr', repo: 'org/repo', number: 1 })],
      myRunsAndReviews: [item('r1', { kind: 'run', id: 'run-1' })],
    };
    const daily = composeDigest('daily', dailyInput, '2026-03-02');
    expect(isOk(daily)).toBe(true);
    if (!isOk(daily)) {
      return;
    }
    expect(daily.value.sections.map((section) => section.key)).toEqual([
      'mergedPrsInWatchedAreas',
      'myRunsAndReviews',
    ]);

    const weeklyInput: WeeklyDigestInput = {
      ...emptyWeekly(),
      themesOfTheWeek: [item('t1', { kind: 'event', id: 'evt-1' })],
      ecosystemDrift: [{ label: 'New skills', count: 2 }],
      weeklyCost: { currency: 'USD', amount: 10 },
    };
    const weekly = composeDigest('weekly', weeklyInput, '2026-W10');
    expect(isOk(weekly)).toBe(true);
    if (!isOk(weekly)) {
      return;
    }
    expect(weekly.value.sections.map((section) => section.key)).toEqual([
      'themesOfTheWeek',
      'ecosystemDrift',
      'weeklyCost',
    ]);
    expect(overnight.value.sections[2]?.statistics).toEqual([{ label: 'USD', value: '2.00' }]);
    expect(DIGEST_SECTION_KEYS.daily).toHaveLength(7);
  });
});

describe('composeDigest reference validation', () => {
  it('returns validation_failed when an item lacks a unit, pull request, run or event reference', () => {
    const input: DailyDigestInput = {
      ...emptyDaily(new Date('2026-03-02T08:00:00.000Z')),
      notesIngested: [{ id: 'orphan', statement: 'No refs', references: [] }],
    };
    const result = composeDigest('daily', input, '2026-03-02');
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.itemId).toBe('orphan');
  });
});

describe('shadow dream and daily learning card cap', () => {
  it('omits dream proposals in shadow mode and caps daily learning cards between three and five', () => {
    const overnightInput: OvernightDigestInput = {
      ...emptyOvernight(),
      dream: {
        shadow: true,
        proposals: [proposal({ id: 'hidden', units: ['u/hidden@r1'] })],
        shadowProposalCount: 7,
      },
    };
    const overnight = composeDigest('overnight', overnightInput, '2026-03-02');
    expect(isOk(overnight)).toBe(true);
    if (!isOk(overnight)) {
      return;
    }
    const dreamSection = overnight.value.sections.find(
      (section) => section.key === 'dreamCycleResults',
    );
    expect(dreamSection?.items).toBeUndefined();
    expect(dreamSection?.statistics).toEqual([{ label: 'Shadow mode proposals', value: '7' }]);

    const now = new Date('2026-03-02T08:00:00.000Z');
    const cards = Array.from({ length: 8 }, (_, index) => ({
      id: `card-${index}`,
      statement: `Review card ${index}`,
      references: [{ kind: 'unit' as const, ref: `topic/card-${index}@r1` }],
      dueAt: new Date(now.getTime() - index * 60_000).toISOString(),
    }));
    const dailyInput: DailyDigestInput = {
      ...emptyDaily(now),
      dueLearningCards: cards,
    };
    const daily = composeDigest('daily', dailyInput, '2026-03-02');
    expect(isOk(daily)).toBe(true);
    if (!isOk(daily)) {
      return;
    }
    const learningSection = daily.value.sections.find((section) => section.key === 'learningCards');
    expect(learningSection?.items).toHaveLength(DAILY_CARDS_MAX);
    expect(DAILY_CARDS_MIN).toBe(3);

    const twoCards = cards.slice(0, 2);
    const smallDaily = composeDigest(
      'daily',
      { ...emptyDaily(now), dueLearningCards: twoCards },
      '2026-03-02',
    );
    expect(isOk(smallDaily)).toBe(true);
    if (!isOk(smallDaily)) {
      return;
    }
    const smallSection = smallDaily.value.sections.find(
      (section) => section.key === 'learningCards',
    );
    expect(smallSection?.items).toHaveLength(2);
  });
});

describe('periodFor and deterministic composition', () => {
  it('returns ISO week for weekly digests and keeps composition byte-identical', () => {
    const utcWeek = periodFor('weekly', new Date('2025-12-28T10:00:00.000Z'), 'UTC');
    const lineIslandsWeek = periodFor(
      'weekly',
      new Date('2025-12-28T10:00:00.000Z'),
      'Pacific/Kiritimati',
    );
    expect(isOk(utcWeek)).toBe(true);
    expect(isOk(lineIslandsWeek)).toBe(true);
    if (!isOk(utcWeek) || !isOk(lineIslandsWeek)) {
      return;
    }
    expect(utcWeek.value).toBe('2025-W52');
    expect(lineIslandsWeek.value).toBe('2026-W01');

    const dailyUtc = periodFor('daily', new Date('2026-03-01T23:30:00.000Z'), 'UTC');
    const dailyTokyo = periodFor('daily', new Date('2026-03-01T23:30:00.000Z'), 'Asia/Tokyo');
    expect(isOk(dailyUtc)).toBe(true);
    expect(isOk(dailyTokyo)).toBe(true);
    if (!isOk(dailyUtc) || !isOk(dailyTokyo)) {
      return;
    }
    expect(dailyUtc.value).toBe('2026-03-01');
    expect(dailyTokyo.value).toBe('2026-03-02');

    const input: DailyDigestInput = {
      ...emptyDaily(new Date('2026-03-02T08:00:00.000Z')),
      notesIngested: [item('n1', { kind: 'unit', ref: 'note/one@r2' })],
    };
    const first = composeDigest('daily', input, '2026-03-02');
    const second = composeDigest('daily', input, '2026-03-02');
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    expect(digestCanonicalJson(first.value)).toBe(digestCanonicalJson(second.value));
    expect(digestCanonicalJson(first.value)).toBe(canonicalJson(first.value));
  });
});

describe('composeDigest proposal actions and risk-class grouping', () => {
  it('offers accept, edit and reject only on proposal items', () => {
    const overnightInput: OvernightDigestInput = {
      ...emptyOvernight(),
      dream: {
        shadow: false,
        proposals: [proposal({ id: 'p1', units: ['topic/proposal@r1'] })],
        shadowProposalCount: 0,
      },
      codeDrift: [item('drift', { kind: 'unit', ref: 'topic/drift@r1' })],
    };
    const result = composeDigest('overnight', overnightInput, '2026-03-02');
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const dreamItem = result.value.sections[0]?.items?.[0];
    const driftItem = result.value.sections.find((section) => section.key === 'codeDrift')
      ?.items?.[0];
    expect(dreamItem?.actions).toEqual([
      'accept',
      'edit',
      'reject',
      'open_in_book',
      'explain_more',
      'research_this',
      'write_note',
    ]);
    expect(driftItem?.actions).toEqual([
      'open_in_book',
      'explain_more',
      'research_this',
      'write_note',
    ]);
    expect(DIGEST_ACTIONS).toContain('accept');
  });

  it('keeps risk class A before B when references sort the other way', () => {
    const overnightInput: OvernightDigestInput = {
      ...emptyOvernight(),
      dream: {
        shadow: false,
        proposals: [
          proposal({
            id: 'class-b',
            riskClass: 'B',
            units: ['topic/aaa@r1'],
          }),
          proposal({
            id: 'class-a',
            riskClass: 'A',
            units: ['topic/zzz@r9'],
          }),
        ],
        shadowProposalCount: 0,
      },
    };
    const result = composeDigest('overnight', overnightInput, '2026-03-02');
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const ids = result.value.sections[0]?.items?.map((entry) => entry.id);
    expect(ids).toEqual(['class-a', 'class-b']);
  });
});

describe('composeDigest ambrosio health', () => {
  it('includes health items alongside dream proposals in the overnight dream section', () => {
    const overnightInput: OvernightDigestInput = {
      ...emptyOvernight(),
      dream: {
        shadow: false,
        proposals: [proposal({ id: 'p1', units: ['topic/p@r1'] })],
        shadowProposalCount: 0,
      },
      ambrosioHealth: [item('health1', { kind: 'event', id: 'sync-error-1' })],
    };
    const result = composeDigest('overnight', overnightInput, '2026-03-02');
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const dreamItems = result.value.sections[0]?.items;
    expect(dreamItems?.map((entry) => entry.id)).toEqual(['health1', 'p1']);
  });

  it('returns validation_failed when a health item lacks references', () => {
    const overnightInput: OvernightDigestInput = {
      ...emptyOvernight(),
      dream: {
        shadow: false,
        proposals: [],
        shadowProposalCount: 0,
      },
      ambrosioHealth: [{ id: 'orphan-health', statement: 'No refs', references: [] }],
    };
    const result = composeDigest('overnight', overnightInput, '2026-03-02');
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.itemId).toBe('orphan-health');
  });
});

describe('periodFor local time zone boundaries', () => {
  it('uses Europe/Lisbon local date separately from UTC near midnight UTC', () => {
    const instant = new Date('2025-06-29T23:30:00.000Z');
    const utc = periodFor('daily', instant, 'UTC');
    const lisbon = periodFor('daily', instant, 'Europe/Lisbon');
    expect(isOk(utc)).toBe(true);
    expect(isOk(lisbon)).toBe(true);
    if (!isOk(utc) || !isOk(lisbon)) {
      return;
    }
    expect(utc.value).toBe('2025-06-29');
    expect(lisbon.value).toBe('2025-06-30');
  });

  it('uses Europe/Lisbon ISO week separately from UTC near midnight UTC', () => {
    const instant = new Date('2025-06-29T23:30:00.000Z');
    const utc = periodFor('weekly', instant, 'UTC');
    const lisbon = periodFor('weekly', instant, 'Europe/Lisbon');
    expect(isOk(utc)).toBe(true);
    expect(isOk(lisbon)).toBe(true);
    if (!isOk(utc) || !isOk(lisbon)) {
      return;
    }
    expect(utc.value).toBe('2025-W26');
    expect(lisbon.value).toBe('2025-W27');
  });
});

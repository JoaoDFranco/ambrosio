// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  STALENESS_CHECK_MINUTES,
  canReuseDossier,
  computeDossierStaleness,
  isStalenessCheckDue,
  type DossierInputs,
} from './staleness';

function baseInputs(overrides: Partial<DossierInputs> = {}): DossierInputs {
  return {
    ticketSnapshotHash: 'snap-a',
    commentsHash: 'comments-a',
    answersHash: 'answers-a',
    sourcesHash: 'sources-a',
    brainWatermark: 1,
    repositoryShas: { 'acme/app': 'a'.repeat(40) },
    ...overrides,
  };
}

describe('computeDossierStaleness', () => {
  it('marks stale with matching reasons when the ticket, comments, answers or sources change', () => {
    const recorded = baseInputs();
    expect(
      computeDossierStaleness(recorded, baseInputs({ ticketSnapshotHash: 'snap-b' })).reasons,
    ).toEqual(['ticket_changed']);
    expect(
      computeDossierStaleness(recorded, baseInputs({ commentsHash: 'comments-b' })).reasons,
    ).toEqual(['new_comment']);
    expect(
      computeDossierStaleness(recorded, baseInputs({ answersHash: 'answers-b' })).reasons,
    ).toEqual(['answers_changed']);
    expect(
      computeDossierStaleness(recorded, baseInputs({ sourcesHash: 'sources-b' })).reasons,
    ).toEqual(['sources_changed']);
  });

  it('allows dossier reuse when inputs are unchanged and blocks reuse when a repository SHA moves', () => {
    const recorded = baseInputs();
    expect(canReuseDossier(recorded, baseInputs())).toBe(true);
    expect(
      canReuseDossier(recorded, baseInputs({ repositoryShas: { 'acme/app': 'b'.repeat(40) } })),
    ).toBe(false);
  });

  it('marks brain watermark and repository SHA changes with their matching reasons', () => {
    const recorded = baseInputs();
    expect(
      computeDossierStaleness(recorded, baseInputs({ brainWatermark: 2 })).reasons,
    ).toEqual(['brain_watermark_changed']);
    expect(
      computeDossierStaleness(
        recorded,
        baseInputs({ repositoryShas: { 'acme/other': 'c'.repeat(40) } }),
      ).reasons,
    ).toEqual(['repository_sha_changed']);
  });
});

describe('isStalenessCheckDue', () => {
  const now = new Date('2026-03-01T12:00:00.000Z');

  it('is due every fifteen minutes only in intake, planned and running states', () => {
    const lastChecked = new Date('2026-03-01T11:40:00.000Z');
    expect(
      isStalenessCheckDue({
        lastCheckedAt: lastChecked,
        now,
        workItemState: 'intake',
        atStepBoundary: false,
      }),
    ).toBe(true);
    expect(
      isStalenessCheckDue({
        lastCheckedAt: new Date('2026-03-01T11:50:00.000Z'),
        now,
        workItemState: 'planned',
        atStepBoundary: false,
      }),
    ).toBe(false);
    expect(
      isStalenessCheckDue({
        lastCheckedAt: lastChecked,
        now,
        workItemState: 'done',
        atStepBoundary: false,
      }),
    ).toBe(false);
    expect(STALENESS_CHECK_MINUTES).toBe(15);
  });

  it('is due at a step boundary without waiting fifteen minutes', () => {
    expect(
      isStalenessCheckDue({
        lastCheckedAt: new Date('2026-03-01T11:59:00.000Z'),
        now,
        workItemState: 'running',
        atStepBoundary: true,
      }),
    ).toBe(true);
  });
});

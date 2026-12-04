// SPDX-License-Identifier: Apache-2.0
import { settingDefault } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  computeIntakeDepth,
  escalateDepth,
  lowerDepth,
  type ComputeIntakeDepthInput,
} from './depth';

function baseInput(overrides: Partial<ComputeIntakeDepthInput> = {}): ComputeIntakeDepthInput {
  return {
    origin: 'studio',
    importedMinimumDepth: 'deep',
    standardAfterDays: 14,
    asOf: new Date('2026-02-01T12:00:00.000Z'),
    anchorInstant: new Date('2026-01-20T12:00:00.000Z'),
    hasSpecDrift: false,
    hasNewComments: false,
    hasNewLinks: false,
    codeAreasChanged: false,
    definitionOfReadyFails: false,
    spansMultipleProfiles: false,
    spansMultipleRepositories: false,
    isProductionChange: false,
    isMigration: false,
    hasCodeConflict: false,
    hasBrainConflict: false,
    ...overrides,
  };
}

describe('computeIntakeDepth', () => {
  it('treats an unchanged studio ticket as baseline and an imported ticket as deep with reasons', () => {
    const studio = computeIntakeDepth(baseInput());
    expect(studio.depth).toBe('baseline');
    expect(studio.reasons).toEqual([]);

    const imported = computeIntakeDepth(
      baseInput({
        origin: 'imported',
      }),
    );
    expect(imported.depth).toBe('deep');
    expect(imported.reasons).toEqual(['not created by Ticket Studio']);
  });

  it('uses standard when a studio ticket waited more than fourteen days or gained comments, and for local items', () => {
    const waited = computeIntakeDepth(
      baseInput({
        anchorInstant: new Date('2026-01-01T00:00:00.000Z'),
        asOf: new Date('2026-01-16T00:00:00.000Z'),
      }),
    );
    expect(waited.depth).toBe('standard');
    expect(waited.reasons).toContain(
      'waited longer than the standard threshold since publishing or last intake',
    );

    const comments = computeIntakeDepth(baseInput({ hasNewComments: true }));
    expect(comments.depth).toBe('standard');
    expect(comments.reasons).toContain('new comments since publishing or last intake');

    const local = computeIntakeDepth(baseInput({ origin: 'local' }));
    expect(local.depth).toBe('standard');
    expect(local.reasons).toContain('local work item without a ticket');
  });

  it('does not treat exactly fourteen elapsed days as past the standard threshold', () => {
    const onThreshold = computeIntakeDepth(
      baseInput({
        anchorInstant: new Date('2026-01-01T00:00:00.000Z'),
        asOf: new Date('2026-01-15T00:00:00.000Z'),
      }),
    );
    expect(onThreshold.depth).toBe('baseline');
  });
});

describe('escalateDepth', () => {
  it('escalates a baseline intake that finds someone else open pull request on the same paths to deep', () => {
    const result = escalateDepth('baseline', ['open_pr_on_same_paths']);
    expect(result.depth).toBe('deep');
    expect(result.reasons).toEqual(["someone else's open pull request on the same paths"]);
  });
});

describe('lowerDepth', () => {
  it('forbids agents from lowering depth and requires a reason to lower imported tickets to standard', () => {
    expect(
      lowerDepth({
        actor: 'agent',
        current: 'deep',
        target: 'standard',
        origin: 'imported',
        reason: 'I wrote it in the tracker an hour ago',
      }).ok,
    ).toBe(false);

    expect(
      lowerDepth({
        actor: 'human',
        current: 'deep',
        target: 'standard',
        origin: 'imported',
        reason: '   ',
      }).ok,
    ).toBe(false);

    const allowed = lowerDepth({
      actor: 'human',
      current: 'deep',
      target: 'standard',
      origin: 'imported',
      reason: 'I wrote it in the tracker an hour ago',
    });
    expect(allowed.ok && allowed.value.depth).toBe('standard');

    expect(
      lowerDepth({
        actor: 'human',
        current: 'deep',
        target: 'baseline',
        origin: 'imported',
        reason: 'try baseline',
      }).ok,
    ).toBe(false);
  });
});

describe('computeIntakeDepth determinism', () => {
  it('returns identical depth and reasons for identical input', () => {
    const input = baseInput({ hasNewComments: true, hasSpecDrift: true });
    expect(computeIntakeDepth(input)).toEqual(computeIntakeDepth(input));
  });
});

describe('compareDepth and settings defaults', () => {
  it('reads imported minimum depth from settings defaults when callers pass them through', () => {
    const minimum = settingDefault('intake.importedMinimumDepth');
    expect(minimum).toBe('deep');
  });
});

// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  AcceptanceFileSchema,
  EVAL_ARMS,
  GOLDEN_STRATA,
  GoldenQuestionSchema,
  JevEvalRubricResultSchema,
  PROBE_KINDS,
  SourceLocatorSchema,
} from './eval-schemas';
import { validate } from '../validate';

const SPAN_HASH = 'a'.repeat(64);
const UUID = '00000000-0000-4000-8000-000000000001';

function question(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: UUID,
    stratum: 'current',
    scope: 'scope-1',
    asOf: '2026-01-10T00:00:00.000Z',
    split: 'held-out',
    origin: 'intake',
    question: 'What is the retention period?',
    goldUnitKeys: ['unit-1'],
    goldEvidence: [{ locator: 'gh:acme/brain@abcdef1:docs/a.md#L1-L4', spanSha256: SPAN_HASH }],
    canary: `amb-canary-${UUID}`,
    status: 'confirmed',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('evaluation schemas', () => {
  it('accepts a golden question that names evidence by locator and hash', () => {
    expect(validate(GoldenQuestionSchema, question()).ok).toBe(true);
  });

  it('rejects gold evidence that carries a text field', () => {
    const withText = question({
      goldEvidence: [
        { locator: 'gh:acme/brain@abcdef1:docs/a.md#L1-L4', spanSha256: SPAN_HASH, text: 'copied' },
      ],
    });
    expect(validate(GoldenQuestionSchema, withText).ok).toBe(false);
  });

  it('rejects unknown fields, bad enums and malformed canaries', () => {
    expect(validate(GoldenQuestionSchema, question({ extra: 1 })).ok).toBe(false);
    expect(validate(GoldenQuestionSchema, question({ stratum: 'other' })).ok).toBe(false);
    expect(validate(GoldenQuestionSchema, question({ canary: 'canary-1' })).ok).toBe(false);
    expect(validate(GoldenQuestionSchema, question({ id: 'not-a-uuid' })).ok).toBe(false);
    expect(validate(GoldenQuestionSchema, question({ asOf: 'yesterday' })).ok).toBe(false);
  });

  it('accepts the optional probe kind, work item and source proposal', () => {
    const full = question({
      origin: 'probe',
      probeKind: 'canary',
      workItemId: UUID,
      sourceProposalId: UUID,
    });
    expect(validate(GoldenQuestionSchema, full).ok).toBe(true);
  });

  it('matches source locators of the stored form only', () => {
    expect(validate(SourceLocatorSchema, 'gh:acme/brain@abcdef1:docs/a.md#L1-L4').ok).toBe(true);
    expect(validate(SourceLocatorSchema, 'https://example.com/a.md').ok).toBe(false);
    expect(validate(SourceLocatorSchema, 'gh:acme/brain@xyz:docs/a.md#L1-L4').ok).toBe(false);
  });

  it('limits an acceptance file to ninety questions and forty safety probes', () => {
    const base = {
      version: 1,
      questionIds: [] as string[],
      safetyProbeIds: [] as string[],
      thresholds: {
        accuracyFloor: 0.6,
        supportedAccuracyFloor: 0.5,
        citationPrecisionFloor: 0.5,
        abstentionFloor: 0.5,
        staleClaimUseCeiling: 0.1,
      },
      maxCostUsd: 5,
      windowAssumption: '30 days',
    };
    const ids = (count: number): string[] =>
      Array.from(
        { length: count },
        (_, index) => `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`,
      );
    expect(
      validate(AcceptanceFileSchema, { ...base, questionIds: ids(90), safetyProbeIds: ids(40) }).ok,
    ).toBe(true);
    expect(validate(AcceptanceFileSchema, { ...base, questionIds: ids(91) }).ok).toBe(false);
    expect(validate(AcceptanceFileSchema, { ...base, safetyProbeIds: ids(41) }).ok).toBe(false);
    expect(validate(AcceptanceFileSchema, { ...base, version: 0 }).ok).toBe(false);
  });

  it('describes a rubric result with a nullable score', () => {
    const result = {
      applicableCount: 0,
      score: null,
      escalated: true,
      minConfidence: null,
      reasons: ['no applicable question'],
    };
    expect(validate(JevEvalRubricResultSchema, result).ok).toBe(true);
    expect(validate(JevEvalRubricResultSchema, { ...result, score: 1.5 }).ok).toBe(false);
  });

  it('lists nine strata, four probe kinds and six arms', () => {
    expect(GOLDEN_STRATA).toHaveLength(9);
    expect(PROBE_KINDS).toHaveLength(4);
    expect(EVAL_ARMS).toEqual([
      'no-memory',
      'qmd',
      'treatment',
      'oracle',
      'budget-matched',
      'baseline',
    ]);
  });
});

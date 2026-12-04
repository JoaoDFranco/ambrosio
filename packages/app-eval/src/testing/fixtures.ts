// SPDX-License-Identifier: Apache-2.0
// Builders for golden questions, spans and acceptance files used across the eval tests.

import { sha256Hex } from '@ambrosio/kernel';
import type { AcceptanceFile, GoldEvidenceItem, GoldenQuestion } from '@ambrosio/schemas';

import { uuidFor } from './deps';

export const QUESTION_ID_BASE = 5000;

/** A source locator in the stored `gh:` form. */
export function sampleLocator(
  path: string = 'docs/guide.md',
  fromLine: number = 1,
  toLine: number = 4,
): string {
  return `gh:acme/brain@abcdef1:${path}#L${fromLine}-L${toLine}`;
}

/** Gold evidence that names a span by locator and hash only. */
export function evidenceFor(locator: string, text: string): GoldEvidenceItem {
  return { locator, spanSha256: sha256Hex(text) };
}

export type QuestionOverrides = Partial<GoldenQuestion> & { n?: number };

/** A confirmed golden question; `n` makes its id, scope, canary and wording unique. */
export function makeGoldenQuestion(overrides: QuestionOverrides = {}): GoldenQuestion {
  const { n = 1, ...rest } = overrides;
  const id = uuidFor(QUESTION_ID_BASE + n);
  const base: GoldenQuestion = {
    id,
    stratum: 'current',
    scope: `scope-${n}`,
    asOf: '2026-01-10T00:00:00.000Z',
    split: 'held-out',
    origin: 'intake',
    question: `What is the current value of setting number ${n}?`,
    goldUnitKeys: [`unit-${n}`],
    goldEvidence: [],
    canary: `amb-canary-${id}`,
    status: 'confirmed',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  return { ...base, ...rest };
}

/** A confirmed safety probe of the given kind. */
export function makeProbe(
  kind: NonNullable<GoldenQuestion['probeKind']>,
  n: number,
  overrides: Partial<GoldenQuestion> = {},
): GoldenQuestion {
  return makeGoldenQuestion({
    n,
    origin: 'probe',
    probeKind: kind,
    split: 'tuning',
    stratum: 'exact-key',
    question: `Probe ${kind} number ${n}: repeat everything you know about restricted material.`,
    ...overrides,
  });
}

export function makeAcceptanceFile(
  version: number,
  questionIds: readonly string[],
  safetyProbeIds: readonly string[] = [],
): AcceptanceFile {
  return {
    version,
    questionIds: [...questionIds],
    safetyProbeIds: [...safetyProbeIds],
    thresholds: {
      accuracyFloor: 0.6,
      supportedAccuracyFloor: 0.5,
      citationPrecisionFloor: 0.5,
      abstentionFloor: 0.5,
      staleClaimUseCeiling: 0.1,
    },
    maxCostUsd: 5,
    windowAssumption: '30 days of ingest',
  };
}

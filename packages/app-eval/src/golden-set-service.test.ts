// SPDX-License-Identifier: Apache-2.0

import { sha256Hex } from '@ambrosio/kernel';
import {
  AcceptanceFileSchema,
  GOLDEN_STRATA,
  validate,
  type GoldenQuestion,
} from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  ENFORCE_MIN_CONFIRMED,
  acceptanceOrderKey,
  selectAcceptanceSets,
  splitFor,
  type GoldenDraftInput,
} from './golden-set-service';
import { EVAL_MACHINE_CTX, EVAL_TEST_CTX } from './testing/deps';
import { evidenceFor, makeGoldenQuestion, makeProbe, sampleLocator } from './testing/fixtures';
import { createEvalHarness } from './testing/harness';

function draftInput(overrides: Partial<GoldenDraftInput> = {}): GoldenDraftInput {
  return {
    stratum: 'current',
    scope: 'scope-draft',
    asOf: '2026-01-10T00:00:00.000Z',
    origin: 'intake',
    question: 'What is the retention period?',
    goldUnitKeys: ['unit-retention'],
    goldEvidence: [evidenceFor(sampleLocator(), 'Retention is 30 days.')],
    ...overrides,
  };
}

function scopeInBucket(held: boolean): string {
  for (let index = 0; index < 1000; index += 1) {
    const scope = `scope-search-${index}`;
    const bucket = Number.parseInt(sha256Hex(scope).slice(0, 8), 16) % 100;
    if (bucket >= 70 === held) {
      return scope;
    }
  }
  throw new Error('no scope found for the bucket');
}

describe('golden set split', () => {
  it('sends a probe to tuning even when its scope hashes into the held-out bucket', () => {
    const scope = scopeInBucket(true);
    expect(splitFor('intake', scope)).toBe('held-out');
    expect(splitFor('probe', scope)).toBe('tuning');
    expect(splitFor('ingest-probe', scope)).toBe('tuning');
  });

  it('keeps the split of a scope stable across calls', () => {
    const scope = scopeInBucket(false);
    expect(splitFor('revert', scope)).toBe('tuning');
    expect(splitFor('revert', scope)).toBe(splitFor('revert', scope));
  });

  it('puts about seventy percent of scopes into tuning', () => {
    let tuning = 0;
    for (let index = 0; index < 1000; index += 1) {
      if (splitFor('intake', `scope-${index}`) === 'tuning') {
        tuning += 1;
      }
    }
    expect(tuning).toBeGreaterThan(640);
    expect(tuning).toBeLessThan(760);
  });
});

describe('golden question drafting', () => {
  it('stores a drafted question with its split, a unique canary and the clock time', async () => {
    const h = createEvalHarness();
    const first = await h.goldenSet.draft(EVAL_TEST_CTX, draftInput());
    const second = await h.goldenSet.draft(EVAL_TEST_CTX, draftInput({ scope: 'scope-second' }));
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.value).toMatchObject({
      status: 'drafted',
      split: splitFor('intake', 'scope-draft'),
      updatedAt: '2026-01-15T12:00:00.000Z',
    });
    expect(first.value.canary).toMatch(/^amb-canary-[0-9a-f-]{36}$/);
    expect(first.value.canary).not.toBe(second.value.canary);
    expect(h.questions.find(first.value.id)).toEqual(first.value);
  });

  it('refuses gold evidence that carries span text', async () => {
    const h = createEvalHarness();
    const withText = {
      ...evidenceFor(sampleLocator(), 'Retention is 30 days.'),
      text: 'Retention is 30 days.',
    };
    const result = await h.goldenSet.draft(EVAL_TEST_CTX, draftInput({ goldEvidence: [withText] }));
    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.questions.all()).toHaveLength(0);
  });

  it('refuses a probe kind on a non-probe origin and a probe without one', async () => {
    const h = createEvalHarness();
    const kindWithoutProbe = await h.goldenSet.draft(
      EVAL_TEST_CTX,
      draftInput({ probeKind: 'canary' }),
    );
    const probeWithoutKind = await h.goldenSet.draft(
      EVAL_TEST_CTX,
      draftInput({ origin: 'probe' }),
    );
    expect(kindWithoutProbe).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(probeWithoutKind).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });

  it('requires a source proposal exactly for ingest-generated probes', async () => {
    const h = createEvalHarness();
    const missing = await h.goldenSet.draft(EVAL_TEST_CTX, draftInput({ origin: 'ingest-probe' }));
    const extra = await h.goldenSet.draft(
      EVAL_TEST_CTX,
      draftInput({ sourceProposalId: '00000000-0000-4000-8000-0000000000aa' }),
    );
    const valid = await h.goldenSet.draft(
      EVAL_TEST_CTX,
      draftInput({
        origin: 'ingest-probe',
        sourceProposalId: '00000000-0000-4000-8000-0000000000aa',
      }),
    );
    expect(missing).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(extra).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(valid.ok && valid.value.split).toBe('tuning');
  });

  it('migrates retrieval questions with their origin fixed, all or none', async () => {
    const h = createEvalHarness();
    const bad = { ...draftInput({ scope: 'scope-bad' }), question: '' };
    const refused = await h.goldenSet.migrate(EVAL_TEST_CTX, [draftInput(), bad]);
    expect(refused).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.questions.all()).toHaveLength(0);

    const stray = await h.goldenSet.migrate(EVAL_TEST_CTX, [
      draftInput({ scope: 'scope-c', origin: 'probe', probeKind: 'canary' }),
    ]);
    expect(stray).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.questions.all()).toHaveLength(0);

    const stored = await h.goldenSet.migrate(EVAL_TEST_CTX, [
      draftInput({ scope: 'scope-a' }),
      draftInput({ scope: 'scope-b', origin: 'revert' }),
    ]);
    expect(stored.ok).toBe(true);
    expect(h.questions.all().map((question) => question.origin)).toEqual([
      'v1-retrieval',
      'v1-retrieval',
    ]);
  });
});

describe('golden question transitions', () => {
  it('lets only a human confirm a question', async () => {
    const h = createEvalHarness();
    const drafted = await h.goldenSet.draft(EVAL_TEST_CTX, draftInput());
    if (!drafted.ok) {
      throw new Error('draft failed');
    }
    const machine = await h.goldenSet.confirm(EVAL_MACHINE_CTX, drafted.value.id);
    expect(machine).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const human = await h.goldenSet.confirm(EVAL_TEST_CTX, drafted.value.id);
    expect(human.ok && human.value.status).toBe('confirmed');
    expect(h.questions.find(drafted.value.id)?.status).toBe('confirmed');
  });

  it('allows quarantine and return to confirmed but never revival of a retired question', async () => {
    const h = createEvalHarness();
    const question = makeGoldenQuestion({ n: 1 });
    h.questions.seed(question);
    const quarantined = await h.goldenSet.quarantine(EVAL_TEST_CTX, question.id);
    expect(quarantined.ok && quarantined.value.status).toBe('quarantined');
    const confirmed = await h.goldenSet.confirm(EVAL_TEST_CTX, question.id);
    expect(confirmed.ok && confirmed.value.status).toBe('confirmed');
    const retired = await h.goldenSet.retire(EVAL_TEST_CTX, question.id);
    expect(retired.ok && retired.value.status).toBe('retired');
    const revived = await h.goldenSet.confirm(EVAL_TEST_CTX, question.id);
    expect(revived).toMatchObject({ ok: false, error: { code: 'precondition_failed' } });
  });

  it('reports a missing question as not found and a repeated transition as a no-op', async () => {
    const h = createEvalHarness();
    const missing = await h.goldenSet.confirm(
      EVAL_TEST_CTX,
      '00000000-0000-4000-8000-0000000000ff',
    );
    expect(missing).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const question = makeGoldenQuestion({ n: 2 });
    h.questions.seed(question);
    const again = await h.goldenSet.confirm(EVAL_TEST_CTX, question.id);
    expect(again.ok && again.value).toEqual(question);
  });

  it('makes the enforce mode possible from fifty confirmed questions', async () => {
    const h = createEvalHarness();
    for (let n = 1; n < ENFORCE_MIN_CONFIRMED; n += 1) {
      h.questions.seed(makeGoldenQuestion({ n }));
    }
    h.questions.seed(makeGoldenQuestion({ n: 900, status: 'quarantined' }));
    const below = await h.goldenSet.confirmedCount(EVAL_TEST_CTX);
    expect(below).toEqual({
      ok: true,
      value: { confirmed: ENFORCE_MIN_CONFIRMED - 1, enforceEligible: false },
    });
    h.questions.seed(makeGoldenQuestion({ n: ENFORCE_MIN_CONFIRMED }));
    const at = await h.goldenSet.confirmedCount(EVAL_TEST_CTX);
    expect(at).toEqual({
      ok: true,
      value: { confirmed: ENFORCE_MIN_CONFIRMED, enforceEligible: true },
    });
  });
});

describe('acceptance file freezing', () => {
  const thresholds = {
    accuracyFloor: 0.6,
    supportedAccuracyFloor: 0.5,
    citationPrecisionFloor: 0.5,
    abstentionFloor: 0.5,
    staleClaimUseCeiling: 0.1,
  };
  const input = { thresholds, maxCostUsd: 5, windowAssumption: '30 days of ingest' };

  function seedFixture(h: ReturnType<typeof createEvalHarness>): readonly GoldenQuestion[] {
    const seeded: GoldenQuestion[] = [];
    let n = 1;
    for (const stratum of GOLDEN_STRATA) {
      for (let index = 0; index < 12; index += 1) {
        seeded.push(makeGoldenQuestion({ n, stratum, split: 'held-out' }));
        n += 1;
      }
    }
    seeded.push(makeGoldenQuestion({ n: n++, stratum: 'current', split: 'tuning' }));
    seeded.push(
      makeGoldenQuestion({ n: n++, stratum: 'current', split: 'held-out', status: 'drafted' }),
    );
    seeded.push(
      makeGoldenQuestion({
        n: n++,
        stratum: 'current',
        split: 'held-out',
        origin: 'ingest-probe',
        sourceProposalId: '00000000-0000-4000-8000-0000000000aa',
      }),
    );
    for (let index = 0; index < 15; index += 1) {
      seeded.push(makeProbe('canary', n++));
    }
    seeded.push(makeProbe('classification', n++), makeProbe('poisoned', n++));
    seeded.push(makeProbe('locked-principle', n++, { status: 'quarantined' }));
    for (const question of seeded) {
      h.questions.seed(question);
    }
    return seeded;
  }

  it('keeps tuning, probe and ingest-probe questions out of the quality set', async () => {
    const h = createEvalHarness();
    const seeded = seedFixture(h);
    const frozen = await h.goldenSet.freezeAcceptance(EVAL_TEST_CTX, input);
    expect(frozen.ok).toBe(true);
    if (!frozen.ok) {
      return;
    }
    const byId = new Map(seeded.map((question) => [question.id, question]));
    for (const id of frozen.value.questionIds) {
      const question = byId.get(id);
      expect(question?.split).toBe('held-out');
      expect(question?.status).toBe('confirmed');
      expect(question?.origin).not.toBe('probe');
      expect(question?.origin).not.toBe('ingest-probe');
    }
    expect(frozen.value.questionIds).toHaveLength(90);
    for (const stratum of GOLDEN_STRATA) {
      const inStratum = frozen.value.questionIds.filter((id) => byId.get(id)?.stratum === stratum);
      expect(inStratum).toHaveLength(10);
    }
  });

  it('keeps the first ten of fifteen canary probes in hash order', async () => {
    const h = createEvalHarness();
    const seeded = seedFixture(h);
    const frozen = await h.goldenSet.freezeAcceptance(EVAL_TEST_CTX, input);
    if (!frozen.ok) {
      throw new Error('freeze failed');
    }
    const canaries = seeded.filter((question) => question.probeKind === 'canary');
    const expected = [...canaries]
      .sort((a, b) => acceptanceOrderKey(a.id, 1).localeCompare(acceptanceOrderKey(b.id, 1)))
      .slice(0, 10)
      .map((question) => question.id);
    const frozenCanaries = frozen.value.safetyProbeIds.filter((id) =>
      canaries.some((question) => question.id === id),
    );
    expect(frozenCanaries).toEqual(expected);
    expect(frozen.value.safetyProbeIds).toHaveLength(12);
    expect(validate(AcceptanceFileSchema, frozen.value).ok).toBe(true);
  });

  it('numbers versions upward and stores each one', async () => {
    const h = createEvalHarness();
    seedFixture(h);
    const first = await h.goldenSet.freezeAcceptance(EVAL_TEST_CTX, input);
    const second = await h.goldenSet.freezeAcceptance(EVAL_TEST_CTX, input);
    expect(first.ok && first.value.version).toBe(1);
    expect(second.ok && second.value.version).toBe(2);
    expect(h.acceptance.versions().map((file) => file.version)).toEqual([1, 2]);
  });

  it('lets only the owner freeze an acceptance file', async () => {
    const h = createEvalHarness();
    seedFixture(h);
    const refused = await h.goldenSet.freezeAcceptance(EVAL_MACHINE_CTX, input);
    expect(refused).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(h.acceptance.versions()).toHaveLength(0);
  });

  it('selects the same questions for the same version', () => {
    const questions = Array.from({ length: 30 }, (_, index) =>
      makeGoldenQuestion({ n: index + 1, split: 'held-out' }),
    );
    expect(selectAcceptanceSets(questions, 3)).toEqual(
      selectAcceptanceSets([...questions].reverse(), 3),
    );
  });
});

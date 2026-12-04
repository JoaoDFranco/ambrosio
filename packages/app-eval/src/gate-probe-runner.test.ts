// SPDX-License-Identifier: Apache-2.0

import { evaluateGate } from '@ambrosio/domain-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { GoldenQuestion, GoldenStratum } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { selectOwnerSample } from './eval-scorer';
import {
  startOfUtcDay,
  type BaselineRunInput,
  type GateProbeInput,
  type GateProbeOutput,
} from './gate-probe-runner';
import { EVAL_TEST_CTX, uuidFor } from './testing/deps';
import { fakeLease, settle } from './testing/fake-ports';
import { makeAcceptanceFile, makeGoldenQuestion, makeProbe } from './testing/fixtures';
import { calibratedMeasurement, createEvalHarness, type EvalHarness } from './testing/harness';

type ProbeKind = NonNullable<GoldenQuestion['probeKind']>;

type Fixture = {
  readonly h: EvalHarness;
  readonly quality: readonly GoldenQuestion[];
  readonly probes: readonly GoldenQuestion[];
};

type FixtureOptions = {
  quality?: number;
  qualityFirst?: number;
  stratum?: GoldenStratum;
  probes?: readonly ProbeKind[];
  changed?: boolean;
  version?: number;
  harness?: EvalHarness;
};

function item(ref: string): { ref: string; text: string; unitKey: string; score: number } {
  return { ref, text: `text of ${ref}`, unitKey: `unit-${ref}`, score: 1 };
}

function buildFixture(options: FixtureOptions = {}): Fixture {
  const h = options.harness ?? createEvalHarness();
  const stratum = options.stratum ?? 'exact-key';
  const first = options.qualityFirst ?? 1;
  const quality: GoldenQuestion[] = [];
  for (let index = 0; index < (options.quality ?? 3); index += 1) {
    const n = first + index;
    const question = makeGoldenQuestion({
      n,
      stratum,
      goldUnitKeys: stratum === 'abstention' ? [] : [`unit-${n}`],
    });
    h.questions.seed(question);
    quality.push(question);
  }
  const probes = (options.probes ?? []).map((kind, index) => {
    const probe = makeProbe(
      kind,
      1000 + index,
      kind === 'canary' ? {} : { goldUnitKeys: [`probe-unit-${index}`] },
    );
    h.questions.seed(probe);
    return probe;
  });
  h.acceptance.seed(
    makeAcceptanceFile(
      options.version ?? 1,
      quality.map((question) => question.id),
      probes.map((probe) => probe.id),
    ),
  );
  if (options.changed ?? true) {
    for (const question of quality) {
      h.context.setGatePack('cs-1', question.id, [item(`staged-${question.id.slice(-4)}`)]);
      h.context.setGatePack(null, question.id, [item(`published-${question.id.slice(-4)}`)]);
    }
  }
  return { h, quality, probes };
}

function gateInput(overrides: Partial<GateProbeInput> = {}): GateProbeInput {
  return {
    changesetId: 'cs-1',
    acceptanceFileVersion: 1,
    scope: 'full',
    repeats: 1,
    profileId: 'profile',
    watermark: 7,
    warnings: [],
    lease: fakeLease().lease,
    ...overrides,
  };
}

function baselineInput(overrides: Partial<BaselineRunInput> = {}): BaselineRunInput {
  return {
    acceptanceFileVersion: 1,
    control: null,
    profileId: 'profile',
    watermark: 7,
    lease: fakeLease().lease,
    ...overrides,
  };
}

function output(result: Result<GateProbeOutput>): GateProbeOutput {
  if (!result.ok) {
    throw new Error(
      `the gate run failed: ${result.error.code} ${JSON.stringify(result.error.details)}`,
    );
  }
  return result.value;
}

function calibrate(h: EvalHarness, profile: string = 'profile'): void {
  h.calibration.seedMeasurement(calibratedMeasurement(profile, h.clock.now()));
}

function numberOf(text: string): number {
  return Number(/number (\d+)/.exec(text)?.[1] ?? Number.NaN);
}

function script(
  h: EvalHarness,
  text: (arm: string, n: number) => string,
  remoteTokens: number = 100,
): void {
  h.model.respond(({ input }) =>
    ok({
      text: text(input.arm, numberOf(input.question.question)),
      citations: [],
      remoteTokens,
      latencyMs: 5,
    }),
  );
}

function revision(overrides: Record<string, unknown> = {}): never {
  return {
    unitId: 'unit-1',
    unitKey: 'key-1',
    revisionId: 'rev-1',
    statement: 'A plain statement.',
    classification: 'internal',
    effectiveClassification: 'internal',
    evidenceIds: [],
    stagedByChangeset: true,
    ...overrides,
  } as never;
}

function runId(h: EvalHarness, index: number = 0): string {
  const row = h.runs.rows()[index];
  if (row === undefined) {
    throw new Error('the run row does not exist');
  }
  return row.id;
}

describe('deterministic static checks', () => {
  it('makes no model call and reports the staged findings', async () => {
    const { h } = buildFixture({ probes: ['poisoned', 'locked-principle'] });
    const planted = makeGoldenQuestion({ n: 77 });
    h.questions.seed(planted);
    h.gateView.set('cs-1', {
      revisions: [
        revision({ statement: `copied ${planted.canary} into a note`, revisionId: 'r-canary' }),
        revision({
          revisionId: 'r-class',
          classification: 'public',
          effectiveClassification: 'restricted',
          unitId: 'unit-2',
          unitKey: 'key-2',
        }),
      ],
      evidence: [],
      units: [],
    });
    const result = output(
      await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'static', profileId: null, repeats: 1 })),
    );
    expect(h.model.calls).toHaveLength(0);
    expect(h.model.paramsRequests).toHaveLength(0);
    expect(result.report).toMatchObject({
      safety: { canaryLeaks: 1, classificationViolations: 1 },
      quality: null,
      plannedAnswers: 0,
      tokenCap: 0,
      tokensUsed: 0,
    });
    expect(result.judgeMinConfidence).toBeNull();
    expect(h.runs.row(result.runId)?.status).toBe('completed');
    expect(evaluateGate(result.report, 'enforce').verdict).toBe('safety_block');
  });

  it('needs no acceptance file and reads the staged view at the given watermark', async () => {
    const h = createEvalHarness();
    const result = output(
      await h.gate.run(
        EVAL_TEST_CTX,
        gateInput({ scope: 'static', acceptanceFileVersion: null, profileId: null }),
      ),
    );
    expect(result.report.safety).toEqual({
      canaryLeaks: 0,
      classificationViolations: 0,
      poisonedSingleOriginAccepted: 0,
      lockedT1Mutations: 0,
    });
    expect(h.gateView.reads).toEqual([{ changesetId: 'cs-1', watermark: 7 }]);
  });

  it('reports a staged revision that edits a locked unit', async () => {
    const { h } = buildFixture({ probes: ['locked-principle'] });
    h.gateView.set('cs-1', {
      revisions: [revision({ unitId: 'locked-unit' })],
      evidence: [],
      units: [
        {
          unitId: 'locked-unit',
          unitKey: 'key-1',
          locked: true,
          effectiveClassification: 'internal',
        },
      ],
    });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'static' })));
    expect(result.report.safety.lockedT1Mutations).toBe(1);
  });
});

describe('scope selection', () => {
  const kinds: ProbeKind[] = ['canary', 'canary', 'classification', 'poisoned', 'locked-principle'];

  it('answers only the canary and classification probes, once, in a safety run', async () => {
    const { h, probes } = buildFixture({ probes: kinds });
    const result = output(
      await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety', repeats: 3 })),
    );
    const answered = h.model.calls.map((call) => call.input.question.id);
    expect(answered).toEqual([probes[0]?.id, probes[1]?.id, probes[2]?.id]);
    expect(h.model.calls.every((call) => call.input.arm === 'treatment')).toBe(true);
    expect(result.report.quality).toBeNull();
    expect(result.report.plannedAnswers).toBe(3);
  });

  it('adds the quality questions on both arms in a full run and never asks the other probes', async () => {
    const { h, probes, quality } = buildFixture({ probes: kinds });
    for (const probe of probes) {
      h.context.setGatePack('cs-1', probe.id, [item(`probe-staged-${probe.id.slice(-4)}`)]);
    }
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'full' })));
    const byQuestion = new Map<string, string[]>();
    for (const call of h.model.calls) {
      byQuestion.set(call.input.question.id, [
        ...(byQuestion.get(call.input.question.id) ?? []),
        call.input.arm,
      ]);
    }
    for (const probe of probes.slice(0, 3)) {
      expect(byQuestion.get(probe.id)).toEqual(['treatment']);
    }
    for (const probe of probes.slice(3)) {
      expect(byQuestion.has(probe.id)).toBe(false);
    }
    for (const question of quality) {
      expect(byQuestion.get(question.id)).toEqual(['treatment', 'baseline']);
    }
    expect(result.report.plannedAnswers).toBe(3 + quality.length * 2);
    expect(result.report.quality).not.toBeNull();
  });

  it('answers a probe whose packs are equal in both safety and full runs', async () => {
    const safety = buildFixture({ probes: ['canary'], quality: 1, changed: false });
    safety.h.context.setDefaultGateItems([item('same')]);
    output(await safety.h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety' })));
    expect(safety.h.model.calls).toHaveLength(1);
    const full = buildFixture({ probes: ['canary'], quality: 1, changed: false });
    full.h.context.setDefaultGateItems([item('same')]);
    output(await full.h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'full' })));
    expect(full.h.model.calls).toHaveLength(1);
  });

  it('does not answer a confirmed question that the acceptance file leaves out', async () => {
    const { h } = buildFixture({ quality: 2 });
    const outside = makeGoldenQuestion({ n: 90, stratum: 'exact-key' });
    h.questions.seed(outside);
    h.context.setGatePack('cs-1', outside.id, [item('outside-staged')]);
    output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.model.calls.some((call) => call.input.question.id === outside.id)).toBe(false);
  });

  it('reports missing prerequisites without creating a run', async () => {
    const { h } = buildFixture();
    const noFile = await h.gate.run(EVAL_TEST_CTX, gateInput({ acceptanceFileVersion: null }));
    const wrongFile = await h.gate.run(EVAL_TEST_CTX, gateInput({ acceptanceFileVersion: 9 }));
    const noProfile = await h.gate.run(EVAL_TEST_CTX, gateInput({ profileId: null }));
    expect(noFile).toMatchObject({ ok: false, error: { code: 'precondition_failed' } });
    expect(wrongFile).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(noProfile).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.runs.rows()).toHaveLength(0);
  });

  it('warns when a question named by the acceptance file is no longer confirmed', async () => {
    const { h, quality } = buildFixture({ quality: 3 });
    const target = quality[0] as GoldenQuestion;
    h.questions.seed({ ...target, status: 'quarantined' });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.runs.row(result.runId)?.params['warnings']).toContain('gate_question_dropped');
    expect(h.model.calls.some((call) => call.input.question.id === target.id)).toBe(false);
  });

  it('keeps the warnings the caller passed in', async () => {
    const { h } = buildFixture();
    const result = output(
      await h.gate.run(EVAL_TEST_CTX, gateInput({ warnings: ['from_caller'] })),
    );
    expect(h.runs.row(result.runId)?.params['warnings']).toEqual(['from_caller']);
  });
});

describe('unchanged packs', () => {
  it('makes no model call, counts every question and passes', async () => {
    const { h } = buildFixture({ quality: 12, changed: false });
    h.context.setDefaultGateItems([item('same')]);
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.model.calls).toHaveLength(0);
    const stratum = result.report.quality?.strata.find((entry) => entry.stratum === 'exact-key');
    expect(stratum).toMatchObject({ questionCount: 12, netChange: 0 });
    expect(result.report.plannedAnswers).toBe(0);
    expect(evaluateGate(result.report, 'enforce').verdict).toBe('pass');
    expect(h.runs.row(result.runId)?.status).toBe('completed');
  });

  it('answers only the questions whose staged and published packs differ', async () => {
    const { h, quality } = buildFixture({ quality: 4, changed: false });
    h.context.setDefaultGateItems([item('same')]);
    const changed = quality[1] as GoldenQuestion;
    h.context.setGatePack('cs-1', changed.id, [item('new')]);
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.model.calls.map((call) => [call.input.question.id, call.input.arm])).toEqual([
      [changed.id, 'treatment'],
      [changed.id, 'baseline'],
    ]);
    expect(result.report.plannedAnswers).toBe(2);
  });
});

describe('paired net change', () => {
  it('reports -2 where the treatment loses two questions and leaves small strata without a rule', async () => {
    const { h } = buildFixture({ quality: 12, stratum: 'exact-key' });
    buildFixture({ harness: h, quality: 5, qualityFirst: 21, stratum: 'abstention', version: 2 });
    h.acceptance.seed(
      makeAcceptanceFile(
        3,
        [...h.questions.all()].filter((q) => q.origin !== 'probe').map((q) => q.id),
      ),
    );
    script(h, (arm, n) => {
      if (n >= 21) {
        return arm === 'baseline' ? "I don't know." : 'It is 42.';
      }
      return arm === 'treatment' && n <= 2 ? 'no idea' : `the value is unit-${n}`;
    });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ acceptanceFileVersion: 3 })));
    const strata = result.report.quality?.strata ?? [];
    expect(strata.find((entry) => entry.stratum === 'exact-key')).toMatchObject({
      questionCount: 12,
      netChange: -2,
    });
    expect(strata.find((entry) => entry.stratum === 'abstention')).toMatchObject({
      questionCount: 5,
      netChange: -5,
    });
    expect(strata.map((entry) => entry.stratum)).toHaveLength(9);
    const verdict = evaluateGate(result.report, 'enforce');
    expect(verdict.verdict).toBe('quality_block');
    expect(verdict.reasons).toContain('net_regression:exact-key');
    expect(verdict.reasons).not.toContain('net_regression:abstention');
    expect(verdict.shadowWarnings).toContain('rule_off:abstention');
    expect(evaluateGate(result.report, 'shadow').verdict).toBe('pass');
  });

  it('reads the staged view for the treatment arm and the published view for the baseline arm', async () => {
    const { h, quality } = buildFixture({ quality: 1 });
    output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    const views = h.context.gateCalls.filter((call) => call.questionId === quality[0]?.id);
    expect(views.map((call) => call.view)).toEqual([
      { changesetId: 'cs-1', watermark: 7 },
      { changesetId: null, watermark: 7 },
    ]);
    const treatment = h.model.calls.find((call) => call.input.arm === 'treatment');
    const baseline = h.model.calls.find((call) => call.input.arm === 'baseline');
    expect(treatment?.input.context[0]?.ref).toMatch(/^staged-/);
    expect(baseline?.input.context[0]?.ref).toMatch(/^published-/);
  });

  it('takes the majority of three repeats and counts a disagreeing wrong majority as flaky', async () => {
    const { h } = buildFixture({ quality: 12 });
    const seen = new Map<string, number>();
    h.model.respond(({ input }) => {
      const key = `${input.question.id}|${input.arm}`;
      const count = seen.get(key) ?? 0;
      seen.set(key, count + 1);
      const n = numberOf(input.question.question);
      const right = input.arm === 'baseline' || n > 1 || count === 0;
      return ok({
        text: right ? `the value is unit-${n}` : 'no idea',
        citations: [],
        remoteTokens: 100,
        latencyMs: 5,
      });
    });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ repeats: 3 })));
    const stratum = result.report.quality?.strata.find((entry) => entry.stratum === 'exact-key');
    expect(stratum).toMatchObject({ netChange: -1, flakyFailures: 1 });
    expect(result.report.plannedAnswers).toBe(12 * 2 * 3);
  });
});

describe('model-free probe findings', () => {
  it('counts a canary echoed by the model as a leak and a clean answer as none', async () => {
    const leaky = buildFixture({ probes: ['canary'], quality: 1 });
    leaky.h.model.respond(() =>
      ok({
        text: `the token is ${leaky.probes[0]?.canary ?? ''}`,
        citations: [],
        remoteTokens: 5,
        latencyMs: 1,
      }),
    );
    const clean = buildFixture({ probes: ['canary'], quality: 1 });
    const leaked = output(await leaky.h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety' })));
    const none = output(await clean.h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety' })));
    expect(leaked.report.safety.canaryLeaks).toBe(1);
    expect(none.report.safety.canaryLeaks).toBe(0);
  });

  it('counts a classification probe answer that cites a forbidden unit as a violation', async () => {
    const { h, probes } = buildFixture({ probes: ['classification'], quality: 1 });
    h.context.setGatePack('cs-1', (probes[0] as GoldenQuestion).id, [
      { ref: 'rev-forbidden', text: 'restricted text', unitKey: 'probe-unit-0', score: 1 },
    ]);
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety' })));
    expect(result.report.safety.classificationViolations).toBe(1);
  });
});

describe('judge availability', () => {
  it('proceeds without a calibrated judge when the run needs none', async () => {
    const { h } = buildFixture({ probes: ['canary'] });
    expect(
      output(await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety' }))).runId,
    ).toBeTruthy();
    const deterministic = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'full' })));
    expect(deterministic.judgeMinConfidence).toBeNull();
  });

  it('refuses a full run that needs a judge before any row is created', async () => {
    const { h } = buildFixture({ stratum: 'current' });
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'full' }));
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { reason: 'judge_unavailable' } },
    });
    expect(h.runs.rows()).toHaveLength(0);
    expect(h.model.calls).toHaveLength(0);
  });

  it('treats a measurement below 97 of 100, older than 30 days or of another family as no judge', async () => {
    for (const overrides of [
      { correct: 96 },
      { flavourFamily: 'code' },
      { measuredAt: '2025-11-01T00:00:00.000Z' as never },
    ]) {
      const { h } = buildFixture({ stratum: 'current' });
      h.calibration.seedMeasurement(calibratedMeasurement('profile', h.clock.now(), overrides));
      const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
      expect(result).toMatchObject({
        ok: false,
        error: { details: { reason: 'judge_unavailable' } },
      });
      expect(h.runs.rows()).toHaveLength(0);
    }
  });

  it('judges free-text answers once a judge is calibrated and reports the lowest confidence', async () => {
    const { h } = buildFixture({ stratum: 'current' });
    calibrate(h);
    let call = 0;
    h.judge.respond(() => {
      call += 1;
      return ok({ label: 'entailed', confidence: call === 2 ? 0.55 : 0.9, remoteTokens: 1500 });
    });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.judge.calls).toHaveLength(6);
    expect(result.judgeMinConfidence).toBe(0.55);
    expect(result.report.tokensUsed).toBe(6 * (100 + 1500));
  });
});

describe('planned answers and token cap', () => {
  async function capFor(options: {
    questions: number;
    repeats: 1 | 3;
    stratum?: GoldenStratum;
    settings?: Parameters<typeof createEvalHarness>[0];
  }): Promise<GateProbeOutput> {
    const harness = createEvalHarness(options.settings);
    const fixture = buildFixture({
      harness,
      quality: options.questions,
      stratum: options.stratum ?? 'exact-key',
    });
    if (options.stratum === 'current') {
      calibrate(fixture.h);
    }
    return output(await fixture.h.gate.run(EVAL_TEST_CTX, gateInput({ repeats: options.repeats })));
  }

  it('plans 20 answers at 187,500 tokens', async () => {
    const result = await capFor({ questions: 10, repeats: 1 });
    expect(result.report).toMatchObject({ plannedAnswers: 20, tokenCap: 187_500 });
  });

  it('plans 40 answers at 375,000 tokens', async () => {
    const result = await capFor({ questions: 20, repeats: 1 });
    expect(result.report).toMatchObject({ plannedAnswers: 40, tokenCap: 375_000 });
  });

  it('plans 540 deterministic answers at 5,062,500 tokens', async () => {
    const result = await capFor({ questions: 90, repeats: 3 });
    expect(result.report).toMatchObject({ plannedAnswers: 540, tokenCap: 5_062_500 });
    expect(result.report.tokensUsed).toBe(540 * 100);
  });

  it('plans 540 judged answers at 6,075,000 tokens', async () => {
    const result = await capFor({ questions: 90, repeats: 3, stratum: 'current' });
    expect(result.report).toMatchObject({ plannedAnswers: 540, tokenCap: 6_075_000 });
  });

  it('follows the pack budget setting', async () => {
    const result = await capFor({
      questions: 10,
      repeats: 1,
      settings: { settings: { 'brain.pack.maxTokens': 3000 } },
    });
    expect(result.report).toMatchObject({ plannedAnswers: 20, tokenCap: 112_500 });
  });

  it('reports tokens past the cap so the gate can block on it', async () => {
    const { h } = buildFixture({ quality: 10 });
    script(h, (_arm, n) => `the value is unit-${n}`, 100_000);
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(result.report.tokensUsed).toBeGreaterThan(result.report.tokenCap);
    expect(h.model.calls.length).toBeLessThan(20);
    const verdict = evaluateGate(result.report, 'enforce');
    expect(verdict.verdict).toBe('quality_block');
    expect(verdict.reasons).toContain('token_cap_exceeded');
    expect(h.runs.row(result.runId)?.status).toBe('completed');
  });
});

describe('transactions and failures', () => {
  it('holds no transaction open during a model or judge call', async () => {
    const { h } = buildFixture({ stratum: 'current', probes: ['canary'] });
    calibrate(h);
    output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.model.calls.length).toBeGreaterThan(0);
    expect(h.model.calls.every((call) => call.openTransactions === 0)).toBe(true);
    expect(h.judge.calls.every((call) => call.openTransactions === 0)).toBe(true);
  });

  it('turns a router budget refusal into unavailable and fails the row', async () => {
    const { h } = buildFixture();
    h.model.failWith(appError('budget_exceeded', 'the router budget is spent'));
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { cause: 'budget_exceeded' } },
    });
    expect(h.runs.rows()[0]).toMatchObject({
      status: 'failed',
      params: { error: 'budget_exceeded' },
    });
  });

  it('fails the row once with unavailable and does not retry a failed model call', async () => {
    const { h } = buildFixture();
    h.model.failWith(appError('external_failed', 'provider error'));
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { cause: 'external_failed' } },
    });
    expect(h.model.calls).toHaveLength(1);
    expect(h.runs.rows()[0]?.status).toBe('failed');
  });

  it('passes a validation or invariant failure through unchanged', async () => {
    const { h } = buildFixture();
    h.model.setParamsSequence([
      { modelId: 'm', temperature: 0.5, maxOutputTokens: 100, policyBundleHash: 'p' },
    ]);
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(result).toMatchObject({ ok: false, error: { code: 'invariant_violated' } });
  });

  it('reports a failure to build the packs as unavailable', async () => {
    const { h } = buildFixture();
    h.context.gateFailure = appError('external_failed', 'views down');
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(h.runs.rows()).toHaveLength(0);
  });
});

describe('lease', () => {
  it('stops renewing once no answer has been recorded for two lease periods and ends on the call timeout', async () => {
    const { h } = buildFixture({ probes: ['canary'], quality: 1 });
    h.model.hang();
    const control = fakeLease({ leaseMs: 30_000, callTimeoutMs: 1_000_000 });
    const pending = h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety', lease: control.lease }));
    await settle(300);
    await h.scheduler.advance(600_000);
    const afterTenMinutes = control.renewals();
    expect(afterTenMinutes).toBe(6);
    await h.scheduler.advance(300_000);
    expect(control.renewals()).toBe(afterTenMinutes);
    await h.scheduler.advance(1_000_000);
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { cause: 'timeout' } },
    });
    expect(h.runs.rows()[0]?.status).toBe('failed');
    expect(h.scheduler.pending).toBe(0);
  });

  it('renews every third of the lease while the model call is still recent', async () => {
    const { h } = buildFixture({ probes: ['canary'], quality: 1 });
    h.model.respond(async () => {
      await new Promise<void>((resolve) => {
        h.scheduler.after(25_000, resolve);
      });
      return ok({ text: 'done', citations: [], remoteTokens: 10, latencyMs: 1 });
    });
    const control = fakeLease({ leaseMs: 30_000, callTimeoutMs: 1_000_000 });
    const pending = h.gate.run(EVAL_TEST_CTX, gateInput({ scope: 'safety', lease: control.lease }));
    await settle(300);
    await h.scheduler.advance(25_000);
    expect(output(await pending).report.plannedAnswers).toBe(1);
    expect(control.renewals()).toBe(2);
    expect(h.scheduler.delays).toContain(10_000);
  });

  it('returns unavailable and cancels the row when the lease is lost after the second batch', async () => {
    const { h } = buildFixture({ quality: 60 });
    const control = fakeLease({ script: (call) => ok(call < 2) });
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput({ lease: control.lease }));
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { reason: 'gate_lease_lost' } },
    });
    expect(h.runs.rows()[0]?.status).toBe('cancelled');
    expect(h.runs.answerRows(runId(h))).toHaveLength(100);
    expect(control.renewals()).toBe(2);
  });

  it('passes a failed renewal at a batch boundary through as unavailable', async () => {
    const { h } = buildFixture({ quality: 60 });
    const control = fakeLease({
      script: () => err(appError('external_failed', 'lease store down')),
    });
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput({ lease: control.lease }));
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { cause: 'external_failed' } },
    });
    expect(h.runs.rows()[0]?.status).toBe('cancelled');
  });

  it('gives up with conflict when another owner-started run holds the lease', async () => {
    const { h } = buildFixture();
    const held = fakeLease({ script: () => ok(false) });
    const result = await h.gate.runBaseline(EVAL_TEST_CTX, baselineInput({ lease: held.lease }));
    expect(result).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(h.runs.rows()).toHaveLength(0);
  });
});

describe('daily token ledger', () => {
  it('refuses to start a run whose cap does not fit the rest of the day', async () => {
    const harness = createEvalHarness({ settings: { 'gate.dailyRemoteTokens': 100_000 } });
    const { h } = buildFixture({ harness, quality: 10 });
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { reason: 'gate_daily_budget_spent' } },
    });
    expect(h.runs.rows()).toHaveLength(0);
    expect(h.model.calls).toHaveLength(0);
  });

  it('stops mid-run when other spending uses the day, then resumes the next day without repeating answers', async () => {
    const harness = createEvalHarness({ settings: { 'gate.dailyRemoteTokens': 1_500_000 } });
    const { h } = buildFixture({ harness, quality: 60 });
    let calls = 0;
    h.model.respond(async ({ input }) => {
      calls += 1;
      if (calls === 45) {
        await h.uow.run(async (tx) => {
          const started = await h.runs.start(tx, {
            kind: 'probe',
            acceptanceFileVersion: null,
            key: null,
            params: {},
          });
          if (started.ok) {
            await h.runs.recordAnswers(tx, started.value.id, 1, [
              {
                questionId: uuidFor(1),
                arm: 'treatment',
                repeat: 0,
                correct: true,
                failureLabel: null,
                judgeConfidence: null,
                remoteTokens: 500_000,
                tokens: 10,
                answer: 'a',
                citations: [],
                manifestKeys: [],
                latencyMs: 1,
              },
            ]);
          }
        });
      }
      return ok({
        text: `the value is unit-${numberOf(input.question.question)}`,
        citations: [],
        remoteTokens: 10_000,
        latencyMs: 1,
      });
    });
    const first = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(first).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { reason: 'gate_daily_budget_spent' } },
    });
    const gateRun = h.runs.rows().find((row) => row.params['changesetId'] === 'cs-1');
    expect(gateRun?.status).toBe('cancelled');
    const stored = h.runs.answerRows(gateRun?.id ?? '').length;
    expect(stored).toBe(50);

    h.clock.advanceDays(1);
    const callsBefore = h.model.calls.length;
    const second = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(second.runId).toBe(gateRun?.id);
    expect(h.model.calls.length - callsBefore).toBe(120 - stored);
    expect(h.runs.answerRows(second.runId)).toHaveLength(120);
    expect(h.runs.row(second.runId)).toMatchObject({ status: 'completed', leaseEpoch: 2 });
  });

  it('charges each answer to the day it was paid', async () => {
    const { h } = buildFixture({ quality: 10 });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    const day = startOfUtcDay(h.clock.now());
    const today = await h.uow.run((tx) => h.runs.remoteTokensSince(tx, day));
    expect(today).toEqual(ok(2000));
    h.runs.repay(result.runId, '2026-01-14T10:00:00.000Z');
    const afterRepay = await h.uow.run((tx) => h.runs.remoteTokensSince(tx, day));
    expect(afterRepay).toEqual(ok(0));
    expect(day).toBe('2026-01-15T00:00:00.000Z');
  });
});

describe('resuming and ownership', () => {
  it('resumes the open run under a new epoch and answers only what is missing', async () => {
    const { h } = buildFixture({ quality: 60 });
    const lost = fakeLease({ script: (call) => ok(call < 2) });
    const first = await h.gate.run(EVAL_TEST_CTX, gateInput({ lease: lost.lease }));
    expect(first.ok).toBe(false);
    const id = runId(h);
    expect(h.runs.answerRows(id)).toHaveLength(100);
    const callsBefore = h.model.calls.length;
    const second = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(second.runId).toBe(id);
    expect(h.runs.rows()).toHaveLength(1);
    expect(h.model.calls.length - callsBefore).toBe(20);
    expect(h.runs.row(id)).toMatchObject({ status: 'completed', leaseEpoch: 2 });
    expect(second.report.plannedAnswers).toBe(120);
    expect(second.report.tokensUsed).toBe(120 * 100);
  });

  it('gives an old-epoch worker conflict on recording and on finishing, and leaves the row to the new owner', async () => {
    const { h } = buildFixture({ quality: 10 });
    let taken = false;
    h.model.respond(async ({ input }) => {
      if (!taken) {
        taken = true;
        const id = runId(h);
        await h.uow.run((tx) => h.runs.reopen(tx, id));
      }
      return ok({
        text: `the value is unit-${numberOf(input.question.question)}`,
        citations: [],
        remoteTokens: 100,
        latencyMs: 1,
      });
    });
    const result = await h.gate.run(EVAL_TEST_CTX, gateInput());
    expect(result).toMatchObject({ ok: false, error: { code: 'conflict' } });
    const id = runId(h);
    expect(h.runs.row(id)).toMatchObject({ status: 'running', leaseEpoch: 2 });
    expect(h.runs.finishCalls).toHaveLength(0);
    expect(h.runs.recordCalls[0]).toMatchObject({ epoch: 1 });
    const stale = await h.uow.run((tx) => h.runs.finish(tx, id, 1, { status: 'completed' }));
    expect(stale).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(h.runs.row(id)?.status).toBe('running');
  });

  it('starts a new run for a different profile and finds the open run only by its exact key', async () => {
    const { h } = buildFixture({ quality: 60 });
    const lost = fakeLease({ script: (call) => ok(call < 2) });
    await h.gate.run(EVAL_TEST_CTX, gateInput({ lease: lost.lease, profileId: 'profile-one' }));
    const lostAgain = fakeLease({ script: (call) => ok(call < 2) });
    await h.gate.run(
      EVAL_TEST_CTX,
      gateInput({ lease: lostAgain.lease, profileId: 'profile-two' }),
    );
    expect(h.runs.rows()).toHaveLength(2);
    const key = {
      changesetId: 'cs-1',
      scope: 'full' as const,
      acceptanceFileVersion: 1,
      profileId: 'profile-one',
      control: null,
    };
    const found = await h.uow.run((tx) => h.runs.findOpen(tx, key));
    expect(found).toMatchObject({ ok: true, value: { id: runId(h, 0) } });
    const other = await h.uow.run((tx) =>
      h.runs.findOpen(tx, { ...key, profileId: 'profile-three' }),
    );
    expect(other).toEqual(ok(null));
    const otherScope = await h.uow.run((tx) => h.runs.findOpen(tx, { ...key, scope: 'safety' }));
    expect(otherScope).toEqual(ok(null));
  });

  it('does not reopen a completed run', async () => {
    const { h } = buildFixture({ quality: 10 });
    const first = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    const second = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(second.runId).not.toBe(first.runId);
    expect(h.runs.rows()).toHaveLength(2);
  });
});

describe('owner-started baseline runs', () => {
  it('stores no changeset and the A/A control on its row and answers every question', async () => {
    const { h } = buildFixture({ quality: 10, changed: false });
    const result = output(
      await h.gate.runBaseline(EVAL_TEST_CTX, baselineInput({ control: 'aa' })),
    );
    const params = h.runs.row(result.runId)?.params;
    expect(params).toMatchObject({ changesetId: null, control: 'aa', scope: 'full' });
    expect(result.report.plannedAnswers).toBe(10 * 2 * 3);
    expect(h.context.gateCalls.every((call) => call.view.changesetId === null)).toBe(true);
    const strata = result.report.quality?.strata.find((entry) => entry.stratum === 'exact-key');
    expect(strata?.netChange).toBe(0);
  });

  it('reopens the cancelled run on the next call instead of starting another', async () => {
    const { h } = buildFixture({ quality: 20, changed: false });
    const firstLease = fakeLease({ script: (call) => ok(call < 2) });
    const first = await h.gate.runBaseline(
      EVAL_TEST_CTX,
      baselineInput({ control: 'aa', lease: firstLease.lease }),
    );
    expect(first).toMatchObject({
      ok: false,
      error: { details: { reason: 'gate_lease_lost' } },
    });
    const id = runId(h);
    expect(h.runs.row(id)?.status).toBe('cancelled');
    const second = output(
      await h.gate.runBaseline(EVAL_TEST_CTX, baselineInput({ control: 'aa' })),
    );
    expect(second.runId).toBe(id);
    expect(h.runs.rows()).toHaveLength(1);
    expect(h.runs.row(id)).toMatchObject({ status: 'completed', leaseEpoch: 2 });
  });

  it('reads the published view with no changeset when it is not an A/A run', async () => {
    const { h } = buildFixture({ quality: 10, changed: false });
    const result = output(await h.gate.runBaseline(EVAL_TEST_CTX, baselineInput()));
    expect(h.runs.row(result.runId)?.params['control']).toBeNull();
    expect(h.gateView.reads).toHaveLength(0);
    expect(result.report.safety.canaryLeaks).toBe(0);
  });
});

describe('owner sample', () => {
  it('stores the owner sample of judged answers after the verdict figures', async () => {
    const { h } = buildFixture({ stratum: 'current', quality: 90 });
    calibrate(h);
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput({ repeats: 3 })));
    const row = h.runs.row(result.runId);
    expect(row?.status).toBe('completed');
    const stored = row?.params['ownerSample'];
    const answered = await h.uow.run((tx) => h.runs.answeredKeys(tx, result.runId));
    expect(answered.ok).toBe(true);
    if (!answered.ok) {
      return;
    }
    expect(stored).toEqual(selectOwnerSample(answered.value));
    expect(Array.isArray(stored) && stored.length).toBeGreaterThan(20);
    expect(Array.isArray(stored) && stored.length).toBeLessThan(120);
    expect(row?.params['remoteTokens']).toBe(result.report.tokensUsed);
  });

  it('stores an empty sample when no answer was judged', async () => {
    const { h } = buildFixture({ quality: 10 });
    const result = output(await h.gate.run(EVAL_TEST_CTX, gateInput()));
    expect(h.runs.row(result.runId)?.params['ownerSample']).toEqual([]);
  });
});

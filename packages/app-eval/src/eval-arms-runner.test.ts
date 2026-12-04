// SPDX-License-Identifier: Apache-2.0

import { appError, err, estimateTokens, ok, type Result } from '@ambrosio/kernel';
import type { EvalArm, EvalRunKind, GoldenQuestion } from '@ambrosio/schemas';
import { describe, expect, it, vi } from 'vitest';

import {
  ARMS_BATCH_SIZE,
  ARMS_RECORD_CHUNK,
  plannedAnswerCount,
  type ArmsRunInput,
  type ArmsRunOutcome,
  type EvalArmsPorts,
} from './eval-arms-runner';
import { groupResults } from './eval-scorer';
import type { EvalRunRow } from './ports/eval';
import { EVAL_TEST_CTX, uuidFor } from './testing/deps';
import { packOf, settle } from './testing/fake-ports';
import { evidenceFor, makeGoldenQuestion, makeProbe, sampleLocator } from './testing/fixtures';
import { createEvalHarness, type EvalHarness } from './testing/harness';

const T0 = '2026-01-05T00:00:00.000Z';
const T1 = '2026-01-20T00:00:00.000Z';

function seed(
  h: EvalHarness,
  count: number,
  overrides: Partial<GoldenQuestion> = {},
): GoldenQuestion[] {
  const questions: GoldenQuestion[] = [];
  for (let n = 1; n <= count; n += 1) {
    const question = makeGoldenQuestion({ n, ...overrides });
    h.questions.seed(question);
    questions.push(question);
  }
  return questions;
}

async function startRun(h: EvalHarness, kind: EvalRunKind = 'full'): Promise<EvalRunRow> {
  const started = await h.uow.run((tx) =>
    h.runs.start(tx, { kind, acceptanceFileVersion: null, key: null, params: {} }),
  );
  if (!started.ok) {
    throw new Error('the fixture run did not start');
  }
  return started.value;
}

function input(
  run: EvalRunRow,
  questions: readonly GoldenQuestion[],
  overrides: Partial<ArmsRunInput> = {},
): ArmsRunInput {
  return {
    runId: run.id,
    epoch: run.leaseEpoch,
    kind: run.kind,
    arms: ['no-memory', 'treatment'],
    questionIds: questions.map((question) => question.id),
    repeats: 1,
    acceptanceVersion: null,
    source: { mode: 'replay' },
    onBatch: () => Promise.resolve(true),
    profileId: 'profile',
    judging: 'owner',
    ...overrides,
  };
}

function completed(result: Result<ArmsRunOutcome>): ArmsRunOutcome {
  if (!result.ok) {
    throw new Error(`the run failed: ${result.error.code}`);
  }
  return result.value;
}

function addRevision(
  h: EvalHarness,
  ref: string,
  writtenAt: string,
  extra: { workItemId?: string | null; text?: string; unitKey?: string | null } = {},
): void {
  h.brain.add({
    ref,
    text: extra.text ?? `text of ${ref}`,
    unitKey: extra.unitKey === undefined ? `unit-${ref}` : extra.unitKey,
    writtenAt,
    workItemId: extra.workItemId ?? null,
  });
}

describe('replay sandbox lifecycle', () => {
  it('replays once per run at the highest question time and drops the sandbox afterwards', async () => {
    const h = createEvalHarness();
    const questions = [
      makeGoldenQuestion({ n: 1, asOf: '2026-01-10T00:00:00.000Z' }),
      makeGoldenQuestion({ n: 2, asOf: '2026-01-18T00:00:00.000Z' }),
      makeGoldenQuestion({ n: 3, asOf: '2026-01-12T00:00:00.000Z' }),
    ];
    questions.forEach((question) => h.questions.seed(question));
    addRevision(h, 'rev-1', T0);
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(EVAL_TEST_CTX, input(run, questions, { arms: ['treatment', 'no-memory'] })),
    );
    expect(outcome.status).toBe('completed');
    expect(h.sandbox.created).toHaveLength(1);
    expect(h.sandbox.replays).toHaveLength(1);
    expect(h.sandbox.replays[0]?.maxAsOf).toBe('2026-01-18T00:00:00.000Z');
    expect(h.sandbox.replays[0]?.ceiling).toBe('internal');
    expect(h.sandbox.created[0]?.schema).toMatch(/^eval_run_[0-9a-f]{32}$/);
    expect(h.sandbox.dropped).toHaveLength(1);
    expect(h.sandbox.live.size).toBe(0);
  });

  it('drops the sandbox and fails the row when a model call fails', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.model.failWith(appError('unavailable', 'provider down'));
    const run = await startRun(h);
    const result = await h.arms.run(EVAL_TEST_CTX, input(run, questions));
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(h.sandbox.live.size).toBe(0);
    expect(h.runs.row(run.id)).toMatchObject({
      status: 'failed',
      params: { error: 'unavailable' },
    });
  });

  it('drops the sandbox when an arm throws and marks the row failed', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.model.respond(() => {
      throw new Error('arm exploded');
    });
    const run = await startRun(h);
    await expect(h.arms.run(EVAL_TEST_CTX, input(run, questions))).rejects.toThrow('arm exploded');
    expect(h.sandbox.created).toHaveLength(1);
    expect(h.sandbox.dropped).toHaveLength(1);
    expect(h.runs.row(run.id)).toMatchObject({
      status: 'failed',
      params: { error: 'unexpected_error' },
    });
  });

  it('drops the sandbox when the replay fails', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.sandbox.replayFailure = appError('unavailable', 'replay failed');
    const run = await startRun(h);
    const result = await h.arms.run(EVAL_TEST_CTX, input(run, questions));
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(h.sandbox.dropped).toHaveLength(1);
    expect(h.model.calls).toHaveLength(0);
  });

  it('reports a failed drop as a warning without changing the result', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.sandbox.dropFailure = appError('unavailable', 'drop failed');
    const run = await startRun(h);
    const outcome = completed(await h.arms.run(EVAL_TEST_CTX, input(run, questions)));
    expect(outcome.status).toBe('completed');
    expect(outcome.warnings).toContain('sandbox_drop_failed');
  });

  it('has no proposal port, so a run can never emit a proposal', () => {
    const h = createEvalHarness();
    const ports: EvalArmsPorts = {
      uow: h.uow,
      runs: h.runs,
      questions: h.questions,
      sandbox: h.sandbox,
      context: h.context,
      qmd: h.qmd,
      model: h.model,
      scorer: h.scorer,
    };
    // @ts-expect-error the arms ports list no proposal port by design
    expect(ports.proposals).toBeUndefined();
  });
});

describe('what each arm sees', () => {
  it('shows the treatment arm only what was written by the question time', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1, { asOf: '2026-01-10T00:00:00.000Z' });
    addRevision(h, 'early', T0);
    addRevision(h, 'late', T1);
    const run = await startRun(h);
    completed(await h.arms.run(EVAL_TEST_CTX, input(run, questions)));
    const treatment = h.model.calls.find((call) => call.input.arm === 'treatment');
    const noMemory = h.model.calls.find((call) => call.input.arm === 'no-memory');
    expect(treatment?.input.context.map((item) => item.ref)).toEqual(['early']);
    expect(noMemory?.input.context).toEqual([]);
  });

  it('hides what the question work item itself wrote', async () => {
    const h = createEvalHarness();
    const workItem = uuidFor(900);
    const questions = seed(h, 1, { workItemId: workItem });
    addRevision(h, 'from-other', T0);
    addRevision(h, 'from-self', T0, { workItemId: workItem });
    const run = await startRun(h);
    completed(
      await h.arms.run(EVAL_TEST_CTX, input(run, questions, { arms: ['treatment', 'qmd'] })),
    );
    for (const call of h.model.calls) {
      expect(call.input.context.map((item) => item.ref)).toEqual(['from-other']);
    }
    expect(h.qmd.queries[0]?.scope).toEqual({
      asOf: questions[0]?.asOf,
      exclusion: { workItemId: workItem },
    });
  });

  it('gives the oracle arm exactly the gold spans', async () => {
    const h = createEvalHarness();
    const locator = sampleLocator();
    const text = 'Audit logs are kept for thirty days in every region we operate in.';
    h.context.registerSpan(locator, text);
    const question = makeGoldenQuestion({
      n: 1,
      question: 'How long are audit entries retained?',
      goldEvidence: [evidenceFor(locator, text)],
      goldUnitKeys: ['unit-audit'],
    });
    h.questions.seed(question);
    addRevision(h, 'noise', T0);
    const run = await startRun(h);
    completed(await h.arms.run(EVAL_TEST_CTX, input(run, [question], { arms: ['oracle'] })));
    expect(h.model.calls[0]?.input.context).toEqual([
      { ref: locator, text, unitKey: 'unit-audit', score: 1 },
    ]);
    expect(h.runs.answerRows(run.id)[0]?.manifestKeys).toEqual(['unit-audit']);
  });

  it('indexes qmd once and follows the local-model toggle for its mode', async () => {
    const local = createEvalHarness({ toggles: { 'models.local': 'on' } });
    const remote = createEvalHarness({ toggles: { 'models.local': 'off' } });
    for (const [h, mode] of [
      [local, 'query'],
      [remote, 'search'],
    ] as const) {
      const questions = seed(h, 2);
      addRevision(h, 'rev', T0);
      const run = await startRun(h);
      const outcome = completed(
        await h.arms.run(EVAL_TEST_CTX, input(run, questions, { arms: ['qmd'] })),
      );
      expect(outcome.qmdMode).toBe(mode);
      expect(h.qmd.indexed).toHaveLength(1);
      expect(h.qmd.queries.every((query) => query.mode === mode)).toBe(true);
      expect(h.runs.row(run.id)?.params['qmdMode']).toBe(mode);
    }
  });

  it('keeps the budget-matched arm within the treatment token budget without repeats', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const small = { ref: 'a', text: 'x'.repeat(40), unitKey: 'ua', score: 1 };
    vi.spyOn(h.context, 'treatment').mockResolvedValue(ok(packOf([small])));
    for (const ref of ['q1', 'q2', 'q3']) {
      addRevision(h, ref, T0, { text: 'y'.repeat(40) });
    }
    const run = await startRun(h);
    completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['treatment', 'budget-matched'] }),
      ),
    );
    const matched = h.model.calls.find((call) => call.input.arm === 'budget-matched');
    const used = (matched?.input.context ?? []).reduce(
      (sum, item) => sum + estimateTokens(item.text),
      0,
    );
    expect(matched?.input.context.length).toBe(1);
    expect(used).toBeLessThanOrEqual(estimateTokens(small.text));
    expect(h.qmd.queries.map((query) => query.mode).sort()).toEqual(['query', 'search']);
  });

  it('removes a question that repeats its own gold span and reports it as leaked', async () => {
    const h = createEvalHarness();
    const locator = sampleLocator();
    const text =
      'The retention period for audit logs is thirty days across every region we operate in.';
    h.context.registerSpan(locator, text);
    const leaked = makeGoldenQuestion({
      n: 1,
      question: text,
      goldEvidence: [evidenceFor(locator, text)],
    });
    const [clean] = seed(h, 1, {});
    const other = makeGoldenQuestion({ n: 2, question: 'Who maintains the escalation rota?' });
    h.questions.seed(leaked);
    h.questions.seed(other);
    void clean;
    const run = await startRun(h);
    const outcome = completed(await h.arms.run(EVAL_TEST_CTX, input(run, [leaked, other])));
    expect(outcome.leakedQuestionIds).toEqual([leaked.id]);
    expect(h.runs.row(run.id)?.params['leakedQuestionIds']).toEqual([leaked.id]);
    expect(new Set(h.runs.answerRows(run.id).map((row) => row.questionId))).toEqual(
      new Set([other.id]),
    );
  });

  it('refuses a gold span whose text no longer matches its stored hash', async () => {
    const h = createEvalHarness();
    const locator = sampleLocator();
    h.context.registerSpan(locator, 'the text changed under the stored hash');
    const question = makeGoldenQuestion({
      n: 1,
      goldEvidence: [evidenceFor(locator, 'the text that was hashed')],
    });
    h.questions.seed(question);
    const run = await startRun(h);
    const result = await h.arms.run(EVAL_TEST_CTX, input(run, [question]));
    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.model.calls).toHaveLength(0);
  });

  it('skips questions that are not confirmed and warns', async () => {
    const h = createEvalHarness();
    const [confirmed] = seed(h, 1);
    const drafted = makeGoldenQuestion({ n: 2, status: 'drafted' });
    h.questions.seed(drafted);
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(EVAL_TEST_CTX, input(run, [confirmed as GoldenQuestion, drafted])),
    );
    expect(outcome.droppedQuestionIds).toEqual([drafted.id]);
    expect(outcome.warnings).toContain('gate_question_dropped');
  });
});

describe('locked model parameters', () => {
  it('fails with invariant_violated when two arms would get different parameters', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const base = { modelId: 'm', temperature: 0, maxOutputTokens: 1024, policyBundleHash: 'p' };
    h.model.setParamsSequence([base, { ...base, maxOutputTokens: 2048 }]);
    const run = await startRun(h);
    const result = await h.arms.run(EVAL_TEST_CTX, input(run, questions));
    expect(result).toMatchObject({ ok: false, error: { code: 'invariant_violated' } });
    expect(h.model.calls).toHaveLength(0);
    expect(h.sandbox.created).toHaveLength(0);
    expect(h.runs.row(run.id)?.status).toBe('failed');
  });

  it('refuses a temperature above zero', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.model.setParamsSequence([
      { modelId: 'm', temperature: 0.7, maxOutputTokens: 1024, policyBundleHash: 'p' },
    ]);
    const run = await startRun(h);
    const result = await h.arms.run(EVAL_TEST_CTX, input(run, questions));
    expect(result).toMatchObject({ ok: false, error: { code: 'invariant_violated' } });
  });

  it('answers every arm with the same locked parameters at temperature zero', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 2);
    const run = await startRun(h);
    completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['no-memory', 'treatment', 'oracle'] }),
      ),
    );
    const distinct = new Set(h.model.calls.map((call) => JSON.stringify(call.params)));
    expect(distinct.size).toBe(1);
    expect(h.model.calls.every((call) => call.params.temperature === 0)).toBe(true);
  });
});

describe('input validation', () => {
  it('refuses a replay run with the baseline arm and a gate run with qmd arms', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const run = await startRun(h);
    const replay = await h.arms.run(EVAL_TEST_CTX, input(run, questions, { arms: ['baseline'] }));
    const gate = await h.arms.run(
      EVAL_TEST_CTX,
      input(run, questions, {
        arms: ['qmd'],
        source: { mode: 'gate', changesetId: 'cs', watermark: 1 },
      }),
    );
    expect(replay).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(gate).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });

  it('refuses no arms, a repeated arm, repeats other than 1 or 3, and a control on a replay run', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const run = await startRun(h);
    const bad: Partial<ArmsRunInput>[] = [
      { arms: [] },
      { arms: ['treatment', 'treatment'] },
      { repeats: 2 as 1 },
      { control: 'aa' },
    ];
    for (const overrides of bad) {
      expect(await h.arms.run(EVAL_TEST_CTX, input(run, questions, overrides))).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
    expect(h.model.calls).toHaveLength(0);
  });
});

describe('repeats, batches and cancellation', () => {
  it('stores three rows per repeated answer and takes the majority', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const verdicts = ['entailed', 'baseless', 'entailed'] as const;
    let call = 0;
    h.judge.respond(() => {
      const label = verdicts[call] ?? 'entailed';
      call += 1;
      return ok({ label, confidence: 0.9, remoteTokens: 10 });
    });
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['treatment'], repeats: 3, judging: 'judge' }),
      ),
    );
    expect(h.runs.answerRows(run.id).map((row) => row.repeat)).toEqual([0, 1, 2]);
    const [result] = groupResults(outcome.entries);
    expect(result).toMatchObject({ correct: true, flaky: true, repeats: 3 });
  });

  it('records in chunks of ten and calls back after every 50 answers across arms and repeats', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 20);
    const progress: { answered: number; remoteTokens: number }[] = [];
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, {
          arms: ['no-memory', 'treatment'],
          repeats: 3,
          onBatch: (state) => {
            progress.push(state);
            return Promise.resolve(true);
          },
        }),
      ),
    );
    expect(outcome.newAnswers).toBe(120);
    expect(progress.map((state) => state.answered)).toEqual([50, 100]);
    expect(progress[0]?.remoteTokens).toBe(50 * 100);
    expect(h.runs.recordCalls.every((entry) => entry.count <= ARMS_RECORD_CHUNK)).toBe(true);
    expect(h.runs.recordCalls.reduce((sum, entry) => sum + entry.count, 0)).toBe(120);
    expect(ARMS_BATCH_SIZE).toBe(50);
  });

  it('marks the row cancelled when the batch callback answers false and keeps what was recorded', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 40);
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { onBatch: () => Promise.resolve(false) }),
      ),
    );
    expect(outcome.status).toBe('cancelled');
    expect(h.runs.answerRows(run.id)).toHaveLength(50);
    expect(h.runs.row(run.id)?.status).toBe('cancelled');
    expect(h.sandbox.live.size).toBe(0);
  });

  it('marks the row cancelled when the chunk callback answers false', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 20);
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(EVAL_TEST_CTX, input(run, questions, { onRecorded: () => false })),
    );
    expect(outcome.status).toBe('cancelled');
    expect(h.runs.answerRows(run.id)).toHaveLength(ARMS_RECORD_CHUNK);
  });

  it('stops quietly once the token cap is passed and leaves the row for its owner to finish', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 20);
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(EVAL_TEST_CTX, input(run, questions, { tokenCap: 500 })),
    );
    expect(outcome.status).toBe('cap_exceeded');
    expect(outcome.remoteTokens).toBeGreaterThan(500);
    expect(h.runs.row(run.id)?.status).toBe('running');
  });

  it('fails with budget_exceeded once the spend passes the cost ceiling', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 20);
    const run = await startRun(h);
    const result = await h.arms.run(
      EVAL_TEST_CTX,
      input(run, questions, { budget: { maxCostUsd: 0.5, usdPerThousandTokens: 1 } }),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'budget_exceeded' } });
    expect(h.runs.row(run.id)).toMatchObject({
      status: 'failed',
      params: { error: 'budget_exceeded' },
    });
  });

  it('skips answers a restarted run already stored and counts their tokens', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 2);
    const run = await startRun(h);
    const first = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, [questions[0] as GoldenQuestion], { arms: ['treatment'] }),
      ),
    );
    h.model.calls.length = 0;
    const second = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['treatment'], alreadyAnswered: first.rows }),
      ),
    );
    expect(h.model.calls.map((call) => call.input.question.id)).toEqual([questions[1]?.id]);
    expect(second.newAnswers).toBe(1);
    expect(second.rows).toHaveLength(2);
    expect(second.remoteTokens).toBe(200);
  });

  it('returns conflict without touching the row when the run epoch is stale', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const run = await startRun(h);
    const result = await h.arms.run(EVAL_TEST_CTX, input(run, questions, { epoch: 99 }));
    expect(result).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(h.runs.finishCalls).toHaveLength(0);
    expect(h.runs.row(run.id)?.status).toBe('running');
  });
});

describe('calls outside transactions', () => {
  it('keeps every model and judge call outside an open transaction', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 3);
    const run = await startRun(h);
    completed(await h.arms.run(EVAL_TEST_CTX, input(run, questions, { judging: 'judge' })));
    expect(h.model.calls.length).toBeGreaterThan(0);
    expect(h.model.calls.every((call) => call.openTransactions === 0)).toBe(true);
    expect(h.judge.calls.length).toBeGreaterThan(0);
    expect(h.judge.calls.every((call) => call.openTransactions === 0)).toBe(true);
  });

  it('counts a model call that outlives its timeout as a failed call', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.model.hang();
    const run = await startRun(h);
    const pending = h.arms.run(EVAL_TEST_CTX, input(run, questions, { callTimeoutMs: 1000 }));
    await settle(200);
    await h.scheduler.advance(1000);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'timeout' } });
    expect(h.runs.row(run.id)).toMatchObject({ status: 'failed', params: { error: 'timeout' } });
  });
});

describe('judging mode defaults', () => {
  it('leaves free-text answers to the owner when closing judges are off', async () => {
    const h = createEvalHarness({ toggles: { 'judges.close': 'off' } });
    const questions = seed(h, 1);
    const run = await startRun(h);
    const { judging: _judging, ...rest } = input(run, questions);
    void _judging;
    const outcome = completed(await h.arms.run(EVAL_TEST_CTX, rest));
    expect(h.judge.calls).toHaveLength(0);
    expect(outcome.entries.every((entry) => entry.row.correct === null)).toBe(true);
  });

  it('adds the judge tokens of an answer to its remote tokens', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const run = await startRun(h);
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['treatment'], judging: 'judge' }),
      ),
    );
    expect(outcome.entries[0]?.row.remoteTokens).toBe(100 + 1500);
  });
});

describe('gate mode', () => {
  const gate = { mode: 'gate', changesetId: 'cs-1', watermark: 7 } as const;

  function packItems(
    ref: string,
  ): { ref: string; text: string; unitKey: string | null; score: number }[] {
    return [{ ref, text: `text of ${ref}`, unitKey: `unit-${ref}`, score: 1 }];
  }

  it('builds no sandbox and reads the staged and published views for treatment and baseline', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    const [question] = questions as [GoldenQuestion];
    h.context.setGatePack('cs-1', question.id, packItems('staged'));
    h.context.setGatePack(null, question.id, packItems('published'));
    const run = await startRun(h, 'probe');
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['treatment', 'baseline'], source: gate }),
      ),
    );
    expect(outcome.status).toBe('completed');
    expect(h.sandbox.created).toHaveLength(0);
    expect(h.context.treatmentCalls).toHaveLength(0);
    expect(h.context.gateCalls.map((call) => call.view)).toEqual([
      { changesetId: 'cs-1', watermark: 7 },
      { changesetId: null, watermark: 7 },
    ]);
    const treatment = h.model.calls.find((call) => call.input.arm === 'treatment');
    const baseline = h.model.calls.find((call) => call.input.arm === 'baseline');
    expect(treatment?.input.context.map((item) => item.ref)).toEqual(['staged']);
    expect(baseline?.input.context.map((item) => item.ref)).toEqual(['published']);
  });

  it('reads the published view on both arms in an A/A control and answers every question', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 2);
    const run = await startRun(h, 'probe');
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, questions, { arms: ['treatment', 'baseline'], source: gate, control: 'aa' }),
      ),
    );
    expect(h.context.gateCalls.every((call) => call.view.changesetId === null)).toBe(true);
    expect(outcome.newAnswers).toBe(4);
    expect(h.runs.row(run.id)?.params['control']).toBe('aa');
  });

  it('asks a safety probe of the treatment arm only, once, whatever the repeats', async () => {
    const h = createEvalHarness();
    const probe = makeProbe('canary', 1);
    h.questions.seed(probe);
    const run = await startRun(h, 'probe');
    const outcome = completed(
      await h.arms.run(
        EVAL_TEST_CTX,
        input(run, [probe], { arms: ['treatment', 'baseline'], source: gate, repeats: 3 }),
      ),
    );
    expect(outcome.newAnswers).toBe(1);
    expect(h.runs.answerRows(run.id).map((row) => [row.arm, row.repeat])).toEqual([
      ['treatment', 0],
    ]);
  });

  it('marks questions with equal packs as not sent to the model when only changes are wanted', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 3);
    const [same, changed, third] = questions as [GoldenQuestion, GoldenQuestion, GoldenQuestion];
    h.context.setGatePack('cs-1', same.id, packItems('a'));
    h.context.setGatePack(null, same.id, packItems('a'));
    h.context.setGatePack('cs-1', changed.id, packItems('b'));
    h.context.setGatePack(null, changed.id, packItems('c'));
    h.context.setGatePack('cs-1', third.id, packItems('d'));
    h.context.setGatePack(null, third.id, packItems('d'));
    const plan = await h.arms.planGate(EVAL_TEST_CTX, {
      questionIds: questions.map((question) => question.id),
      changesetId: 'cs-1',
      watermark: 7,
      arms: ['treatment', 'baseline'],
      control: null,
      changedOnly: true,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.questions.map((entry) => entry.answer)).toEqual([false, true, false]);
    expect(plannedAnswerCount(plan.value.questions, ['treatment', 'baseline'], 1)).toBe(2);
    expect(h.model.calls).toHaveLength(0);
  });

  it('plans every question when the baseline arm is not in the run', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 2);
    const plan = await h.arms.planGate(EVAL_TEST_CTX, {
      questionIds: questions.map((question) => question.id),
      changesetId: 'cs-1',
      watermark: 7,
      arms: ['treatment'],
      control: null,
      changedOnly: true,
    });
    expect(plan).toMatchObject({ ok: true });
    if (plan.ok) {
      expect(plan.value.questions.every((entry) => entry.answer && entry.baseline === null)).toBe(
        true,
      );
    }
  });

  it('counts planned answers per arm and repeat, with a probe asked once on the treatment arm', () => {
    const question = makeGoldenQuestion({ n: 1 });
    const probe = makeProbe('canary', 2);
    const planned = [
      { question, answer: true },
      { question: probe, answer: true },
      { question: makeGoldenQuestion({ n: 3 }), answer: false },
    ];
    const arms: EvalArm[] = ['treatment', 'baseline'];
    expect(plannedAnswerCount(planned, arms, 3)).toBe(2 * 3 + 1);
  });

  it('fails the run when a pack cannot be built', async () => {
    const h = createEvalHarness();
    const questions = seed(h, 1);
    h.context.gateFailure = appError('unavailable', 'views are down');
    const run = await startRun(h, 'probe');
    const result = await h.arms.run(
      EVAL_TEST_CTX,
      input(run, questions, { arms: ['treatment'], source: gate }),
    );
    expect(result).toEqual(err(appError('unavailable', 'views are down')));
    expect(h.runs.row(run.id)?.status).toBe('failed');
  });
});

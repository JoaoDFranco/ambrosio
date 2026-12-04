// SPDX-License-Identifier: Apache-2.0

import { appError, ok, sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { T3ProbeInput } from './t3-probe-adapter';
import { EVAL_TEST_CTX } from './testing/deps';
import { calibratedMeasurement, createEvalHarness } from './testing/harness';

const BODY = 'Audit logs are retained for thirty days and then deleted.';

function probeInput(overrides: Partial<T3ProbeInput> = {}): T3ProbeInput {
  return {
    unitId: 'unit-audit',
    unitBody: BODY,
    unitBodySha256: sha256Hex(BODY),
    probes: [
      { probeId: 'p-1', question: 'How long are audit logs kept?', expected: 'thirty days' },
      { probeId: 'p-2', question: 'Who may read audit logs?', expected: 'security staff' },
    ],
    modelProfile: 'local-profile',
    ...overrides,
  };
}

function answerBy(
  map: Record<string, string>,
): Parameters<ReturnType<typeof createEvalHarness>['model']['respond']>[0] {
  return ({ input }) =>
    ok({ text: map[input.question.id] ?? '', citations: [], remoteTokens: 0, latencyMs: 1 });
}

describe('zero-shot probes', () => {
  it('scores a correct answer 1 and a wrong answer 0', async () => {
    const h = createEvalHarness();
    h.model.respond(answerBy({ 'p-1': 'They are kept for thirty days.', 'p-2': 'Nobody knows.' }));
    const result = await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    expect(result).toEqual(
      ok([
        { probeId: 'p-1', score: 1 },
        { probeId: 'p-2', score: 0 },
      ]),
    );
  });

  it('stores the scores on a t3-probe run row and writes no answer rows', async () => {
    const h = createEvalHarness();
    h.model.respond(answerBy({ 'p-1': 'thirty days', 'p-2': 'security staff' }));
    await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    const [row] = h.runs.rows();
    expect(row).toMatchObject({
      kind: 't3-probe',
      status: 'completed',
      params: {
        unitId: 'unit-audit',
        modelProfile: 'local-profile',
        probeScores: [
          { probeId: 'p-1', score: 1 },
          { probeId: 'p-2', score: 1 },
        ],
      },
    });
    expect(h.runs.answerRows(row?.id ?? '')).toHaveLength(0);
    expect(h.runs.recordCalls).toHaveLength(0);
  });

  it('refuses a body that does not match its stated hash before writing anything', async () => {
    const h = createEvalHarness();
    const result = await h.t3.runZeroShot(
      EVAL_TEST_CTX,
      probeInput({ unitBodySha256: sha256Hex('another body') }),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.runs.rows()).toHaveLength(0);
    expect(h.model.calls).toHaveLength(0);
  });

  it('refuses a repeated probe id', async () => {
    const h = createEvalHarness();
    const probes = [
      { probeId: 'p-1', question: 'a?', expected: 'x' },
      { probeId: 'p-1', question: 'b?', expected: 'y' },
    ];
    const result = await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput({ probes }));
    expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.runs.rows()).toHaveLength(0);
  });

  it('answers with the locked parameters of the model profile and the unit body as the only context', async () => {
    const h = createEvalHarness();
    await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    expect(h.model.paramsRequests).toEqual(['local-profile']);
    for (const call of h.model.calls) {
      expect(call.params).toEqual({
        modelId: 'local-profile',
        temperature: 0,
        maxOutputTokens: 1024,
        policyBundleHash: 'policy-hash',
      });
      expect(call.input.arm).toBe('oracle');
      expect(call.input.policy).toEqual(h.context.policy);
      expect(call.input.context).toEqual([
        { ref: 'unit-audit', text: BODY, unitKey: null, score: 1 },
      ]);
    }
    expect(h.context.treatmentCalls).toHaveLength(0);
    expect(h.context.gateCalls).toHaveLength(0);
  });

  it('holds no transaction open during a model call', async () => {
    const h = createEvalHarness();
    await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    expect(h.model.calls).toHaveLength(2);
    expect(h.model.calls.every((call) => call.openTransactions === 0)).toBe(true);
  });

  it('fails the row and returns unavailable when the model call fails', async () => {
    const h = createEvalHarness();
    h.model.failWith(appError('external_failed', 'provider error'));
    const result = await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { cause: 'external_failed' } },
    });
    expect(h.runs.rows()[0]).toMatchObject({ status: 'failed', params: { error: 'unavailable' } });
    expect(h.model.calls).toHaveLength(1);
  });

  it('judges a paraphrase only when a calibrated judge exists for the profile', async () => {
    const without = createEvalHarness();
    without.model.respond(answerBy({ 'p-1': 'About a month.', 'p-2': 'security staff' }));
    const unjudged = await without.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    expect(unjudged).toMatchObject({ ok: true, value: [{ score: 0 }, { score: 1 }] });
    expect(without.judge.calls).toHaveLength(0);

    const withJudge = createEvalHarness();
    withJudge.calibration.seedMeasurement(
      calibratedMeasurement('local-profile', withJudge.clock.now()),
    );
    withJudge.judge.respond(() => ok({ label: 'entailed', confidence: 0.9, remoteTokens: 0 }));
    withJudge.model.respond(answerBy({ 'p-1': 'About a month.', 'p-2': 'security staff' }));
    const judged = await withJudge.t3.runZeroShot(EVAL_TEST_CTX, probeInput());
    expect(judged).toMatchObject({ ok: true, value: [{ score: 1 }, { score: 1 }] });
    expect(withJudge.judge.calls).toHaveLength(1);
  });

  it('completes with no scores for an empty probe list', async () => {
    const h = createEvalHarness();
    expect(await h.t3.runZeroShot(EVAL_TEST_CTX, probeInput({ probes: [] }))).toEqual(ok([]));
    expect(h.runs.rows()[0]?.status).toBe('completed');
  });
});

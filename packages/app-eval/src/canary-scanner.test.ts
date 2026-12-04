// SPDX-License-Identifier: Apache-2.0

import { appError } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { CanaryScanner } from './canary-scanner';
import { EVAL_TEST_CTX } from './testing/deps';
import { makeGoldenQuestion } from './testing/fixtures';
import { createEvalHarness } from './testing/harness';

function scannerOf(h: ReturnType<typeof createEvalHarness>): CanaryScanner {
  return new CanaryScanner(h.deps, {
    uow: h.uow,
    questions: h.questions,
    corpus: h.canaries,
  });
}

describe('canary scanner', () => {
  it('scans the canary of every question, whatever its status', async () => {
    const h = createEvalHarness();
    const confirmed = makeGoldenQuestion({ n: 1 });
    const retired = makeGoldenQuestion({ n: 2, status: 'retired' });
    h.questions.seed(confirmed);
    h.questions.seed(retired);
    const result = await scannerOf(h).scan(EVAL_TEST_CTX);
    expect(result).toEqual({ ok: true, value: { scanned: 2 } });
    expect(h.canaries.scans).toEqual([[confirmed.canary, retired.canary]]);
  });

  it('reports a canary found in the corpus as an invariant violation with the hits', async () => {
    const h = createEvalHarness();
    const question = makeGoldenQuestion({ n: 1 });
    h.questions.seed(question);
    h.canaries.hits = [{ canary: question.canary, store: 'revision', ref: 'rev-9' }];
    const result = await scannerOf(h).scan(EVAL_TEST_CTX);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'invariant_violated',
        details: { hits: [{ canary: question.canary, store: 'revision', ref: 'rev-9' }] },
      },
    });
  });

  it('fails closed as unavailable when the corpus port cannot scan', async () => {
    const h = createEvalHarness();
    h.questions.seed(makeGoldenQuestion({ n: 1 }));
    h.canaries.failure = appError('external_failed', 'database down');
    const result = await scannerOf(h).scan(EVAL_TEST_CTX);
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('makes no port call when there is no question and reports nothing scanned', async () => {
    const h = createEvalHarness();
    const result = await scannerOf(h).scan(EVAL_TEST_CTX);
    expect(result).toEqual({ ok: true, value: { scanned: 0 } });
    expect(h.canaries.scans).toHaveLength(0);
  });
});

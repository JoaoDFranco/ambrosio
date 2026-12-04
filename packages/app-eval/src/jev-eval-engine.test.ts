// SPDX-License-Identifier: Apache-2.0

import { appError } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  JEV_NONE_MASS_DROP,
  JevEvalEngine,
  mayBlockOrClose,
  minConfidenceFor,
  type JevRubricItem,
} from './jev-eval-engine';
import type { JevOption, JevQuestion } from './ports/eval';
import { FakeSystemOne } from './testing/fake-ports';

function question(id: string, kind: JevQuestion['kind'] = 'rubric', weight = 1): JevQuestion {
  return { id, prompt: `prompt ${id}`, weight, kind };
}

const options: readonly JevOption[] = [
  { label: 'first', isNone: false },
  { label: 'second', isNone: false },
  { label: 'third', isNone: false },
  { label: 'none of these', isNone: true },
];

function setup(): { engine: JevEvalEngine; decisions: FakeSystemOne } {
  const decisions = new FakeSystemOne();
  return { engine: new JevEvalEngine({ decisions }), decisions };
}

describe('weighted rubric score', () => {
  it('scores a yes/no item by its yes probability and weights the mean', async () => {
    const { engine, decisions } = setup();
    decisions.noulAnswers.set('a', 0.9);
    decisions.noulAnswers.set('b', 0.5);
    const result = await engine.evaluateRubric([
      { mode: 'noul', question: question('a', 'truth', 1) },
      { mode: 'noul', question: question('b', 'rubric', 3) },
    ]);
    expect(result).toMatchObject({ ok: true, value: { applicableCount: 2, escalated: true } });
    if (result.ok) {
      expect(result.value.score).toBeCloseTo((0.9 + 3 * 0.5) / 4, 10);
    }
  });

  it('scores a graded item by its expected normalised level', async () => {
    const { engine, decisions } = setup();
    decisions.scoreAnswers.set('g', [0.1, 0.2, 0.7]);
    const result = await engine.evaluateRubric([
      { mode: 'score', question: question('g'), levels: ['poor', 'fair', 'good'] },
    ]);
    expect(result).toMatchObject({ ok: true, value: { applicableCount: 1, escalated: false } });
    if (result.ok) {
      expect(result.value.score).toBeCloseTo(0.8, 10);
      expect(result.value.minConfidence).toBeCloseTo(0.6, 10);
    }
  });

  it('scores a choice item over its real options once the none mass is removed', async () => {
    const { engine, decisions } = setup();
    decisions.choiceAnswers.set('c', [0.05, 0.15, 0.5, 0.3]);
    const result = await engine.evaluateRubric([
      { mode: 'choice', question: question('c'), options },
    ]);
    expect(result).toMatchObject({ ok: true, value: { applicableCount: 1 } });
    if (result.ok) {
      expect(result.value.score).toBeCloseTo(11.5 / 14, 10);
    }
  });
});

describe('none mass', () => {
  it('drops a choice question whose none mass is 0.55 along with its weight', async () => {
    const { engine, decisions } = setup();
    decisions.choiceAnswers.set('c', [0.1, 0.2, 0.15, 0.55]);
    decisions.noulAnswers.set('n', 0.9);
    const result = await engine.evaluateRubric([
      { mode: 'choice', question: question('c', 'rubric', 10), options },
      { mode: 'noul', question: question('n', 'rubric', 1) },
    ]);
    expect(result).toMatchObject({ ok: true, value: { applicableCount: 1 } });
    if (result.ok) {
      expect(result.value.score).toBeCloseTo(0.9, 10);
      expect(result.value.reasons).toContain('not applicable: c');
    }
  });

  it('keeps a question whose none mass is just below the drop line and drops one exactly at it', async () => {
    const { engine, decisions } = setup();
    expect(JEV_NONE_MASS_DROP).toBe(0.5);
    decisions.choiceAnswers.set('below', [0.2, 0.2, 0.11, 0.49]);
    decisions.choiceAnswers.set('at', [0.25, 0.125, 0.125, 0.5]);
    const kept = await engine.evaluateRubric([
      { mode: 'choice', question: question('below'), options },
    ]);
    const dropped = await engine.evaluateRubric([
      { mode: 'choice', question: question('at'), options },
    ]);
    expect(kept).toMatchObject({ ok: true, value: { applicableCount: 1 } });
    expect(dropped).toMatchObject({ ok: true, value: { applicableCount: 0 } });
  });

  it('gives a null score and an escalation when every question is none', async () => {
    const { engine, decisions } = setup();
    decisions.choiceAnswers.set('x', [0.1, 0.1, 0.1, 0.7]);
    decisions.choiceAnswers.set('y', [0.0, 0.1, 0.1, 0.8]);
    const result = await engine.evaluateRubric([
      { mode: 'choice', question: question('x'), options },
      { mode: 'choice', question: question('y'), options },
    ]);
    expect(result).toMatchObject({
      ok: true,
      value: { applicableCount: 0, score: null, escalated: true, minConfidence: null },
    });
  });

  it('gives a null score and an escalation for an empty rubric', async () => {
    const { engine } = setup();
    expect(await engine.evaluateRubric([])).toMatchObject({
      ok: true,
      value: { applicableCount: 0, score: null, escalated: true },
    });
  });
});

describe('escalation on low decisiveness', () => {
  it('escalates a rubric question whose decisiveness is 0.30 and names it', async () => {
    const { engine, decisions } = setup();
    decisions.noulAnswers.set('shaky', 0.65);
    const result = await engine.evaluateRubric([{ mode: 'noul', question: question('shaky') }]);
    expect(result).toMatchObject({ ok: true, value: { escalated: true } });
    if (result.ok) {
      expect(result.value.minConfidence).toBeCloseTo(0.3, 10);
      expect(result.value.reasons.join(' ')).toContain('shaky');
    }
  });

  it('holds a truth or safety question to 0.60 while a rubric question may sit at 0.50', async () => {
    const { engine, decisions } = setup();
    decisions.noulAnswers.set('t', 0.75);
    expect(minConfidenceFor('truth')).toBe(0.6);
    expect(minConfidenceFor('safety')).toBe(0.6);
    expect(minConfidenceFor('rubric')).toBe(0.4);
    const asTruth = await engine.evaluateRubric([
      { mode: 'noul', question: question('t', 'truth') },
    ]);
    const asSafety = await engine.evaluateRubric([
      { mode: 'noul', question: question('t', 'safety') },
    ]);
    const asRubric = await engine.evaluateRubric([
      { mode: 'noul', question: question('t', 'rubric') },
    ]);
    expect(asTruth).toMatchObject({ ok: true, value: { escalated: true } });
    expect(asSafety).toMatchObject({ ok: true, value: { escalated: true } });
    expect(asRubric).toMatchObject({ ok: true, value: { escalated: false } });
  });

  it('names at most the three least decisive items', async () => {
    const { engine, decisions } = setup();
    const items: JevRubricItem[] = [];
    for (let index = 0; index < 5; index += 1) {
      decisions.noulAnswers.set(`q${index}`, 0.5 + index * 0.01);
      items.push({ mode: 'noul', question: question(`q${index}`) });
    }
    const result = await engine.evaluateRubric(items);
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      expect(
        result.value.reasons.filter((reason) => reason.startsWith('low confidence')),
      ).toHaveLength(3);
    }
  });

  it('reads a decisive item as not escalated and lets a calibrated verdict block or close', async () => {
    const { engine, decisions } = setup();
    decisions.noulAnswers.set('sure', 0.95);
    const result = await engine.evaluateRubric([
      { mode: 'noul', question: question('sure', 'truth') },
    ]);
    expect(result).toMatchObject({ ok: true, value: { escalated: false } });
    if (result.ok) {
      expect(mayBlockOrClose(result.value, true)).toBe(true);
      expect(mayBlockOrClose(result.value, false)).toBe(false);
      expect(mayBlockOrClose({ ...result.value, escalated: true }, true)).toBe(false);
      expect(mayBlockOrClose({ ...result.value, score: null }, true)).toBe(false);
    }
  });
});

describe('invalid input', () => {
  it('refuses probabilities that do not sum to one or fall outside zero and one', async () => {
    const { engine, decisions } = setup();
    decisions.scoreAnswers.set('bad-sum', [0.2, 0.2, 0.2]);
    decisions.scoreAnswers.set('bad-range', [1.5, -0.5, 0]);
    decisions.scoreAnswers.set('bad-length', [0.5, 0.5]);
    for (const id of ['bad-sum', 'bad-range', 'bad-length']) {
      const result = await engine.evaluateRubric([
        { mode: 'score', question: question(id), levels: ['a', 'b', 'c'] },
      ]);
      expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    }
  });

  it('refuses a non-positive weight, too few levels and too few real options', async () => {
    const { engine, decisions } = setup();
    decisions.noulAnswers.set('w', 0.9);
    expect(
      await engine.evaluateRubric([{ mode: 'noul', question: question('w', 'rubric', 0) }]),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(
      await engine.evaluateRubric([{ mode: 'score', question: question('l'), levels: ['only'] }]),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(
      await engine.evaluateRubric([
        {
          mode: 'choice',
          question: question('o'),
          options: [
            { label: 'one', isNone: false },
            { label: 'none', isNone: true },
          ],
        },
      ]),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });

  it('passes a decision runtime failure through', async () => {
    const { engine, decisions } = setup();
    decisions.failure = appError('unavailable', 'runtime is down');
    expect(await engine.evaluateRubric([{ mode: 'noul', question: question('a') }])).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
  });
});

// SPDX-License-Identifier: Apache-2.0
import { ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  ABLATION_SEQUENCE,
  PACK_SIZE_SWEEP,
  PPR_DAMPING,
  RetrievalAblationRunner,
  type AblationArmReport,
  type AblationQuestion,
  type AblationQuestionSource,
  type AblationReport,
  type AblationScorer,
} from './retrieval-ablation-runner';
import { buildRetrievalHarness, indexUnit, relationEdge, type RetrievalHarness } from './testing';

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

const recallScorer: AblationScorer = {
  score: ({ question, unitIds, k }) => {
    const packed = new Set(unitIds.slice(0, k));
    const found = question.oracleUnitIds.filter((id) => packed.has(id)).length;
    return question.oracleUnitIds.length === 0 ? 0 : found / question.oracleUnitIds.length;
  },
};

function source(questions: readonly AblationQuestion[]): AblationQuestionSource {
  return { questions: () => Promise.resolve(ok(questions)) };
}

function question(id: string, oracleUnitIds: readonly string[]): AblationQuestion {
  return { id, query: { text: `question ${id}`, scopes: [] }, oracleUnitIds };
}

function runner(
  h: RetrievalHarness,
  questions: readonly AblationQuestion[],
): RetrievalAblationRunner {
  return new RetrievalAblationRunner(h.deps, {
    retrieval: h.retrieval,
    questions: source(questions),
    scorer: recallScorer,
  });
}

function armOf(report: AblationReport, arm: string): AblationArmReport {
  const found = report.arms.find((entry) => entry.arm === arm);
  if (found === undefined) {
    throw new Error(`no arm ${arm}`);
  }
  return found;
}

function seedPipeline(h: RetrievalHarness): readonly string[] {
  const lexical = indexUnit('rules/lexical');
  const structural = indexUnit('rules/structural');
  const neighbour = indexUnit('rules/neighbour');
  const vector = indexUnit('rules/vector');
  h.index.lexicalUnits = [lexical];
  h.index.structuralUnits = [structural];
  h.index.semanticUnits = [vector];
  h.index.edges = [relationEdge(lexical, neighbour)];
  return [lexical.unitId, structural.unitId, neighbour.unitId, vector.unitId];
}

describe('RetrievalAblationRunner cumulative arms', () => {
  it('reports each arm in order with the accuracy delta against the previous arm', async () => {
    const h = buildRetrievalHarness();
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle)]).run(h.ctx(), {
        split: 'tuning',
        includePpr: false,
      }),
    );
    expect(report.arms.map((arm) => arm.arm)).toEqual([...ABLATION_SEQUENCE]);
    expect(report.arms).toEqual([
      { arm: 'lexical', accuracy: 0.25, deltaVsPrevious: null },
      { arm: '+structural', accuracy: 0.5, deltaVsPrevious: 0.25 },
      { arm: '+graphHops', accuracy: 0.75, deltaVsPrevious: 0.25 },
      { arm: '+semantic', accuracy: 1, deltaVsPrevious: 0.25 },
      { arm: '+rerank', accuracy: 1, deltaVsPrevious: 0 },
    ]);
    expect(report.split).toBe('tuning');
    expect(report.questionCount).toBe(1);
  });

  it('averages accuracy over the questions of the split', async () => {
    const h = buildRetrievalHarness();
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle), question('q2', ['missing'])]).run(h.ctx(), {
        split: 'held_out',
        includePpr: false,
      }),
    );
    expect(armOf(report, '+semantic')).toMatchObject({ accuracy: 0.5 });
    expect(report.split).toBe('held_out');
  });

  it('asks the question source for the requested split', async () => {
    const h = buildRetrievalHarness();
    seedPipeline(h);
    const splits: string[] = [];
    const questions: AblationQuestionSource = {
      questions: (_ctx, split) => {
        splits.push(split);
        return Promise.resolve(ok([question('q1', ['x'])]));
      },
    };
    await new RetrievalAblationRunner(h.deps, {
      retrieval: h.retrieval,
      questions,
      scorer: recallScorer,
    }).run(h.ctx(), { split: 'held_out', includePpr: false });
    expect(splits).toEqual(['held_out']);
  });

  it('refuses a split without questions', async () => {
    const h = buildRetrievalHarness();
    const result = await runner(h, []).run(h.ctx(), { split: 'tuning', includePpr: false });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('never reads or writes the retrieval cache', async () => {
    const h = buildRetrievalHarness();
    seedPipeline(h);
    await runner(h, [question('q1', ['x'])]).run(h.ctx(), { split: 'tuning', includePpr: false });
    expect(h.cache.gets).toBe(0);
    expect(h.cache.puts).toBe(0);
  });

  it('propagates a retrieval failure', async () => {
    const h = buildRetrievalHarness();
    h.index.failing.add('lexical');
    const result = await runner(h, [question('q1', ['x'])]).run(h.ctx(), {
      split: 'tuning',
      includePpr: false,
    });
    expect(!result.ok && result.error.code).toBe('unavailable');
  });
});

describe('RetrievalAblationRunner pack-size sweep', () => {
  it('runs every pack size and compares against the oracle arm', async () => {
    const h = buildRetrievalHarness();
    const units = Array.from({ length: 45 }, (_, i) =>
      indexUnit(`rules/u${String(i).padStart(2, '0')}`),
    );
    h.index.lexicalUnits = units;
    const target = units[7];
    if (target === undefined) {
      throw new Error('unit missing');
    }
    const report = value(
      await runner(h, [question('q1', [target.unitId])]).run(h.ctx(), {
        split: 'tuning',
        includePpr: false,
      }),
    );
    expect(report.packSizes.map((entry) => entry.k)).toEqual([...PACK_SIZE_SWEEP]);
    expect(report.packSizes).toEqual([
      { k: 5, accuracy: 0, oracleAccuracy: 1, gapToOracle: 1 },
      { k: 10, accuracy: 1, oracleAccuracy: 1, gapToOracle: 0 },
      { k: 20, accuracy: 1, oracleAccuracy: 1, gapToOracle: 0 },
      { k: 40, accuracy: 1, oracleAccuracy: 1, gapToOracle: 0 },
    ]);
  });
});

describe('RetrievalAblationRunner local arms', () => {
  it('skips the semantic and rerank arms when models.local is off', async () => {
    const h = buildRetrievalHarness({ 'models.local': 'off' });
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle)]).run(h.ctx(), {
        split: 'tuning',
        includePpr: false,
      }),
    );
    expect(armOf(report, '+semantic')).toEqual({ arm: '+semantic', skipped: 'models_local_off' });
    expect(armOf(report, '+rerank')).toEqual({ arm: '+rerank', skipped: 'models_local_off' });
    expect(armOf(report, '+graphHops')).toMatchObject({ accuracy: 0.75 });
    expect(h.index.calls.semantic).toBe(0);
    expect(h.reranker.calls).toBe(0);
  });

  it('runs the rerank arm once per question when models.local is on', async () => {
    const h = buildRetrievalHarness();
    const oracle = seedPipeline(h);
    await runner(h, [question('q1', oracle), question('q2', oracle)]).run(h.ctx(), {
      split: 'tuning',
      includePpr: false,
    });
    expect(h.reranker.calls).toBe(2);
  });

  it('computes the delta against the previous reported arm after a skipped one', async () => {
    const h = buildRetrievalHarness({ 'models.local': 'off' });
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle)]).run(h.ctx(), {
        split: 'tuning',
        includePpr: false,
      }),
    );
    expect(report.arms.filter((arm) => !('skipped' in arm)).map((arm) => arm.arm)).toEqual([
      'lexical',
      '+structural',
      '+graphHops',
    ]);
  });
});

describe('RetrievalAblationRunner personalised PageRank arm', () => {
  it('does not run when the toggle is off even with includePpr set', async () => {
    const h = buildRetrievalHarness();
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle)]).run(h.ctx(), { split: 'tuning', includePpr: true }),
    );
    expect(report.ppr).toEqual({ arm: 'ppr', skipped: 'toggle_off' });
  });

  it('does not run when the toggle is on but includePpr is not set', async () => {
    const h = buildRetrievalHarness({ 'retrieval.ppr': 'on' });
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle)]).run(h.ctx(), {
        split: 'tuning',
        includePpr: false,
      }),
    );
    expect(report.ppr).toEqual({ arm: 'ppr', skipped: 'not_requested' });
  });

  it('runs as its own arm against the graph-hop arm when requested and the toggle is on', async () => {
    const h = buildRetrievalHarness({ 'retrieval.ppr': 'on' });
    const oracle = seedPipeline(h);
    const report = value(
      await runner(h, [question('q1', oracle)]).run(h.ctx(), { split: 'tuning', includePpr: true }),
    );
    expect(report.ppr).toEqual({ arm: 'ppr', accuracy: 0.5 + 0.25, deltaVsGraphHops: 0 });
    expect(PPR_DAMPING).toBe(0.5);
    expect(report.arms).toHaveLength(ABLATION_SEQUENCE.length);
  });
});

// SPDX-License-Identifier: Apache-2.0
// Cumulative retrieval ablation, a pack-size sweep against an oracle arm and an isolated
// experimental personalised PageRank arm. Nothing here writes to the brain.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type { RetrievalArms, RetrievalQuery, RetrievalService } from './retrieval-v2-service';

export const ABLATION_SEQUENCE = [
  'lexical',
  '+structural',
  '+graphHops',
  '+semantic',
  '+rerank',
] as const;
export type AblationArm = (typeof ABLATION_SEQUENCE)[number];

export const PACK_SIZE_SWEEP = [5, 10, 20, 40] as const;
export const PPR_DAMPING = 0.5;
/** Pack size at which the cumulative arms are compared. */
export const ABLATION_PACK_SIZE = 20;

export type AblationSplit = 'tuning' | 'held_out';

export type AblationQuestion = {
  readonly id: string;
  readonly query: RetrievalQuery;
  /** The units a perfect retriever would put in the pack. */
  readonly oracleUnitIds: readonly string[];
};

export interface AblationQuestionSource {
  questions(
    ctx: UseCaseContext,
    split: AblationSplit,
  ): Promise<Result<readonly AblationQuestion[]>>;
}

export interface AblationScorer {
  /** Accuracy in [0, 1] of a pack of the first `k` units for the question. */
  score(input: {
    readonly question: AblationQuestion;
    readonly unitIds: readonly string[];
    readonly k: number;
  }): number;
}

export type AblationArmReport =
  | {
      readonly arm: AblationArm;
      readonly accuracy: number;
      readonly deltaVsPrevious: number | null;
    }
  | { readonly arm: AblationArm; readonly skipped: 'models_local_off' };

export type PackSizeReport = {
  readonly k: (typeof PACK_SIZE_SWEEP)[number];
  readonly accuracy: number;
  readonly oracleAccuracy: number;
  readonly gapToOracle: number;
};

export type PprArmReport =
  | {
      readonly arm: 'ppr';
      readonly accuracy: number;
      readonly deltaVsGraphHops: number;
    }
  | { readonly arm: 'ppr'; readonly skipped: 'not_requested' | 'toggle_off' };

export type AblationReport = {
  readonly split: AblationSplit;
  readonly questionCount: number;
  readonly arms: readonly AblationArmReport[];
  readonly packSizes: readonly PackSizeReport[];
  readonly ppr: PprArmReport;
};

type RunnerPorts = {
  readonly retrieval: RetrievalService;
  readonly questions: AblationQuestionSource;
  readonly scorer: AblationScorer;
};

const LOCAL_ARMS: ReadonlySet<AblationArm> = new Set(['+semantic', '+rerank']);

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export class RetrievalAblationRunner {
  private readonly deps: AppDeps;
  private readonly ports: RunnerPorts;

  constructor(deps: AppDeps, ports: RunnerPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async run(
    ctx: UseCaseContext,
    input: { readonly split: AblationSplit; readonly includePpr: boolean },
  ): Promise<Result<AblationReport>> {
    const loaded = await this.ports.questions.questions(ctx, input.split);
    if (!loaded.ok) {
      return loaded;
    }
    const questions = loaded.value;
    if (questions.length === 0) {
      return err(appError('validation_failed', 'the ablation split has no questions'));
    }
    const localOn = this.deps.toggles.isOn('models.local');
    const hops = this.graphHops();

    const arms: AblationArmReport[] = [];
    let previous: number | null = null;
    let graphHopsAccuracy = 0;
    for (const arm of ABLATION_SEQUENCE) {
      if (LOCAL_ARMS.has(arm) && !localOn) {
        arms.push({ arm, skipped: 'models_local_off' });
        continue;
      }
      const accuracy = await this.accuracyOf(
        ctx,
        questions,
        this.armsFor(arm, hops),
        ABLATION_PACK_SIZE,
      );
      if (!accuracy.ok) {
        return accuracy;
      }
      arms.push({
        arm,
        accuracy: accuracy.value,
        deltaVsPrevious: previous === null ? null : accuracy.value - previous,
      });
      previous = accuracy.value;
      if (arm === '+graphHops') {
        graphHopsAccuracy = accuracy.value;
      }
    }

    const sweep = await this.sweep(ctx, questions);
    if (!sweep.ok) {
      return sweep;
    }

    let ppr: PprArmReport = { arm: 'ppr', skipped: 'not_requested' };
    if (input.includePpr) {
      if (!this.deps.toggles.isOn('retrieval.ppr')) {
        ppr = { arm: 'ppr', skipped: 'toggle_off' };
      } else {
        const accuracy = await this.accuracyOf(
          ctx,
          questions,
          { ...this.armsFor('+structural', hops), graphHops: 2, ppr: { damping: PPR_DAMPING } },
          ABLATION_PACK_SIZE,
        );
        if (!accuracy.ok) {
          return accuracy;
        }
        ppr = {
          arm: 'ppr',
          accuracy: accuracy.value,
          deltaVsGraphHops: accuracy.value - graphHopsAccuracy,
        };
      }
    }

    return ok({
      split: input.split,
      questionCount: questions.length,
      arms,
      packSizes: sweep.value,
      ppr,
    });
  }

  private graphHops(): 1 | 2 {
    return this.deps.settings.get('retrieval.graphHops') >= 2 ? 2 : 1;
  }

  private armsFor(arm: AblationArm, hops: 1 | 2): RetrievalArms {
    const index = ABLATION_SEQUENCE.indexOf(arm);
    return {
      structural: index >= 1,
      graphHops: index >= 2 ? hops : 0,
      semantic: index >= 3,
      rerank: index >= 4,
      ppr: null,
    };
  }

  private async accuracyOf(
    ctx: UseCaseContext,
    questions: readonly AblationQuestion[],
    arms: RetrievalArms,
    k: number,
  ): Promise<Result<number>> {
    const scores: number[] = [];
    for (const question of questions) {
      const retrieved = await this.ports.retrieval.retrieveWithArms(
        ctx,
        { ...question.query, limit: k },
        arms,
      );
      if (!retrieved.ok) {
        return retrieved;
      }
      scores.push(
        this.ports.scorer.score({
          question,
          unitIds: retrieved.value.hits.map((hit) => hit.unitId),
          k,
        }),
      );
    }
    return ok(mean(scores));
  }

  private async sweep(
    ctx: UseCaseContext,
    questions: readonly AblationQuestion[],
  ): Promise<Result<readonly PackSizeReport[]>> {
    const widest = Math.max(...PACK_SIZE_SWEEP);
    const arms = this.ports.retrieval.productionArms();
    const retrieved: {
      readonly question: AblationQuestion;
      readonly unitIds: readonly string[];
    }[] = [];
    for (const question of questions) {
      const result = await this.ports.retrieval.retrieveWithArms(
        ctx,
        { ...question.query, limit: widest },
        arms,
      );
      if (!result.ok) {
        return result;
      }
      retrieved.push({ question, unitIds: result.value.hits.map((hit) => hit.unitId) });
    }
    return ok(
      PACK_SIZE_SWEEP.map((k) => {
        const accuracy = mean(
          retrieved.map((entry) =>
            this.ports.scorer.score({
              question: entry.question,
              unitIds: entry.unitIds.slice(0, k),
              k,
            }),
          ),
        );
        const oracleAccuracy = mean(
          retrieved.map((entry) =>
            this.ports.scorer.score({
              question: entry.question,
              unitIds: entry.question.oracleUnitIds.slice(0, k),
              k,
            }),
          ),
        );
        return { k, accuracy, oracleAccuracy, gapToOracle: oracleAccuracy - accuracy };
      }),
    );
  }
}

// SPDX-License-Identifier: Apache-2.0
// Continual-evaluation matrix: accuracy, backward and forward transfer over per-run correctness
// rows, flaky-question detection, and the paired McNemar test used above 200 confirmed questions.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import type { GoldenQuestion } from '@ambrosio/schemas';

import { inEvalTx } from './eval-uow';
import type { EvalUnitOfWork, EvalRunRepository, GoldenQuestionRepository } from './ports/eval';

/** Correctness of every question in one run: 1 correct, 0 wrong. */
export type MatrixRow = Readonly<Record<string, 0 | 1>>;

/** Runs considered when looking for flips. */
export const FLAKY_WINDOW_RUNS = 10;
/** Upper bound passed to the repository when loading the full run history for ACC/BWT. */
export const MATRIX_HISTORY_LIMIT = 10_000;
/** A question with this many flips inside the window is quarantined for review. */
export const FLAKY_FLIP_THRESHOLD = 3;
/** Above this many confirmed questions, comparisons use the paired McNemar test. */
export const MCNEMAR_MIN_CONFIRMED = 200;
/** Below this many discordant pairs the exact binomial test replaces the chi-square approximation. */
export const MCNEMAR_EXACT_MAX_DISCORDANT = 25;
/** Chi-square critical value at alpha 0.05 with one degree of freedom. */
export const MCNEMAR_CHI_SQUARE_CRITICAL = 3.841;

function mean(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Mean of the last row over the eligible questions; null with no rows or no eligible question. */
export function accuracyOfLastRow(
  rows: readonly MatrixRow[],
  eligible: readonly string[],
): number | null {
  const last = rows[rows.length - 1];
  if (last === undefined) {
    return null;
  }
  return mean(eligible.flatMap((id) => (last[id] === undefined ? [] : [last[id]])));
}

/**
 * Backward transfer: over the questions solved in an earlier run, the mean of the last row minus
 * the best earlier row. Zero or below means the system forgot something it once answered.
 */
export function backwardTransfer(
  rows: readonly MatrixRow[],
  eligible: readonly string[],
): number | null {
  const last = rows[rows.length - 1];
  if (last === undefined || rows.length < 2) {
    return null;
  }
  const earlier = rows.slice(0, -1);
  const deltas: number[] = [];
  for (const id of eligible) {
    const now = last[id];
    if (now === undefined) {
      continue;
    }
    let best: number | null = null;
    for (const row of earlier) {
      const value = row[id];
      if (value !== undefined && (best === null || value > best)) {
        best = value;
      }
    }
    if (best === 1) {
      deltas.push(now - best);
    }
  }
  return mean(deltas);
}

/** Forward transfer: the mean of the last row minus the no-memory row over the eligible questions. */
export function forwardTransfer(
  rows: readonly MatrixRow[],
  noMemory: MatrixRow,
  eligible: readonly string[],
): number | null {
  const last = rows[rows.length - 1];
  if (last === undefined) {
    return null;
  }
  const deltas: number[] = [];
  for (const id of eligible) {
    const now = last[id];
    const base = noMemory[id];
    if (now !== undefined && base !== undefined) {
      deltas.push(now - base);
    }
  }
  return mean(deltas);
}

/** Number of changes between consecutive known values; runs without the question are skipped. */
export function countFlips(history: readonly (0 | 1 | undefined)[]): number {
  let flips = 0;
  let previous: 0 | 1 | undefined;
  for (const value of history) {
    if (value === undefined) {
      continue;
    }
    if (previous !== undefined && previous !== value) {
      flips += 1;
    }
    previous = value;
  }
  return flips;
}

/** Questions with at least three flips in the last ten runs, in id order. */
export function flakyQuestionIds(
  rows: readonly MatrixRow[],
  window: number = FLAKY_WINDOW_RUNS,
  threshold: number = FLAKY_FLIP_THRESHOLD,
): readonly string[] {
  const recent = rows.slice(-window);
  const ids = new Set<string>();
  for (const row of recent) {
    for (const id of Object.keys(row)) {
      ids.add(id);
    }
  }
  return [...ids].sort().filter((id) => countFlips(recent.map((row) => row[id])) >= threshold);
}

export type McNemarResult =
  | {
      method: 'exact';
      /** Questions right in the second row and wrong in the first. */
      gained: number;
      /** Questions right in the first row and wrong in the second. */
      lost: number;
      pValue: number;
      significant: boolean;
    }
  | {
      method: 'chi-square';
      gained: number;
      lost: number;
      statistic: number;
      significant: boolean;
    };

/** Two-sided exact binomial probability of a split at least as uneven as `k` of `n` at p = 0.5. */
export function exactBinomialTwoSided(k: number, n: number): number {
  if (n === 0) {
    return 1;
  }
  const smaller = Math.min(k, n - k);
  let term = 1;
  let tail = 0;
  for (let index = 0; index <= smaller; index += 1) {
    if (index > 0) {
      term = (term * (n - index + 1)) / index;
    }
    tail += term;
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/**
 * Paired McNemar test between two rows over the same questions. Fewer than 25 discordant pairs use
 * the exact two-sided binomial; otherwise `(|b - c| - 1)^2 / (b + c)` is compared with 3.841.
 */
export function mcnemar(
  first: MatrixRow,
  second: MatrixRow,
  questionIds: readonly string[],
): McNemarResult {
  let gained = 0;
  let lost = 0;
  for (const id of questionIds) {
    const a = first[id];
    const b = second[id];
    if (a === undefined || b === undefined) {
      continue;
    }
    if (a === 0 && b === 1) {
      gained += 1;
    } else if (a === 1 && b === 0) {
      lost += 1;
    }
  }
  const discordant = gained + lost;
  if (discordant < MCNEMAR_EXACT_MAX_DISCORDANT) {
    const pValue = exactBinomialTwoSided(gained, discordant);
    return { method: 'exact', gained, lost, pValue, significant: pValue < 0.05 };
  }
  const statistic = (Math.abs(gained - lost) - 1) ** 2 / discordant;
  return {
    method: 'chi-square',
    gained,
    lost,
    statistic,
    significant: statistic > MCNEMAR_CHI_SQUARE_CRITICAL,
  };
}

export type MatrixReport = {
  runs: number;
  eligibleQuestions: number;
  accuracy: number | null;
  backwardTransfer: number | null;
  forwardTransfer: number | null;
  flakyQuestionIds: readonly string[];
  /** Last row against the oldest row read; present only above 200 confirmed questions. */
  comparison: McNemarResult | null;
};

export type MatrixReportInput = {
  /** Correctness of the no-memory arm per question; forward transfer is null without it. */
  noMemory?: MatrixRow;
};

export class ContinualMatrixService {
  private readonly deps: AppDeps;
  private readonly ports: {
    readonly uow: EvalUnitOfWork;
    readonly runs: EvalRunRepository;
    readonly questions: GoldenQuestionRepository;
  };

  constructor(
    deps: AppDeps,
    ports: {
      uow: EvalUnitOfWork;
      runs: EvalRunRepository;
      questions: GoldenQuestionRepository;
    },
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Reads the full run history for accuracy and transfer metrics, uses only the newest ten rows when
   * looking for flaky flips, quarantines those questions and reports over the confirmed questions
   * that remain so a flaky question never counts toward a quality block.
   */
  async report(ctx: UseCaseContext, input: MatrixReportInput): Promise<Result<MatrixReport>> {
    void ctx;
    const loaded = await inEvalTx(this.ports.uow, async (tx) => {
      const rows = await this.ports.runs.matrixRows(tx, MATRIX_HISTORY_LIMIT);
      if (!rows.ok) {
        return rows;
      }
      const confirmed = await this.ports.questions.list(tx, { status: 'confirmed' });
      if (!confirmed.ok) {
        return confirmed;
      }
      const matrix = rows.value.map((entry) => entry.row);
      const flakyWindow = matrix.slice(-FLAKY_WINDOW_RUNS);
      const flaky = flakyQuestionIds(flakyWindow);
      const flakySet = new Set(flaky);
      const toQuarantine: GoldenQuestion[] = confirmed.value.filter((question) =>
        flakySet.has(question.id),
      );
      for (const question of toQuarantine) {
        const updated = await this.ports.questions.update(tx, {
          ...question,
          status: 'quarantined',
        });
        if (!updated.ok) {
          return updated;
        }
      }
      return ok({ matrix, flaky, confirmed: confirmed.value });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const { matrix, flaky, confirmed } = loaded.value;
    const flakySet = new Set(flaky);
    const eligible = confirmed
      .map((question) => question.id)
      .filter((id) => !flakySet.has(id))
      .sort();
    const baseline = matrix[0];
    const last = matrix[matrix.length - 1];
    const comparison =
      eligible.length > MCNEMAR_MIN_CONFIRMED &&
      baseline !== undefined &&
      last !== undefined &&
      matrix.length > 1
        ? mcnemar(baseline, last, eligible)
        : null;
    this.deps.logger.info('continual matrix read', {
      runs: matrix.length,
      eligible: eligible.length,
      flaky: flaky.length,
    });
    return ok({
      runs: matrix.length,
      eligibleQuestions: eligible.length,
      accuracy: accuracyOfLastRow(matrix, eligible),
      backwardTransfer: backwardTransfer(matrix, eligible),
      forwardTransfer:
        input.noMemory === undefined ? null : forwardTransfer(matrix, input.noMemory, eligible),
      flakyQuestionIds: flaky,
      comparison,
    });
  }
}

// SPDX-License-Identifier: Apache-2.0
// The decision runtime behind the judge-of-evidence engine.

import type { Result } from '@ambrosio/kernel';

import type { JevOption, JevQuestion } from './eval';

export interface SystemOneDecisionPort {
  /** Probability that the statement is true. */
  noul(q: JevQuestion): Promise<Result<{ pYes: number }>>;
  /** One probability per level, lowest credit first. */
  score(
    q: JevQuestion,
    levels: readonly string[],
  ): Promise<Result<{ probabilities: readonly number[] }>>;
  /** One probability per option, in option order; options flag the `None` choice. */
  choice(
    q: JevQuestion,
    options: readonly JevOption[],
  ): Promise<Result<{ probabilities: readonly number[] }>>;
}

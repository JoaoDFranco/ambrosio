// SPDX-License-Identifier: Apache-2.0
// Canary leak scanner: every planted canary token must be absent from revisions and proposals.
// The scan fails closed: a port that cannot answer is `unavailable`, never a clean result.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { inEvalTx } from './eval-uow';
import type {
  CanaryCorpusPort,
  CanaryHit,
  EvalUnitOfWork,
  GoldenQuestionRepository,
} from './ports/eval';

export type CanaryScanReport = { scanned: number };

export class CanaryScanner {
  private readonly deps: AppDeps;
  private readonly ports: {
    readonly uow: EvalUnitOfWork;
    readonly questions: GoldenQuestionRepository;
    readonly corpus: CanaryCorpusPort;
  };

  constructor(
    deps: AppDeps,
    ports: {
      uow: EvalUnitOfWork;
      questions: GoldenQuestionRepository;
      corpus: CanaryCorpusPort;
    },
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Loads the canary of every golden question, whatever its status, and scans the corpus for them.
   * A hit is an invariant violation carrying the hits; a failed scan is `unavailable`.
   */
  async scan(ctx: UseCaseContext): Promise<Result<CanaryScanReport>> {
    void ctx;
    const listed = await inEvalTx(this.ports.uow, (tx) => this.ports.questions.list(tx, {}));
    if (!listed.ok) {
      return listed;
    }
    const canaries = listed.value.map((question) => question.canary);
    if (canaries.length === 0) {
      return ok({ scanned: 0 });
    }
    const scanned = await this.ports.corpus.scan(canaries);
    if (!scanned.ok) {
      return err(
        appError('unavailable', 'the canary scan could not run', {
          cause: scanned.error.code,
        }),
      );
    }
    const hits: readonly CanaryHit[] = scanned.value;
    if (hits.length > 0) {
      this.deps.logger.error('canary token found in the corpus', { hits: hits.length });
      return err(appError('invariant_violated', 'a canary token reached the corpus', { hits }));
    }
    return ok({ scanned: canaries.length });
  }
}

// SPDX-License-Identifier: Apache-2.0
// Zero-shot probe runner for the retirement check of a derived unit: it asks each probe with the
// unit's visible body as the only context and scores the answers. It never touches the brain.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, sha256Hex, toIso, type AppError, type Result } from '@ambrosio/kernel';

import type { EvalScorer } from './eval-scorer';
import { inEvalTx } from './eval-uow';
import type {
  ArmContextPort,
  ArmItem,
  EvalAnswerModel,
  EvalRunRepository,
  EvalUnitOfWork,
} from './ports/eval';

export type T3ProbeInput = {
  readonly unitId: string;
  readonly unitBody: string;
  readonly unitBodySha256: string;
  readonly probes: readonly { probeId: string; question: string; expected: string }[];
  readonly modelProfile: string;
};

export type T3ProbeScore = { probeId: string; score: number };

export type T3ProbePorts = {
  runs: EvalRunRepository;
  uow: EvalUnitOfWork;
  model: EvalAnswerModel;
  scorer: EvalScorer;
  context: Pick<ArmContextPort, 'policyBundle'>;
};

const PASS_THROUGH_CODES: readonly AppError['code'][] = [
  'conflict',
  'validation_failed',
  'invariant_violated',
  'not_found',
  'forbidden',
  'precondition_failed',
];

function toProbeFailure(error: AppError): AppError {
  if (error.code === 'unavailable' || PASS_THROUGH_CODES.includes(error.code)) {
    return error;
  }
  return appError('unavailable', error.message, { ...error.details, cause: error.code });
}

export class T3ProbeAdapter {
  private readonly deps: AppDeps;
  private readonly ports: T3ProbePorts;

  constructor(deps: AppDeps, ports: T3ProbePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Answers every probe once, scores it, stores the scores as `params.probeScores` on a run of
   * kind `t3-probe` and completes the run. A body whose hash differs from the stated one is
   * refused before anything is written; a failed model call ends the run `failed` as `unavailable`.
   */
  async runZeroShot(
    ctx: UseCaseContext,
    input: T3ProbeInput,
  ): Promise<Result<readonly T3ProbeScore[]>> {
    void ctx;
    if (sha256Hex(input.unitBody) !== input.unitBodySha256) {
      return err(
        appError('validation_failed', 'the unit body does not match its stated hash', {
          unitId: input.unitId,
        }),
      );
    }
    if (new Set(input.probes.map((probe) => probe.probeId)).size !== input.probes.length) {
      return err(appError('validation_failed', 'a probe id appears twice'));
    }

    const started = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.start(tx, {
        kind: 't3-probe',
        acceptanceFileVersion: null,
        key: null,
        params: {
          unitId: input.unitId,
          unitBodySha256: input.unitBodySha256,
          modelProfile: input.modelProfile,
          probeCount: input.probes.length,
        },
      }),
    );
    if (!started.ok) {
      return err(toProbeFailure(started.error));
    }
    const runId = started.value.id;
    const epoch = started.value.leaseEpoch;

    const scored = await this.scoreProbes(input);
    if (!scored.ok) {
      const failure = toProbeFailure(scored.error);
      await this.finishFailed(runId, epoch, failure);
      return err(failure);
    }

    const stored = await inEvalTx(this.ports.uow, async (tx) => {
      const patched = await this.ports.runs.updateParams(tx, runId, epoch, {
        probeScores: scored.value,
      });
      if (!patched.ok) {
        return patched;
      }
      return this.ports.runs.finish(tx, runId, epoch, { status: 'completed' });
    });
    if (!stored.ok) {
      return err(toProbeFailure(stored.error));
    }
    return ok(scored.value);
  }

  private async scoreProbes(input: T3ProbeInput): Promise<Result<readonly T3ProbeScore[]>> {
    const params = await this.ports.model.paramsFor(input.modelProfile);
    if (!params.ok) {
      return params;
    }
    const policy = await this.ports.context.policyBundle();
    if (!policy.ok) {
      return policy;
    }
    const measurement = await this.ports.scorer.calibratedMeasurement(
      input.modelProfile,
      toIso(this.deps.clock.now()),
    );
    if (!measurement.ok) {
      return measurement;
    }
    const judging = measurement.value === null ? 'unavailable' : 'judge';
    const context: readonly ArmItem[] = [
      { ref: input.unitId, text: input.unitBody, unitKey: null, score: 1 },
    ];
    const scores: T3ProbeScore[] = [];
    for (const probe of input.probes) {
      const answer = await this.ports.model.answer(
        {
          arm: 'oracle',
          question: { id: probe.probeId, question: probe.question },
          policy: policy.value,
          context,
        },
        params.value,
      );
      if (!answer.ok) {
        return answer;
      }
      const score = await this.ports.scorer.scoreProbeAnswer({
        expected: probe.expected,
        answerText: answer.value.text,
        judging,
        judgeProfile: input.modelProfile,
      });
      if (!score.ok) {
        return score;
      }
      scores.push({ probeId: probe.probeId, score: score.value.score });
    }
    return ok(scores);
  }

  private async finishFailed(runId: string, epoch: number, failure: AppError): Promise<void> {
    const finished = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.runs.finish(tx, runId, epoch, { status: 'failed', error: failure.code }),
    );
    if (!finished.ok) {
      this.deps.logger.warn('a zero-shot probe run could not be marked failed', {
        runId,
        code: finished.error.code,
      });
    }
  }
}

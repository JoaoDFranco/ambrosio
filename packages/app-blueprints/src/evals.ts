// SPDX-License-Identifier: Apache-2.0
// Blueprint evaluation runs and regression case capture.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import {
  aggregateRun,
  caseFromPostMergeBug,
  caseFromRevert,
  caseFromVerdict,
  combineRubricScores,
  evalCaseFailure,
  gradeCase,
  validateEvalCase,
  validateEvalInputRef,
  type EvalCase,
  type EvalCaseResult,
  type EvalRunRecord,
  type GraderSpec,
  type HumanVerdict,
} from '@ambrosio/domain-blueprints';

import { BlueprintService } from './blueprints.js';
import type { BlueprintPorts, EvalRunBagMode, StoredEvalRunRow } from './ports/blueprints.js';

export type RunEvalsOptions = {
  readonly model: string;
  readonly isAgentPackage?: boolean;
};

export type StoredEvalRun = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly blueprintVersion: string;
  readonly model: string;
  readonly bagMode: EvalRunBagMode;
  readonly results: EvalRunRecord;
  readonly score: number | null;
  readonly aborted: boolean;
  readonly abortError?: AppError;
};

export type RegressionCaseKind = 'verdict' | 'revert' | 'post_merge_bug';

export type AddRegressionCaseInput = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly inputRef: string;
  readonly expected: unknown;
  readonly graders: readonly GraderSpec[];
} & (
  | { readonly kind: 'verdict'; readonly verdict: HumanVerdict }
  | { readonly kind: 'revert'; readonly reason: string; readonly linkedRunId: string }
  | { readonly kind: 'post_merge_bug'; readonly linkedRunId: string }
);

export class BlueprintEvalService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: BlueprintPorts;
  private readonly registry: BlueprintService;

  constructor(deps: AppDeps, ports: BlueprintPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.ports = ports;
    this.registry = new BlueprintService(deps, ports);
  }

  async runEvals(
    ctx: UseCaseContext,
    key: string,
    version: string,
    options: RunEvalsOptions,
  ): Promise<Result<readonly StoredEvalRun[], AppError>> {
    const bagModes: readonly EvalRunBagMode[] = options.isAgentPackage
      ? (['empty', 'starter'] as const)
      : (['empty'] as const);
    const effective = await this.registry.loadEffectiveForVersion(ctx, key, version);
    if (!effective.ok) {
      return effective;
    }
    const casesLoaded = await this.uow.read((tx) => this.ports.evalCases.listForBlueprint(tx, key));
    if (!casesLoaded.ok) {
      return casesLoaded;
    }
    const evalCases = casesLoaded.value;
    const runs: StoredEvalRun[] = [];
    for (const bagMode of bagModes) {
      const executed = await this.executeRun(
        ctx,
        key,
        version,
        options.model,
        bagMode,
        effective.value,
        evalCases,
      );
      if (!executed.ok) {
        return executed;
      }
      runs.push(executed.value);
    }
    return ok(runs);
  }

  async addRegressionCase(
    ctx: UseCaseContext,
    input: AddRegressionCaseInput,
  ): Promise<Result<EvalCase, AppError>> {
    void ctx;
    const inputRefValid = validateEvalInputRef(input.inputRef);
    if (!inputRefValid.ok) {
      return inputRefValid;
    }
    if (input.kind === 'revert' || input.kind === 'post_merge_bug') {
      const trimmed = input.linkedRunId.trim();
      if (trimmed.length === 0) {
        return err(appError('validation_failed', 'Regression case must link to a run id'));
      }
    }
    const evalCase = buildRegressionCase(input);
    const valid = validateEvalCase(evalCase);
    if (!valid.ok) {
      return valid;
    }
    return this.uow.run(async (tx) => {
      const inserted = await this.ports.evalCases.insert(tx, evalCase);
      if (!inserted.ok) {
        return inserted;
      }
      return ok(evalCase);
    });
  }

  private async executeRun(
    ctx: UseCaseContext,
    key: string,
    version: string,
    model: string,
    bagMode: EvalRunBagMode,
    effective: Parameters<BlueprintService['pinFromEffective']>[0],
    evalCases: readonly EvalCase[],
  ): Promise<Result<StoredEvalRun, AppError>> {
    const caseResults: EvalCaseResult[] = [];
    let aborted = false;
    let abortError: AppError | undefined;
    for (const evalCase of evalCases) {
      if (aborted) {
        break;
      }
      const outcome = await this.ports.evalRunner.runCase(ctx, {
        blueprintKey: key,
        version,
        caseId: evalCase.id,
        inputRef: evalCase.inputRef,
        bagMode,
        effective,
      });
      if (outcome.kind === 'failed') {
        caseResults.push(evalCaseFailure(evalCase.id, outcome.error));
        continue;
      }
      const graded = gradeCase(
        evalCase,
        outcome.output,
        this.ports.schemaValidator,
        outcome.humanLabel,
      );
      const rubricScores: number[] = [];
      if (
        outcome.humanLabel === undefined &&
        graded.deterministicResults.every((result) => result.passed)
      ) {
        for (const request of graded.rubricRequests) {
          const rubricScore = await this.ports.evalRunner.scoreRubric(ctx, request);
          if (!rubricScore.ok) {
            caseResults.push(evalCaseFailure(evalCase.id, rubricScore.error));
            aborted = true;
            abortError = rubricScore.error;
            break;
          }
          rubricScores.push(rubricScore.value);
        }
      }
      if (aborted) {
        continue;
      }
      const combined = combineRubricScores(graded, rubricScores, outcome.humanLabel);
      if (!combined.ok) {
        caseResults.push(evalCaseFailure(evalCase.id, combined.error));
        aborted = true;
        abortError = combined.error;
        continue;
      }
      caseResults.push(
        Object.freeze({
          caseId: evalCase.id,
          passed: combined.value.passed,
          score: combined.value.score,
        }),
      );
    }
    const summary = aggregateRun(caseResults);
    const record: EvalRunRecord = Object.freeze({
      summary,
      cases: Object.freeze(caseResults),
    });
    const row: StoredEvalRunRow = Object.freeze({
      id: this.ids.next(),
      blueprintKey: key,
      blueprintVersion: version,
      model,
      bagMode,
      results: record,
      score: aborted ? null : summary.score,
      aborted,
      abortError,
      createdAt: this.clock.now(),
    });
    const persisted = await this.uow.run((tx) => this.ports.evalRuns.insert(tx, row));
    if (!persisted.ok) {
      return persisted;
    }
    return ok({
      id: row.id,
      blueprintKey: row.blueprintKey,
      blueprintVersion: row.blueprintVersion,
      model: row.model,
      bagMode: row.bagMode,
      results: row.results,
      score: row.score,
      aborted: row.aborted,
      abortError: row.abortError,
    });
  }
}

function buildRegressionCase(input: AddRegressionCaseInput): EvalCase {
  switch (input.kind) {
    case 'verdict':
      return caseFromVerdict({
        id: input.id,
        blueprintKey: input.blueprintKey,
        inputRef: input.inputRef,
        expected: input.expected,
        graders: input.graders,
        verdict: input.verdict,
      });
    case 'revert':
      return caseFromRevert({
        id: input.id,
        blueprintKey: input.blueprintKey,
        inputRef: input.inputRef,
        expected: input.expected,
        graders: input.graders,
        reason: input.reason,
        linkedRunId: input.linkedRunId,
      });
    case 'post_merge_bug':
      return caseFromPostMergeBug({
        id: input.id,
        blueprintKey: input.blueprintKey,
        inputRef: input.inputRef,
        expected: input.expected,
        graders: input.graders,
        linkedRunId: input.linkedRunId,
      });
    default: {
      const exhaustive: never = input;
      void exhaustive;
      throw new Error('unhandled regression case kind');
    }
  }
}

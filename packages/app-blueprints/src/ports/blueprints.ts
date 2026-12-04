// SPDX-License-Identifier: Apache-2.0
// Outbound ports for blueprint registry, overlays, compilation and evaluations.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Page, Result } from '@ambrosio/kernel';
import type { BlueprintPackageFile } from '@ambrosio/domain-blueprints';
import type {
  Blueprint,
  BlueprintOverlay,
  BlueprintStatus,
  EffectiveBlueprint,
} from '@ambrosio/domain-blueprints';
import type {
  EvalCase,
  EvalRunRecord,
  HumanLabelOverride,
  RubricGradeRequest,
  SchemaValidator,
} from '@ambrosio/domain-blueprints';
import type { CompileTarget } from '@ambrosio/schemas';

export type { CompileTarget };

export type BlueprintListItem = {
  readonly key: string;
  readonly version: string;
  readonly title: string;
  readonly lane: string;
  readonly status: BlueprintStatus;
};

export type StoredBlueprintRecord = {
  readonly key: string;
  readonly version: string;
  readonly pack: string;
  readonly manifest: Blueprint['manifest'];
  readonly contentHash: string;
  readonly status: BlueprintStatus;
  readonly files: readonly BlueprintPackageFile[];
};

export type StoredOverlayRow = {
  readonly blueprintKey: string;
  readonly layer: BlueprintOverlay['layer'];
  readonly pack: string;
  readonly patch: BlueprintOverlay['patch'];
};

export type StoredEvalCaseRow = EvalCase;

export type EvalRunBagMode = 'empty' | 'starter';

export type StoredEvalRunRow = {
  readonly id: string;
  readonly blueprintKey: string;
  readonly blueprintVersion: string;
  readonly model: string;
  readonly bagMode: EvalRunBagMode;
  readonly results: EvalRunRecord;
  readonly score: number | null;
  readonly aborted: boolean;
  readonly abortError?: AppError;
  readonly createdAt: Date;
};

export type BlueprintListQuery = {
  readonly cursor?: string;
  readonly limit?: number;
};

export interface BlueprintRepository {
  list(tx: Tx, query: BlueprintListQuery): Promise<Result<Page<BlueprintListItem>, AppError>>;
  get(
    tx: Tx,
    key: string,
    version?: string,
  ): Promise<Result<StoredBlueprintRecord | null, AppError>>;
  findLatestPublished(tx: Tx, key: string): Promise<Result<StoredBlueprintRecord | null, AppError>>;
  updateStatus(
    tx: Tx,
    key: string,
    version: string,
    status: BlueprintStatus,
  ): Promise<Result<void, AppError>>;
  insert(tx: Tx, row: StoredBlueprintRecord): Promise<Result<void, AppError>>;
}

export interface OverlayRepository {
  /**
   * Lists overlays for a blueprint. Organisation and team layer overlays are always included.
   * Repo-layer overlays are included only for the named repository; a null or undefined `repo`
   * means no repo-layer overlays at all.
   */
  listForBlueprint(
    tx: Tx,
    blueprintKey: string,
    repo?: string | null,
  ): Promise<Result<readonly StoredOverlayRow[], AppError>>;
}

export interface EvalCaseRepository {
  listForBlueprint(
    tx: Tx,
    blueprintKey: string,
  ): Promise<Result<readonly StoredEvalCaseRow[], AppError>>;
  insert(tx: Tx, row: StoredEvalCaseRow): Promise<Result<void, AppError>>;
}

export interface EvalRunRepository {
  insert(tx: Tx, row: StoredEvalRunRow): Promise<Result<void, AppError>>;
  /**
   * Returns the newest run with a non-null score (completed runs only; aborted runs are skipped),
   * optionally restricted to one bag mode.
   */
  latestForVersion(
    tx: Tx,
    blueprintKey: string,
    version: string,
    bagMode?: EvalRunBagMode,
  ): Promise<Result<StoredEvalRunRow | null, AppError>>;
  listForVersion(
    tx: Tx,
    blueprintKey: string,
    version: string,
  ): Promise<Result<readonly StoredEvalRunRow[], AppError>>;
}

export type CompilerFile = {
  readonly path: string;
  readonly content: string;
  readonly sha256: string;
};

export type CompilerArtifact = {
  readonly files: readonly CompilerFile[];
  readonly contentHash: string;
};

export interface BlueprintCompiler {
  compile(
    effective: EffectiveBlueprint,
    target: CompileTarget,
    files: readonly BlueprintPackageFile[],
  ): Promise<Result<CompilerArtifact, AppError>>;
}

export type EvalRunnerCaseInput = {
  readonly blueprintKey: string;
  readonly version: string;
  readonly caseId: string;
  readonly inputRef: string;
  readonly bagMode: EvalRunBagMode;
  readonly effective: EffectiveBlueprint;
};

export type EvalRunnerCaseOutcome =
  | {
      readonly kind: 'output';
      readonly output: unknown;
      readonly humanLabel?: HumanLabelOverride;
    }
  | { readonly kind: 'failed'; readonly error: AppError };

export interface EvalRunner {
  runCase(ctx: UseCaseContext, input: EvalRunnerCaseInput): Promise<EvalRunnerCaseOutcome>;
  scoreRubric(ctx: UseCaseContext, request: RubricGradeRequest): Promise<Result<number, AppError>>;
}

export interface PolicySource {
  blueprintLockedKeys(
    ctx: UseCaseContext,
    blueprintKey: string,
  ): Promise<Result<readonly string[], AppError>>;
}

/** Ports required by blueprint application services. */
export type BlueprintPorts = {
  readonly blueprints: BlueprintRepository;
  readonly overlays: OverlayRepository;
  readonly evalCases: EvalCaseRepository;
  readonly evalRuns: EvalRunRepository;
  readonly compiler: BlueprintCompiler;
  readonly evalRunner: EvalRunner;
  /** Injected so json_schema graders can validate outputs against referenced schemas. */
  readonly schemaValidator: SchemaValidator;
  readonly policies: PolicySource;
};

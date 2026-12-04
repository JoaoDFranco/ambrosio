// SPDX-License-Identifier: Apache-2.0
// In-memory blueprint ports and deterministic test doubles.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  PAYLOAD_HASH_PREFIX,
  appError,
  canonicalJson,
  hashPayload,
  sha256Hex,
  type AppError,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { BlueprintPackageFile, EffectiveBlueprint } from '@ambrosio/domain-blueprints';
import type { CompileTarget } from '@ambrosio/schemas';

import type {
  BlueprintCompiler,
  BlueprintListItem,
  BlueprintListQuery,
  BlueprintRepository,
  CompilerArtifact,
  EvalCaseRepository,
  EvalRunBagMode,
  EvalRunRepository,
  EvalRunner,
  EvalRunnerCaseInput,
  EvalRunnerCaseOutcome,
  OverlayRepository,
  PolicySource,
  StoredBlueprintRecord,
  StoredEvalCaseRow,
  StoredEvalRunRow,
  StoredOverlayRow,
} from '../ports/blueprints.js';
import type {
  HumanLabelOverride,
  RubricGradeRequest,
  SchemaValidator,
} from '@ambrosio/domain-blueprints';

/** Accepts every schema id; use only in tests without json_schema graders. */
export const acceptAllSchemaValidator: SchemaValidator = () => ok(undefined);

/** Rejects every schema id to mirror a fail-closed port. */
export const failClosedSchemaValidator: SchemaValidator = (schemaId) =>
  err(appError('precondition_failed', 'Schema validation is not available', { schemaId }));

/** Passes only when the value is an object with ok: true (test double for json_schema graders). */
export const requireOkTrueSchemaValidator: SchemaValidator = (_schemaId, value) => {
  if (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly ok?: boolean }).ok === true
  ) {
    return ok(undefined);
  }
  return err(appError('validation_failed', 'Output does not conform to the referenced schema'));
};

function compareCompiledPaths(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export class InMemoryBlueprintRepository implements BlueprintRepository {
  private readonly rows = new Map<string, StoredBlueprintRecord>();

  private rowKey(key: string, version: string): string {
    return `${key}@${version}`;
  }

  seed(row: StoredBlueprintRecord): void {
    this.rows.set(this.rowKey(row.key, row.version), row);
  }

  all(): readonly StoredBlueprintRecord[] {
    return [...this.rows.values()];
  }

  async list(
    tx: Tx,
    query: BlueprintListQuery,
  ): Promise<Result<Page<BlueprintListItem>, AppError>> {
    void tx;
    const sorted = [...this.rows.values()].sort((left, right) => {
      const keyCmp = left.key.localeCompare(right.key);
      if (keyCmp !== 0) {
        return keyCmp;
      }
      return left.version.localeCompare(right.version);
    });
    const items: BlueprintListItem[] = sorted.map((row) => ({
      key: row.key,
      version: row.version,
      title: row.manifest.metadata.description,
      lane: row.manifest.spec.lane,
      status: row.status,
    }));
    const start = query.cursor === undefined ? 0 : Number(query.cursor);
    const limit = query.limit ?? 50;
    const slice = items.slice(start, start + limit);
    const next = start + limit < items.length ? String(start + limit) : null;
    return await Promise.resolve(ok({ items: slice, nextCursor: next }));
  }

  async get(
    tx: Tx,
    key: string,
    version?: string,
  ): Promise<Result<StoredBlueprintRecord | null, AppError>> {
    void tx;
    if (version !== undefined) {
      return await Promise.resolve(ok(this.rows.get(this.rowKey(key, version)) ?? null));
    }
    const matches = [...this.rows.values()]
      .filter((row) => row.key === key)
      .sort((left, right) => right.version.localeCompare(left.version));
    return await Promise.resolve(ok(matches[0] ?? null));
  }

  async findLatestPublished(
    tx: Tx,
    key: string,
  ): Promise<Result<StoredBlueprintRecord | null, AppError>> {
    void tx;
    const published = [...this.rows.values()]
      .filter((row) => row.key === key && row.status === 'published')
      .sort((left, right) => right.version.localeCompare(left.version));
    return await Promise.resolve(ok(published[0] ?? null));
  }

  async updateStatus(
    tx: Tx,
    key: string,
    version: string,
    status: StoredBlueprintRecord['status'],
  ): Promise<Result<void, AppError>> {
    void tx;
    const existing = this.rows.get(this.rowKey(key, version));
    if (existing === undefined) {
      return await Promise.resolve(err(appError('not_found', 'blueprint version not found')));
    }
    this.rows.set(
      this.rowKey(key, version),
      Object.freeze({
        ...existing,
        status,
      }),
    );
    return await Promise.resolve(ok(undefined));
  }

  async insert(tx: Tx, row: StoredBlueprintRecord): Promise<Result<void, AppError>> {
    void tx;
    const key = this.rowKey(row.key, row.version);
    if (this.rows.has(key)) {
      return await Promise.resolve(err(appError('conflict', 'blueprint version already exists')));
    }
    this.rows.set(key, row);
    return await Promise.resolve(ok(undefined));
  }
}

export class InMemoryOverlayRepository implements OverlayRepository {
  private readonly rows: StoredOverlayRow[] = [];

  seed(...rows: readonly StoredOverlayRow[]): void {
    this.rows.push(...rows);
  }

  async listForBlueprint(
    tx: Tx,
    blueprintKey: string,
    repo?: string | null,
  ): Promise<Result<readonly StoredOverlayRow[], AppError>> {
    void tx;
    const filtered = this.rows.filter((row) => {
      if (row.blueprintKey !== blueprintKey) {
        return false;
      }
      if (row.layer === 'repo') {
        return repo !== undefined && repo !== null && row.pack === repo;
      }
      return true;
    });
    return await Promise.resolve(ok(filtered));
  }
}

export class InMemoryEvalCaseRepository implements EvalCaseRepository {
  private readonly rows: StoredEvalCaseRow[] = [];

  seed(...rows: readonly StoredEvalCaseRow[]): void {
    this.rows.push(...rows);
  }

  all(): readonly StoredEvalCaseRow[] {
    return [...this.rows];
  }

  async listForBlueprint(
    tx: Tx,
    blueprintKey: string,
  ): Promise<Result<readonly StoredEvalCaseRow[], AppError>> {
    void tx;
    return await Promise.resolve(ok(this.rows.filter((row) => row.blueprintKey === blueprintKey)));
  }

  async insert(tx: Tx, row: StoredEvalCaseRow): Promise<Result<void, AppError>> {
    void tx;
    if (this.rows.some((entry) => entry.id === row.id)) {
      return await Promise.resolve(err(appError('conflict', 'eval case id already exists')));
    }
    this.rows.push(row);
    return await Promise.resolve(ok(undefined));
  }
}

export class InMemoryEvalRunRepository implements EvalRunRepository {
  private readonly rows: StoredEvalRunRow[] = [];

  seed(...rows: readonly StoredEvalRunRow[]): void {
    this.rows.push(...rows);
  }

  all(): readonly StoredEvalRunRow[] {
    return [...this.rows];
  }

  async insert(tx: Tx, row: StoredEvalRunRow): Promise<Result<void, AppError>> {
    void tx;
    this.rows.push(row);
    return await Promise.resolve(ok(undefined));
  }

  async latestForVersion(
    tx: Tx,
    blueprintKey: string,
    version: string,
    bagMode?: EvalRunBagMode,
  ): Promise<Result<StoredEvalRunRow | null, AppError>> {
    void tx;
    const matches = this.rows
      .filter((row) => {
        if (row.blueprintKey !== blueprintKey || row.blueprintVersion !== version) {
          return false;
        }
        if (bagMode !== undefined && row.bagMode !== bagMode) {
          return false;
        }
        return row.score !== null;
      })
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
    return await Promise.resolve(ok(matches[0] ?? null));
  }

  async listForVersion(
    tx: Tx,
    blueprintKey: string,
    version: string,
  ): Promise<Result<readonly StoredEvalRunRow[], AppError>> {
    void tx;
    return await Promise.resolve(
      ok(
        this.rows.filter(
          (row) => row.blueprintKey === blueprintKey && row.blueprintVersion === version,
        ),
      ),
    );
  }
}

/** Deterministic compiler: one synthetic file per target keyed by content hash inputs. */
export class FakeBlueprintCompiler implements BlueprintCompiler {
  async compile(
    effective: EffectiveBlueprint,
    target: CompileTarget,
    files: readonly BlueprintPackageFile[],
  ): Promise<Result<CompilerArtifact, AppError>> {
    const payload = hashPayload({
      target,
      key: effective.blueprint.manifest.metadata.key,
      version: effective.blueprint.manifest.metadata.version,
      effectiveHash: hashPayload({
        modelClass: effective.modelClass,
        skills: effective.skills,
      }),
      files: files.map((file) => ({ path: file.path, content: file.content })),
    });
    const bundleContent = canonicalJson({ target, payload, kind: 'bundle' });
    const manifestContent = canonicalJson({
      target,
      key: effective.blueprint.manifest.metadata.key,
    });
    const metaContent = canonicalJson({
      target,
      version: effective.blueprint.manifest.metadata.version,
    });
    const bundlePath = `compiled/${target}/bundle.json`;
    const manifestPath = `compiled/${target}/manifest.json`;
    const metaPath = `compiled/${target}/meta.json`;
    const compiledFiles = [
      {
        path: metaPath,
        content: metaContent,
        sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(metaContent)}`,
      },
      {
        path: bundlePath,
        content: bundleContent,
        sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(bundleContent)}`,
      },
      {
        path: manifestPath,
        content: manifestContent,
        sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(manifestContent)}`,
      },
    ];
    const sorted = [...compiledFiles].sort((left, right) =>
      compareCompiledPaths(left.path, right.path),
    );
    const contentHash = hashPayload(
      sorted.map((file) => Object.freeze({ path: file.path, sha256: file.sha256 })),
    );
    return await Promise.resolve(ok({ files: compiledFiles, contentHash }));
  }
}

type ScriptedCaseKey = `${string}:${EvalRunBagMode}:${string}`;

export class ScriptedEvalRunner implements EvalRunner {
  private readonly outputs = new Map<ScriptedCaseKey, EvalRunnerCaseOutcome>();
  private readonly rubricScores = new Map<string, number>();
  private readonly rubricFailures = new Map<string, AppError>();
  private readonly failures = new Map<ScriptedCaseKey, AppError>();

  scriptOutput(
    blueprintKey: string,
    bagMode: EvalRunBagMode,
    caseId: string,
    output: unknown,
    humanLabel?: HumanLabelOverride,
  ): void {
    this.outputs.set(`${blueprintKey}:${bagMode}:${caseId}`, {
      kind: 'output',
      output,
      humanLabel,
    });
  }

  scriptFailure(
    blueprintKey: string,
    bagMode: EvalRunBagMode,
    caseId: string,
    error: AppError,
  ): void {
    this.failures.set(`${blueprintKey}:${bagMode}:${caseId}`, error);
  }

  scriptRubric(caseId: string, score: number): void {
    this.rubricScores.set(caseId, score);
  }

  scriptRubricFailure(caseId: string, error: AppError): void {
    this.rubricFailures.set(caseId, error);
  }

  async runCase(ctx: UseCaseContext, input: EvalRunnerCaseInput): Promise<EvalRunnerCaseOutcome> {
    void ctx;
    const key: ScriptedCaseKey = `${input.blueprintKey}:${input.bagMode}:${input.caseId}`;
    const failure = this.failures.get(key);
    if (failure !== undefined) {
      return await Promise.resolve({ kind: 'failed', error: failure });
    }
    const scripted = this.outputs.get(key);
    if (scripted !== undefined) {
      return await Promise.resolve(scripted);
    }
    return await Promise.resolve({
      kind: 'output',
      output: { inputRef: input.inputRef, bagMode: input.bagMode },
    });
  }

  async scoreRubric(
    ctx: UseCaseContext,
    request: RubricGradeRequest,
  ): Promise<Result<number, AppError>> {
    void ctx;
    const rubricFailure = this.rubricFailures.get(request.caseId);
    if (rubricFailure !== undefined) {
      return await Promise.resolve(err(rubricFailure));
    }
    const score = this.rubricScores.get(request.caseId);
    if (score === undefined) {
      return await Promise.resolve(ok(0.5));
    }
    return await Promise.resolve(ok(score));
  }
}

export class StaticPolicySource implements PolicySource {
  private readonly lockedKeys: readonly string[];

  constructor(lockedKeys: readonly string[] = []) {
    this.lockedKeys = lockedKeys;
  }

  async blueprintLockedKeys(
    ctx: UseCaseContext,
    blueprintKey: string,
  ): Promise<Result<readonly string[], AppError>> {
    void ctx;
    void blueprintKey;
    return await Promise.resolve(ok(this.lockedKeys));
  }
}

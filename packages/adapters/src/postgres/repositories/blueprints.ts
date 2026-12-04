// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL blueprint registry, overlay, eval case and eval run repositories on the app pool.
 * A blueprint version is immutable by content hash: the manifest and its package files are
 * written once inside the `manifest` column and only the status moves afterwards.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  BlueprintListItem,
  BlueprintListQuery,
  BlueprintRepository,
  EvalCaseRepository,
  EvalRunBagMode,
  EvalRunRepository,
  OverlayRepository,
  StoredBlueprintRecord,
  StoredEvalCaseRow,
  StoredEvalRunRow,
  StoredOverlayRow,
} from '@ambrosio/app-blueprints';
import {
  appError,
  clampLimit,
  err,
  ok,
  type AppError,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import { BlueprintManifest } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql, type Insertable, type Selectable } from 'kysely';

import type {
  BlueprintOverlayTable,
  BlueprintTable,
  EvalCaseTable,
  EvalRunTable,
} from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  compareVersions,
  cursorText,
  decodePageCursor,
  decodeStored,
  errOf,
  jsonbOf,
  pageOf,
  throwFailure,
} from './repository-support.js';

type BlueprintStatus = StoredBlueprintRecord['status'];

const BlueprintEnvelopeSchema = Type.Object(
  {
    manifest: BlueprintManifest,
    files: Type.Array(
      Type.Object({ path: Type.String(), content: Type.String() }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

const ALLOWED_TRANSITIONS: ReadonlyMap<BlueprintStatus, BlueprintStatus> = new Map([
  ['draft', 'published'],
  ['published', 'retired'],
]);

const OVERLAY_LAYER_ORDER: Readonly<Record<StoredOverlayRow['layer'], number>> = {
  org: 0,
  team: 1,
  repo: 2,
  personal: 3,
};

function blueprintOf(row: Selectable<BlueprintTable>): StoredBlueprintRecord {
  const decoded = decodeStored(BlueprintEnvelopeSchema, row.manifest, 'blueprint');
  if (!decoded.ok) {
    throwFailure('schema_mismatch', decoded.error.message);
  }
  return {
    key: row.key,
    version: row.version,
    pack: row.pack,
    manifest: decoded.value.manifest,
    contentHash: row.content_hash,
    status: row.status,
    files: decoded.value.files,
  };
}

function guarded<T>(read: () => T): Result<T, AppError> {
  try {
    return ok(read());
  } catch (error) {
    return errOf(error);
  }
}

/** Kysely implementation of {@link BlueprintRepository}; wire it with the app pool. */
export class PgBlueprintRepository implements BlueprintRepository {
  async list(
    tx: Tx,
    query: BlueprintListQuery,
  ): Promise<Result<Page<BlueprintListItem>, AppError>> {
    const limit = clampLimit(query.limit);
    const position = decodePageCursor(query.cursor);
    if (!position.ok) {
      return position;
    }
    let after: { readonly key: string; readonly version: string } | null = null;
    if (position.value !== null) {
      const key = cursorText(position.value, 'key');
      const version = cursorText(position.value, 'version');
      if (!key.ok) {
        return key;
      }
      if (!version.ok) {
        return version;
      }
      after = { key: key.value, version: version.value };
    }
    try {
      let select = txOf(tx).selectFrom('public.blueprint').selectAll();
      if (after !== null) {
        select = select.where(sql<boolean>`(key, version) > (${after.key}, ${after.version})`);
      }
      const rows = await select
        .orderBy('key', 'asc')
        .orderBy('version', 'asc')
        .limit(limit + 1)
        .execute();
      return guarded(() =>
        pageOf(
          rows,
          limit,
          (row): BlueprintListItem => {
            const record = blueprintOf(row);
            return {
              key: record.key,
              version: record.version,
              title: record.manifest.metadata.description,
              lane: record.manifest.spec.lane,
              status: record.status,
            };
          },
          (row) => ({ key: row.key, version: row.version }),
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  /** Returns an exact version, or the highest version of the key when none is named. */
  async get(
    tx: Tx,
    key: string,
    version?: string,
  ): Promise<Result<StoredBlueprintRecord | null, AppError>> {
    try {
      let select = txOf(tx).selectFrom('public.blueprint').selectAll().where('key', '=', key);
      if (version !== undefined) {
        select = select.where('version', '=', version);
      }
      const rows = await select.execute();
      return guarded(() => {
        const newest = [...rows].sort((a, b) => compareVersions(b.version, a.version))[0];
        return newest === undefined ? null : blueprintOf(newest);
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async findLatestPublished(
    tx: Tx,
    key: string,
  ): Promise<Result<StoredBlueprintRecord | null, AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.blueprint')
        .selectAll()
        .where('key', '=', key)
        .where('status', '=', 'published')
        .execute();
      return guarded(() => {
        const newest = [...rows].sort((a, b) => compareVersions(b.version, a.version))[0];
        return newest === undefined ? null : blueprintOf(newest);
      });
    } catch (error) {
      return errOf(error);
    }
  }

  /** Moves a version draft to published or published to retired; nothing else is allowed. */
  async updateStatus(
    tx: Tx,
    key: string,
    version: string,
    status: BlueprintStatus,
  ): Promise<Result<void, AppError>> {
    try {
      const trx = txOf(tx);
      const current = await trx
        .selectFrom('public.blueprint')
        .select('status')
        .where('key', '=', key)
        .where('version', '=', version)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'blueprint version not found'));
      }
      if (ALLOWED_TRANSITIONS.get(current.status) !== status) {
        return err(
          appError('precondition_failed', `a ${current.status} blueprint cannot become ${status}`),
        );
      }
      const updated = await trx
        .updateTable('public.blueprint')
        .set({ status, updated_at: new Date() })
        .where('key', '=', key)
        .where('version', '=', version)
        .where('status', '=', current.status)
        .returning('id')
        .executeTakeFirst();
      return updated === undefined
        ? err(appError('conflict', 'blueprint status changed concurrently'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Stores a new version. Re-inserting the same version with the same content hash succeeds
   * without a write; a different hash for an existing version is a `conflict`.
   */
  async insert(tx: Tx, row: StoredBlueprintRecord): Promise<Result<void, AppError>> {
    const manifest = jsonbOf<BlueprintTable['manifest']>({
      manifest: row.manifest,
      files: row.files,
    });
    if (!manifest.ok) {
      return err(manifest.error);
    }
    const values: Insertable<BlueprintTable> = {
      key: row.key,
      version: row.version,
      pack: row.pack,
      manifest: manifest.value,
      content_hash: row.contentHash,
      status: row.status,
    };
    try {
      const trx = txOf(tx);
      const inserted = await trx
        .insertInto('public.blueprint')
        .values(values)
        .onConflict((conflict) => conflict.columns(['key', 'version']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted !== undefined) {
        return ok(undefined);
      }
      const existing = await trx
        .selectFrom('public.blueprint')
        .select('content_hash')
        .where('key', '=', row.key)
        .where('version', '=', row.version)
        .executeTakeFirst();
      return existing !== undefined && existing.content_hash === row.contentHash
        ? ok(undefined)
        : err(appError('conflict', 'blueprint version already exists with a different hash'));
    } catch (error) {
      return errOf(error);
    }
  }
}

function overlayOf(row: Selectable<BlueprintOverlayTable>): StoredOverlayRow {
  return {
    blueprintKey: row.blueprint_key,
    layer: row.layer,
    pack: row.pack,
    patch: row.patch as StoredOverlayRow['patch'],
  };
}

/** Kysely implementation of {@link OverlayRepository}; wire it with the app pool. */
export class PgOverlayRepository implements OverlayRepository {
  /**
   * Organisation, team and personal overlays always apply. A repo overlay is returned only when
   * its pack names the requested repository. Results run org, team, repo, personal.
   */
  async listForBlueprint(
    tx: Tx,
    blueprintKey: string,
    repo?: string | null,
  ): Promise<Result<readonly StoredOverlayRow[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.blueprint_overlay')
        .selectAll()
        .where('blueprint_key', '=', blueprintKey)
        .execute();
      const applicable = rows
        .filter((row) =>
          row.layer === 'repo' ? repo !== undefined && repo !== null && row.pack === repo : true,
        )
        .sort(
          (a, b) =>
            OVERLAY_LAYER_ORDER[a.layer] - OVERLAY_LAYER_ORDER[b.layer] ||
            (a.pack < b.pack ? -1 : a.pack > b.pack ? 1 : 0),
        );
      return ok(applicable.map(overlayOf));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Stores or replaces the overlay for a blueprint, layer and pack. */
  async upsert(tx: Tx, row: StoredOverlayRow): Promise<Result<void, AppError>> {
    const patch = jsonbOf<BlueprintOverlayTable['patch']>(row.patch);
    if (!patch.ok) {
      return err(patch.error);
    }
    try {
      await txOf(tx)
        .insertInto('public.blueprint_overlay')
        .values({
          blueprint_key: row.blueprintKey,
          layer: row.layer,
          pack: row.pack,
          patch: patch.value,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['blueprint_key', 'layer', 'pack'])
            .doUpdateSet({ patch: patch.value, updated_at: new Date() }),
        )
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

const EvalCaseExpectedSchema = Type.Object(
  { value: Type.Unknown(), details: Type.Optional(Type.Unknown()) },
  { additionalProperties: false },
);

function evalCaseOf(row: Selectable<EvalCaseTable>): StoredEvalCaseRow {
  const decoded = decodeStored(EvalCaseExpectedSchema, row.expected, 'eval case');
  if (!decoded.ok) {
    throwFailure('schema_mismatch', decoded.error.message);
  }
  return {
    id: row.id,
    blueprintKey: row.blueprint_key,
    inputRef: row.input_ref,
    expected: decoded.value.value,
    graders: row.graders as unknown as StoredEvalCaseRow['graders'],
    origin: row.origin,
    ...(decoded.value.details === undefined
      ? {}
      : { details: decoded.value.details as StoredEvalCaseRow['details'] }),
  };
}

/** Kysely implementation of {@link EvalCaseRepository}; wire it with the app pool. */
export class PgEvalCaseRepository implements EvalCaseRepository {
  async listForBlueprint(
    tx: Tx,
    blueprintKey: string,
  ): Promise<Result<readonly StoredEvalCaseRow[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.eval_case')
        .selectAll()
        .where('blueprint_key', '=', blueprintKey)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return guarded(() => rows.map(evalCaseOf));
    } catch (error) {
      return errOf(error);
    }
  }

  async insert(tx: Tx, row: StoredEvalCaseRow): Promise<Result<void, AppError>> {
    const expected = jsonbOf<EvalCaseTable['expected']>({
      value: row.expected === undefined ? null : row.expected,
      ...(row.details === undefined ? {} : { details: row.details }),
    });
    const graders = jsonbOf<EvalCaseTable['graders']>(row.graders);
    if (!expected.ok) {
      return err(expected.error);
    }
    if (!graders.ok) {
      return err(graders.error);
    }
    try {
      const inserted = await txOf(tx)
        .insertInto('public.eval_case')
        .values({
          id: row.id,
          blueprint_key: row.blueprintKey,
          input_ref: row.inputRef,
          expected: expected.value,
          graders: graders.value,
          origin: row.origin,
        })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .returning('id')
        .executeTakeFirst();
      return inserted === undefined
        ? err(appError('conflict', 'eval case id already exists'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

const EvalRunResultsSchema = Type.Object(
  {
    record: Type.Unknown(),
    aborted: Type.Boolean(),
    abortError: Type.Optional(
      Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

function evalRunOf(row: Selectable<EvalRunTable>): StoredEvalRunRow {
  const decoded = decodeStored(EvalRunResultsSchema, row.results, 'eval run');
  if (!decoded.ok) {
    throwFailure('schema_mismatch', decoded.error.message);
  }
  const { record, aborted, abortError } = decoded.value;
  return {
    id: row.id,
    blueprintKey: row.blueprint_key,
    blueprintVersion: row.blueprint_version,
    model: row.model,
    bagMode: row.bag_mode,
    results: record as StoredEvalRunRow['results'],
    score: row.score === null ? null : Number(row.score),
    aborted,
    ...(abortError === undefined
      ? {}
      : { abortError: abortError as unknown as NonNullable<StoredEvalRunRow['abortError']> }),
    createdAt: row.created_at,
  };
}

/** Kysely implementation of {@link EvalRunRepository}; wire it with the app pool. */
export class PgEvalRunRepository implements EvalRunRepository {
  async insert(tx: Tx, row: StoredEvalRunRow): Promise<Result<void, AppError>> {
    const results = jsonbOf<EvalRunTable['results']>({
      record: row.results,
      aborted: row.aborted,
      ...(row.abortError === undefined
        ? {}
        : { abortError: { code: row.abortError.code, message: row.abortError.message } }),
    });
    if (!results.ok) {
      return err(results.error);
    }
    try {
      const inserted = await txOf(tx)
        .insertInto('public.eval_run')
        .values({
          id: row.id,
          blueprint_key: row.blueprintKey,
          blueprint_version: row.blueprintVersion,
          model: row.model,
          bag_mode: row.bagMode,
          results: results.value,
          score: row.score,
          created_at: row.createdAt,
        })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .returning('id')
        .executeTakeFirst();
      return inserted === undefined
        ? err(appError('conflict', 'eval run id already exists'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Newest run that finished with a score; aborted runs have none and are skipped. */
  async latestForVersion(
    tx: Tx,
    blueprintKey: string,
    version: string,
    bagMode?: EvalRunBagMode,
  ): Promise<Result<StoredEvalRunRow | null, AppError>> {
    try {
      let select = txOf(tx)
        .selectFrom('public.eval_run')
        .selectAll()
        .where('blueprint_key', '=', blueprintKey)
        .where('blueprint_version', '=', version)
        .where('score', 'is not', null);
      if (bagMode !== undefined) {
        select = select.where('bag_mode', '=', bagMode);
      }
      const row = await select
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      return guarded(() => (row === undefined ? null : evalRunOf(row)));
    } catch (error) {
      return errOf(error);
    }
  }

  async listForVersion(
    tx: Tx,
    blueprintKey: string,
    version: string,
  ): Promise<Result<readonly StoredEvalRunRow[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.eval_run')
        .selectAll()
        .where('blueprint_key', '=', blueprintKey)
        .where('blueprint_version', '=', version)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return guarded(() => rows.map(evalRunOf));
    } catch (error) {
      return errOf(error);
    }
  }
}

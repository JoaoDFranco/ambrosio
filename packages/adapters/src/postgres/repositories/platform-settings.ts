// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL setting and workspace repositories. Settings run on the app pool and open their own
 * short transactions because the port carries no transaction handle. Workspace reads work on any
 * runtime pool; no runtime role may write the workspace table, so `upsert` only succeeds on the
 * owner handle used for provisioning. The handle each class receives decides the pool; nothing
 * here opens a connection.
 */

import { appError, err, ok, type AppError, type Iso8601, type Result } from '@ambrosio/kernel';
import type { Layer } from '@ambrosio/schemas';
import type { Kysely } from 'kysely';

import type { SettingRepository, SettingRow } from '@ambrosio/app-packs';
import type { Database, SettingTable } from '../db-types.js';
import { mapPgError } from '../db.js';
import { isoOf, jsonbOf } from './repository-support.js';

const LAYER_OF_COLUMN: Readonly<Record<SettingTable['set_by_layer'], Layer>> = {
  core: 'core',
  org: 'org',
  team: 'brain',
  repo: 'project',
  personal: 'personal',
  run: 'run',
};

/** Kysely implementation of the pack settings port; wire it with the app pool. */
export class PgSettingsRepository implements SettingRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async listForWorkspace(workspaceId: string): Promise<Result<readonly SettingRow[], AppError>> {
    try {
      const rows = await this.db
        .transaction()
        .execute((trx) =>
          trx
            .selectFrom('public.setting')
            .select(['key', 'value', 'set_by_layer'])
            .where('workspace_id', '=', workspaceId)
            .orderBy('key', 'asc')
            .execute(),
        );
      return ok(
        rows.map((row) => ({
          key: row.key,
          value: row.value,
          setByLayer: LAYER_OF_COLUMN[row.set_by_layer],
        })),
      );
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  async upsertPersonal(
    workspaceId: string,
    key: string,
    value: unknown,
  ): Promise<Result<void, AppError>> {
    return this.upsertLayer(workspaceId, key, value, 'personal');
  }

  /** Writes one setting; any layer other than `personal` is refused with `forbidden`. */
  async upsertLayer(
    workspaceId: string,
    key: string,
    value: unknown,
    layer: SettingTable['set_by_layer'],
  ): Promise<Result<void, AppError>> {
    if (layer !== 'personal') {
      return err(appError('forbidden', 'only the personal layer can be written from this path'));
    }
    const column = jsonbOf<SettingTable['value']>(value);
    if (!column.ok) {
      return column;
    }
    try {
      await this.db.transaction().execute((trx) =>
        trx
          .insertInto('public.setting')
          .values({
            workspace_id: workspaceId,
            key,
            value: column.value,
            set_by_layer: 'personal',
          })
          .onConflict((conflict) =>
            conflict.columns(['workspace_id', 'key']).doUpdateSet({
              value: column.value,
              set_by_layer: 'personal',
              updated_at: new Date(),
            }),
          )
          .execute(),
      );
      return ok(undefined);
    } catch (error) {
      return err(mapPgError(error));
    }
  }
}

export interface WorkspaceRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly defaultClassification: 'public' | 'internal' | 'confidential' | 'restricted';
  readonly createdAt: Iso8601;
}

/** Reads workspaces on any runtime pool and upserts them by slug on the owner handle only. */
export class PgWorkspaceRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async list(): Promise<Result<readonly WorkspaceRecord[]>> {
    try {
      const rows = await this.db
        .selectFrom('brain.workspace')
        .selectAll()
        .orderBy('slug', 'asc')
        .execute();
      return ok(rows.map(toRecord));
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  async getBySlug(slug: string): Promise<Result<WorkspaceRecord | null>> {
    try {
      const row = await this.db
        .selectFrom('brain.workspace')
        .selectAll()
        .where('slug', '=', slug)
        .executeTakeFirst();
      return ok(row === undefined ? null : toRecord(row));
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  /** Idempotent by slug: a repeat call returns the existing row unchanged. */
  async upsert(input: {
    readonly slug: string;
    readonly name: string;
  }): Promise<Result<WorkspaceRecord>> {
    try {
      const inserted = await this.db
        .insertInto('brain.workspace')
        .values({ slug: input.slug, name: input.name })
        .onConflict((conflict) => conflict.column('slug').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (inserted !== undefined) {
        return ok(toRecord(inserted));
      }
      const existing = await this.db
        .selectFrom('brain.workspace')
        .selectAll()
        .where('slug', '=', input.slug)
        .executeTakeFirstOrThrow();
      return ok(toRecord(existing));
    } catch (error) {
      return err(mapPgError(error));
    }
  }
}

function toRecord(row: {
  id: string;
  slug: string;
  name: string;
  default_classification: WorkspaceRecord['defaultClassification'];
  created_at: Date;
}): WorkspaceRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    defaultClassification: row.default_classification,
    createdAt: isoOf(row.created_at),
  };
}

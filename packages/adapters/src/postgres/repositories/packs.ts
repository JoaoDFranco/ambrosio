// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL pack install repository. It runs on the app pool and keeps one row per pack version.
 * The port carries no transaction, so every method is a single statement on the handle it was
 * constructed with. The table has no workspace column; installs are per database, so the
 * workspace argument of the port is accepted and ignored.
 */

import type { PackInstallInsert, PackInstallRepository, PackInstallRow } from '@ambrosio/app-packs';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { type Insertable, type Kysely, type Selectable } from 'kysely';

import type { Database, PackInstallTable } from '../db-types.js';
import { errOf, jsonbOf, type ConstraintRule } from './repository-support.js';

const LOCKED_KEYS_RULE: ConstraintRule = {
  constraint: 'pack_install_check',
  code: 'invariant_violated',
  message: 'locked keys are allowed only on the core and org layers',
};

const PACK_INSTALL_RULES: readonly ConstraintRule[] = [LOCKED_KEYS_RULE];

/**
 * Manifest-derived columns the port's minimal insert row does not carry. Callers that know the
 * validated manifest pass them; omitted values fall back to the most restrictive choice.
 */
export type PackInstallDetail = {
  readonly layer?: PackInstallTable['layer'];
  readonly visibility?: PackInstallTable['visibility'];
  readonly requiresCore?: string;
  readonly dependsOn?: readonly string[];
  readonly lockedKeys?: readonly string[];
  readonly manifest?: unknown;
  readonly sourceKind?: PackInstallTable['source_kind'];
};

function installOf(row: Selectable<PackInstallTable>): PackInstallRow {
  return {
    packId: row.pack_id,
    version: row.version,
    source: row.source,
    contentHash: row.content_hash,
    trusted: row.trusted,
    installedAt: row.installed_at,
    trustedAt: row.trusted_at,
    trustedBy: row.trusted_by,
  };
}

async function inTransaction<T>(
  db: Kysely<Database>,
  work: (trx: Kysely<Database>) => Promise<T>,
): Promise<T> {
  if (db.isTransaction) {
    return work(db);
  }
  return db.transaction().execute(work);
}

/** Kysely implementation of {@link PackInstallRepository}; wire it with the app pool. */
export class PgPackInstallRepository implements PackInstallRepository {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async findByPackAndVersion(
    _workspaceId: string,
    packId: string,
    version: string,
  ): Promise<Result<PackInstallRow | null, AppError>> {
    try {
      const row = await this.db
        .selectFrom('public.pack_install')
        .selectAll()
        .where('pack_id', '=', packId)
        .where('version', '=', version)
        .executeTakeFirst();
      return ok(row === undefined ? null : installOf(row));
    } catch (error) {
      return errOf(error, PACK_INSTALL_RULES);
    }
  }

  /**
   * Inserts one pack version. Re-inserting the same version with the same content hash succeeds
   * without changing the row; a different hash is a `conflict` and the stored hash is untouched.
   */
  async insert(
    _workspaceId: string,
    row: PackInstallInsert & PackInstallDetail,
  ): Promise<Result<void, AppError>> {
    const lockedKeys = row.lockedKeys ?? [];
    const layer = row.layer ?? 'personal';
    if (lockedKeys.length > 0 && layer !== 'core' && layer !== 'org') {
      return err(appError('invariant_violated', LOCKED_KEYS_RULE.message));
    }
    const manifest = jsonbOf<PackInstallTable['manifest']>(row.manifest ?? {});
    if (!manifest.ok) {
      return err(manifest.error);
    }
    const values: Insertable<PackInstallTable> = {
      pack_id: row.packId,
      version: row.version,
      layer,
      visibility: row.visibility ?? 'private',
      requires_core: row.requiresCore ?? '*',
      depends_on: [...(row.dependsOn ?? [])],
      locked_keys: [...lockedKeys],
      manifest: manifest.value,
      source: row.source,
      source_kind: row.sourceKind ?? 'local',
      content_hash: row.computedHash,
    };
    try {
      return await inTransaction(this.db, async (trx) => {
        const inserted = await trx
          .insertInto('public.pack_install')
          .values(values)
          .onConflict((conflict) => conflict.columns(['pack_id', 'version']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (inserted !== undefined) {
          return ok(undefined);
        }
        const existing = await trx
          .selectFrom('public.pack_install')
          .select('content_hash')
          .where('pack_id', '=', row.packId)
          .where('version', '=', row.version)
          .executeTakeFirst();
        if (existing !== undefined && existing.content_hash === row.computedHash) {
          return ok(undefined);
        }
        return err(appError('conflict', 'pack version already installed with a different hash'));
      });
    } catch (error) {
      return errOf(error, PACK_INSTALL_RULES);
    }
  }

  /**
   * Marks a pack version trusted. The update applies only while the stored hash equals the hash
   * the caller saw; a changed hash is `stale` and a missing row is `not_found`.
   */
  async setTrusted(
    _workspaceId: string,
    packId: string,
    version: string,
    contentHash: string,
    trustedBy: string,
    trustedAt: Date,
  ): Promise<Result<void, AppError>> {
    try {
      return await inTransaction(this.db, async (trx) => {
        const updated = await trx
          .updateTable('public.pack_install')
          .set({
            trusted: true,
            trusted_by: trustedBy,
            trusted_at: trustedAt,
            updated_at: new Date(),
          })
          .where('pack_id', '=', packId)
          .where('version', '=', version)
          .where('content_hash', '=', contentHash)
          .returning('id')
          .executeTakeFirst();
        if (updated !== undefined) {
          return ok(undefined);
        }
        const existing = await trx
          .selectFrom('public.pack_install')
          .select('id')
          .where('pack_id', '=', packId)
          .where('version', '=', version)
          .executeTakeFirst();
        return err(
          existing === undefined
            ? appError('not_found', 'pack install not found')
            : appError('stale', 'pack content changed since it was read'),
        );
      });
    } catch (error) {
      return errOf(error, PACK_INSTALL_RULES);
    }
  }
}

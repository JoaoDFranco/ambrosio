// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL package manifest repository. Writes (insert and the gate and activation columns)
 * belong to the review pool and reads to any runtime pool; the transaction each method receives
 * decides the pool. A manifest is immutable by content hash. A package enters quarantined and
 * leaves it once, by compare-and-set, as cleared or rejected. A manifest whose content lives in
 * an external sidecar stores only its metadata here.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  PackageFilter,
  PackageQuarantineStatus,
  PackageRepository,
  PackageRow,
} from '@ambrosio/app-blueprints';
import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import { PackageManifestV2Schema } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql, type Insertable, type Selectable } from 'kysely';

import type { BrainPackageManifestTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  compareVersions,
  decodeStored,
  errOf,
  jsonbOf,
  throwFailure,
  type ConstraintRule,
} from './repository-support.js';

type GateStatus = Selectable<BrainPackageManifestTable>['gate_status'];

const PACKAGE_RULES: readonly ConstraintRule[] = [
  {
    constraint: 'package_manifest_check',
    code: 'invariant_violated',
    message: 'a sidecar package cannot ingest its full content into the brain',
  },
  {
    constraint: 'package_manifest_check1',
    code: 'precondition_failed',
    message: 'only a cleared package can be activated',
  },
];

const PackageEnvelopeSchema = Type.Object(
  {
    manifest: PackageManifestV2Schema,
    source: Type.Union([Type.Literal('core'), Type.Literal('import'), Type.Literal('clone')]),
  },
  { additionalProperties: false },
);

function gateOf(status: PackageQuarantineStatus): GateStatus | null {
  switch (status) {
    case 'quarantined':
      return 'quarantined';
    case 'verified':
      return 'cleared';
    case 'blocked':
      return 'rejected';
    case 'scanning':
      return null;
    default:
      return assertNeverStatus(status);
  }
}

function assertNeverStatus(status: never): never {
  throw new Error(`unknown package status ${String(status)}`);
}

function statusOf(gate: GateStatus): PackageQuarantineStatus {
  switch (gate) {
    case 'quarantined':
      return 'quarantined';
    case 'cleared':
      return 'verified';
    case 'rejected':
      return 'blocked';
    default:
      return assertNeverStatus(gate);
  }
}

function packageOf(row: Selectable<BrainPackageManifestTable>): PackageRow {
  const decoded = decodeStored(PackageEnvelopeSchema, row.manifest, 'package manifest');
  if (!decoded.ok) {
    throwFailure('schema_mismatch', decoded.error.message);
  }
  return {
    id: row.id,
    key: row.key,
    version: row.version,
    manifest: decoded.value.manifest,
    quarantineStatus: statusOf(row.gate_status),
    installScriptSha256: row.install_script_sha256,
    activated: row.activated,
    source: decoded.value.source,
  };
}

function manifestHash(row: PackageRow): string {
  const { contentHash, ...rest } = row.manifest;
  return contentHash ?? hashPayload(rest);
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Kysely implementation of {@link PackageRepository}. */
export class PgPackageManifestRepository implements PackageRepository {
  /** Same as {@link upsertByHash}; a stored manifest is never rewritten. */
  async upsert(tx: Tx, row: PackageRow): Promise<Result<void>> {
    return this.upsertByHash(tx, row);
  }

  /**
   * Stores a package manifest. The same key and content hash again is a no-op success. A new
   * hash under a new version adds a version row. A new hash under an existing version is a
   * `conflict`. A new row always starts quarantined and inactive, whatever the input says.
   */
  async upsertByHash(tx: Tx, row: PackageRow): Promise<Result<void>> {
    const { manifest } = row;
    if (manifest.key !== row.key || manifest.version !== row.version) {
      return err(appError('validation_failed', 'package row and manifest name different versions'));
    }
    if (manifest.storageScope === 'external_sidecar' && manifest.brainIngest === 'full') {
      return err(
        appError('invariant_violated', 'a sidecar package cannot ingest its full content'),
      );
    }
    const stored = jsonbOf<BrainPackageManifestTable['manifest']>({
      manifest,
      source: row.source,
    });
    if (!stored.ok) {
      return err(stored.error);
    }
    const contentHash = manifestHash(row);
    const values: Insertable<BrainPackageManifestTable> = {
      id: row.id,
      key: row.key,
      version: row.version,
      content_hash: contentHash,
      category: manifest.category,
      storage_scope: manifest.storageScope,
      brain_ingest: manifest.brainIngest,
      feature_tags: [...manifest.featureTags],
      repo_tags: [...manifest.repoTags],
      manifest: stored.value,
      gate_status: 'quarantined',
      activated: false,
      install_script_sha256: row.installScriptSha256,
    };
    try {
      const trx = txOf(tx);
      const inserted = await trx
        .insertInto('brain.package_manifest')
        .values(values)
        .onConflict((conflict) => conflict.doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted !== undefined) {
        return ok(undefined);
      }
      const sameHash = await trx
        .selectFrom('brain.package_manifest')
        .select('id')
        .where('key', '=', row.key)
        .where('content_hash', '=', contentHash)
        .executeTakeFirst();
      if (sameHash !== undefined) {
        return ok(undefined);
      }
      return err(appError('conflict', 'package version already stored with a different hash'));
    } catch (error) {
      return errOf(error, PACKAGE_RULES);
    }
  }

  /** Returns an exact version, or the highest version of the key when none is named. */
  async get(tx: Tx, key: string, version?: string): Promise<Result<PackageRow | null>> {
    try {
      let select = txOf(tx).selectFrom('brain.package_manifest').selectAll().where('key', '=', key);
      if (version !== undefined) {
        select = select.where('version', '=', version);
      }
      const rows = await select.execute();
      const newest = [...rows].sort((a, b) => compareVersions(b.version, a.version))[0];
      return ok(newest === undefined ? null : packageOf(newest));
    } catch (error) {
      return errOf(error, PACKAGE_RULES);
    }
  }

  async list(tx: Tx, filter: PackageFilter): Promise<Result<readonly PackageRow[]>> {
    let gate: GateStatus | null = null;
    if (filter.quarantineStatus !== undefined) {
      gate = gateOf(filter.quarantineStatus);
      if (gate === null) {
        return ok([]);
      }
    }
    try {
      let select = txOf(tx).selectFrom('brain.package_manifest').selectAll();
      if (filter.category !== undefined) {
        select = select.where('category', '=', filter.category);
      }
      if (filter.featureTag !== undefined) {
        select = select.where(sql<boolean>`feature_tags @> ARRAY[${filter.featureTag}]::text[]`);
      }
      if (filter.repoTag !== undefined) {
        select = select.where(sql<boolean>`repo_tags @> ARRAY[${filter.repoTag}]::text[]`);
      }
      if (gate !== null) {
        select = select.where('gate_status', '=', gate);
      }
      if (filter.text !== undefined && filter.text.length > 0) {
        const pattern = `%${escapeLike(filter.text)}%`;
        select = select.where((eb) =>
          eb.or([
            eb('key', 'ilike', pattern),
            eb(sql<string>`manifest #>> '{manifest,description}'`, 'ilike', pattern),
          ]),
        );
      }
      const rows = await select.orderBy('key', 'asc').orderBy('version', 'asc').execute();
      return ok(rows.map(packageOf));
    } catch (error) {
      return errOf(error, PACKAGE_RULES);
    }
  }

  /**
   * Moves a quarantined package to cleared or rejected, once. Repeating the status a package
   * already has succeeds; any other move is a `conflict`. `scanning` is not stored: it succeeds
   * only for a package that is still quarantined.
   */
  async setStatus(tx: Tx, id: string, status: PackageQuarantineStatus): Promise<Result<void>> {
    const target = gateOf(status) ?? 'quarantined';
    try {
      const trx = txOf(tx);
      const moved =
        target === 'quarantined'
          ? undefined
          : await trx
              .updateTable('brain.package_manifest')
              .set({ gate_status: target, updated_at: new Date() })
              .where('id', '=', id)
              .where('gate_status', '=', 'quarantined')
              .returning('id')
              .executeTakeFirst();
      if (moved !== undefined) {
        return ok(undefined);
      }
      const current = await trx
        .selectFrom('brain.package_manifest')
        .select('gate_status')
        .where('id', '=', id)
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'package not found'));
      }
      return current.gate_status === target
        ? ok(undefined)
        : err(appError('conflict', `a ${current.gate_status} package cannot become ${target}`));
    } catch (error) {
      return errOf(error, PACKAGE_RULES);
    }
  }

  /** Activates a cleared package or deactivates any package. */
  async setActivated(tx: Tx, id: string, activated: boolean): Promise<Result<void>> {
    try {
      const trx = txOf(tx);
      let update = trx
        .updateTable('brain.package_manifest')
        .set({ activated, updated_at: new Date() })
        .where('id', '=', id);
      if (activated) {
        update = update.where('gate_status', '=', 'cleared');
      }
      const updated = await update.returning('id').executeTakeFirst();
      if (updated !== undefined) {
        return ok(undefined);
      }
      const current = await trx
        .selectFrom('brain.package_manifest')
        .select('gate_status')
        .where('id', '=', id)
        .executeTakeFirst();
      return current === undefined
        ? err(appError('not_found', 'package not found'))
        : err(appError('precondition_failed', 'only a cleared package can be activated'));
    } catch (error) {
      return errOf(error, PACKAGE_RULES);
    }
  }
}

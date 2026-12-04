// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL agent install and catalogue repositories on the app pool. An install row is
 * immutable by content hash; only its trust state and pin move. New installs start on trial with
 * scripts off, and scripts can be trusted only on a trusted agent.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  AgentInstallRepository,
  AgentListItem,
  AgentListQuery,
  CatalogueRepository,
  CatalogueRow,
  StoredAgentInstallRow,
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
import { AgentPermissions } from '@ambrosio/schemas';
import type { Insertable, Selectable } from 'kysely';

import type { AgentCatalogueTable, AgentInstallTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  cursorText,
  decodePageCursor,
  decodeStored,
  errOf,
  isoOf,
  jsonbOf,
  pageOf,
  throwFailure,
} from './repository-support.js';

type InstallStatus = StoredAgentInstallRow['status'];

function installOf(row: Selectable<AgentInstallTable>): StoredAgentInstallRow {
  const permissions = decodeStored(AgentPermissions, row.permissions_granted, 'agent permissions');
  if (!permissions.ok) {
    throwFailure('schema_mismatch', permissions.error.message);
  }
  return {
    id: row.id,
    agentKey: row.agent_key,
    version: row.version,
    source: row.source,
    sourceRef: row.source_ref,
    contentHash: row.content_hash,
    status: row.status,
    scriptsTrusted: row.scripts_trusted,
    permissionsGranted: permissions.value,
    pinned: row.pinned,
    installedAt: isoOf(row.installed_at),
  };
}

function guarded<T>(read: () => T): Result<T, AppError> {
  try {
    return ok(read());
  } catch (error) {
    return errOf(error);
  }
}

/** Kysely implementation of {@link AgentInstallRepository}; wire it with the app pool. */
export class PgAgentInstallRepository implements AgentInstallRepository {
  /**
   * Lists one entry per agent: its pinned version, otherwise its newest install. The install
   * table holds no description, so the item carries an empty one for the service to fill.
   */
  async list(tx: Tx, query: AgentListQuery): Promise<Result<Page<AgentListItem>, AppError>> {
    const limit = clampLimit(query.limit);
    const position = decodePageCursor(query.cursor);
    if (!position.ok) {
      return position;
    }
    let afterKey: string | null = null;
    if (position.value !== null) {
      const key = cursorText(position.value, 'key');
      if (!key.ok) {
        return key;
      }
      afterKey = key.value;
    }
    try {
      let select = txOf(tx).selectFrom('public.agent_install').selectAll().distinctOn('agent_key');
      if (afterKey !== null) {
        select = select.where('agent_key', '>', afterKey);
      }
      const rows = await select
        .orderBy('agent_key', 'asc')
        .orderBy('pinned', 'desc')
        .orderBy('installed_at', 'desc')
        .limit(limit + 1)
        .execute();
      return ok(
        pageOf(
          rows,
          limit,
          (row): AgentListItem => ({
            key: row.agent_key,
            version: row.version,
            description: '',
            trust: row.status,
          }),
          (row) => ({ key: row.agent_key }),
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async get(
    tx: Tx,
    agentKey: string,
    version?: string,
  ): Promise<Result<StoredAgentInstallRow | null, AppError>> {
    try {
      let select = txOf(tx)
        .selectFrom('public.agent_install')
        .selectAll()
        .where('agent_key', '=', agentKey);
      if (version !== undefined) {
        select = select.where('version', '=', version);
      }
      const row = await select
        .orderBy('pinned', 'desc')
        .orderBy('installed_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      return guarded(() => (row === undefined ? null : installOf(row)));
    } catch (error) {
      return errOf(error);
    }
  }

  async listVersions(
    tx: Tx,
    agentKey: string,
  ): Promise<Result<readonly StoredAgentInstallRow[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.agent_install')
        .selectAll()
        .where('agent_key', '=', agentKey)
        .orderBy('installed_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return guarded(() => rows.map(installOf));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Records an install. A new row must name where it came from, start on trial with scripts off
   * and unpinned. Repeating an install with the same content hash is a no-op; a different hash
   * for an existing version is a `conflict`.
   */
  async insert(tx: Tx, row: StoredAgentInstallRow): Promise<Result<void, AppError>> {
    if (row.sourceRef.trim().length === 0) {
      return err(appError('validation_failed', 'an agent install needs a source reference'));
    }
    if (row.status !== 'trial' || row.scriptsTrusted || row.pinned) {
      return err(
        appError('validation_failed', 'a new agent install starts on trial, unpinned, scripts off'),
      );
    }
    const permissions = jsonbOf<AgentInstallTable['permissions_granted']>(row.permissionsGranted);
    if (!permissions.ok) {
      return err(permissions.error);
    }
    const values: Insertable<AgentInstallTable> = {
      id: row.id,
      agent_key: row.agentKey,
      version: row.version,
      source: row.source,
      source_ref: row.sourceRef,
      content_hash: row.contentHash,
      status: 'trial',
      scripts_trusted: false,
      permissions_granted: permissions.value,
      pinned: false,
      installed_at: row.installedAt,
    };
    try {
      const trx = txOf(tx);
      const inserted = await trx
        .insertInto('public.agent_install')
        .values(values)
        .onConflict((conflict) => conflict.doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted !== undefined) {
        return ok(undefined);
      }
      const existing = await trx
        .selectFrom('public.agent_install')
        .select('content_hash')
        .where('agent_key', '=', row.agentKey)
        .where('version', '=', row.version)
        .executeTakeFirst();
      return existing !== undefined && existing.content_hash === row.contentHash
        ? ok(undefined)
        : err(appError('conflict', 'agent version already installed with a different hash'));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Changes the trust status and the scripts flag. Scripts can be turned on only while the agent
   * is trusted, and any status other than trusted turns them off.
   */
  async updateTrustState(
    tx: Tx,
    agentKey: string,
    version: string,
    patch: { readonly status?: InstallStatus; readonly scriptsTrusted?: boolean },
  ): Promise<Result<void, AppError>> {
    try {
      const trx = txOf(tx);
      const current = await trx
        .selectFrom('public.agent_install')
        .select(['status', 'scripts_trusted'])
        .where('agent_key', '=', agentKey)
        .where('version', '=', version)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'agent install not found'));
      }
      const status = patch.status ?? current.status;
      if (patch.scriptsTrusted === true && status !== 'trusted') {
        return err(
          appError('precondition_failed', 'scripts can be trusted only on a trusted agent'),
        );
      }
      const scriptsTrusted =
        status === 'trusted' ? (patch.scriptsTrusted ?? current.scripts_trusted) : false;
      await trx
        .updateTable('public.agent_install')
        .set({ status, scripts_trusted: scriptsTrusted, updated_at: new Date() })
        .where('agent_key', '=', agentKey)
        .where('version', '=', version)
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Pins one version of an agent and unpins every other version in the same transaction. */
  async setPinnedVersion(
    tx: Tx,
    agentKey: string,
    version: string,
  ): Promise<Result<void, AppError>> {
    try {
      const trx = txOf(tx);
      const rows = await trx
        .selectFrom('public.agent_install')
        .select(['version', 'pinned'])
        .where('agent_key', '=', agentKey)
        .forUpdate()
        .execute();
      if (!rows.some((row) => row.version === version)) {
        return err(appError('not_found', 'agent install not found'));
      }
      await trx
        .updateTable('public.agent_install')
        .set({ pinned: false, updated_at: new Date() })
        .where('agent_key', '=', agentKey)
        .where('pinned', '=', true)
        .where('version', '<>', version)
        .execute();
      await trx
        .updateTable('public.agent_install')
        .set({ pinned: true, updated_at: new Date() })
        .where('agent_key', '=', agentKey)
        .where('version', '=', version)
        .where('pinned', '=', false)
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Display name for a catalogue, taken from its URL because the table keeps no name column. */
function catalogueName(url: string): string {
  const trimmed = url.replace(/\/+$/, '').replace(/\.git$/, '');
  const last = trimmed.split(/[/:]/).filter((part) => part.length > 0);
  return last[last.length - 1] ?? url;
}

function catalogueOf(row: Selectable<AgentCatalogueTable>): CatalogueRow {
  return {
    id: row.id,
    name: catalogueName(row.url),
    kind: row.kind,
    url: row.url,
    pinnedRef: row.pinned_ref,
    lastSyncedAt: row.last_synced_at === null ? null : isoOf(row.last_synced_at),
    updatedAt: isoOf(row.updated_at),
  };
}

/** Kysely implementation of {@link CatalogueRepository}; wire it with the app pool. */
export class PgCatalogueRepository implements CatalogueRepository {
  async list(tx: Tx, query: AgentListQuery): Promise<Result<Page<CatalogueRow>, AppError>> {
    const limit = clampLimit(query.limit);
    const position = decodePageCursor(query.cursor);
    if (!position.ok) {
      return position;
    }
    let afterUrl: string | null = null;
    if (position.value !== null) {
      const url = cursorText(position.value, 'url');
      if (!url.ok) {
        return url;
      }
      afterUrl = url.value;
    }
    try {
      let select = txOf(tx).selectFrom('public.agent_catalogue').selectAll();
      if (afterUrl !== null) {
        select = select.where('url', '>', afterUrl);
      }
      const rows = await select
        .orderBy('url', 'asc')
        .limit(limit + 1)
        .execute();
      return ok(pageOf(rows, limit, catalogueOf, (row) => ({ url: row.url })));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<CatalogueRow | null, AppError>> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.agent_catalogue')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return ok(row === undefined ? null : catalogueOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Registers a catalogue; a URL that is already registered is a `conflict`. */
  async insert(tx: Tx, row: CatalogueRow): Promise<Result<void, AppError>> {
    try {
      const inserted = await txOf(tx)
        .insertInto('public.agent_catalogue')
        .values({
          id: row.id,
          kind: row.kind,
          url: row.url,
          pinned_ref: row.pinnedRef,
          last_synced_at: row.lastSyncedAt,
        })
        .onConflict((conflict) => conflict.doNothing())
        .returning('id')
        .executeTakeFirst();
      return inserted === undefined
        ? err(appError('conflict', 'a catalogue with this url or id already exists'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async updateSync(
    tx: Tx,
    id: string,
    patch: { readonly lastSyncedAt: string },
  ): Promise<Result<void, AppError>> {
    try {
      const updated = await txOf(tx)
        .updateTable('public.agent_catalogue')
        .set({ last_synced_at: patch.lastSyncedAt, updated_at: patch.lastSyncedAt })
        .where('id', '=', id)
        .returning('id')
        .executeTakeFirst();
      return updated === undefined
        ? err(appError('not_found', 'catalogue not found'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL mounted brains and the brains bound to each project.
 *
 * A workspace mounts the personal brain once (always read-write), any number of team brains and at
 * most one company brain; the stored kind is derived from the brain id so the two can never
 * disagree. A mount that is a read-only archive can only be bound with the read-only role. Binding
 * replacement writes the routing mode and every binding in the caller's transaction: bindings that
 * stay are updated in place, new ones are inserted and only bindings that disappear are deleted.
 * The ceiling a project may read up to lives in the project's settings document and defaults to
 * internal.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  BrainMountRepository,
  ProjectBrainBindingRepository,
  ProjectRoutingRow,
} from '@ambrosio/app-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  CLASSIFICATIONS,
  type Classification,
  type FederatedBrainMount,
  type RoutedProjectBrainBinding,
  type TeamRoutingMode,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf, type ConstraintRule } from './repository-support.js';

const MOUNT_RULES: readonly ConstraintRule[] = [
  {
    constraint: 'federated_brain_mount_pkey',
    code: 'conflict',
    message: 'brain is already mounted',
  },
  {
    constraint: 'federated_brain_mount_one_company',
    code: 'conflict',
    message: 'only one company brain can be mounted',
  },
];

function kindOf(brainId: string): 'personal' | 'team' | 'company' {
  if (brainId === 'personal') {
    return 'personal';
  }
  return brainId.startsWith('company:') ? 'company' : 'team';
}

export class PgBrainMountRepository implements BrainMountRepository {
  async list(tx: Tx): Promise<Result<readonly FederatedBrainMount[]>> {
    try {
      const result = await sql<{
        brain_id: string;
        access_mode: FederatedBrainMount['accessMode'];
        classification_ceiling: Classification;
        mounted_at: Date | string;
      }>`
        SELECT brain_id, access_mode, classification_ceiling, mounted_at
        FROM brain.federated_brain_mount
        ORDER BY mounted_at, brain_id
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          brainId: row.brain_id,
          accessMode: row.access_mode,
          classificationCeiling: row.classification_ceiling,
          mountedAt: isoOf(row.mounted_at),
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async insert(tx: Tx, mount: FederatedBrainMount): Promise<Result<void>> {
    if (mount.brainId === 'personal' && mount.accessMode !== 'read_write') {
      return err(appError('validation_failed', 'the personal brain is always read-write'));
    }
    try {
      await sql`
        INSERT INTO brain.federated_brain_mount (
          brain_id, kind, access_mode, classification_ceiling, mounted_at
        ) VALUES (
          ${mount.brainId}, ${kindOf(mount.brainId)}, ${mount.accessMode},
          ${mount.classificationCeiling}, ${mount.mountedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error, MOUNT_RULES);
    }
  }

  async remove(tx: Tx, brainId: string): Promise<Result<void>> {
    if (brainId === 'personal') {
      return err(
        appError('invariant_violated', 'the personal brain cannot be unmounted'),
      );
    }
    try {
      const removed = await sql<{ brain_id: string }>`
        DELETE FROM brain.federated_brain_mount WHERE brain_id = ${brainId} RETURNING brain_id
      `.execute(txOf(tx));
      return removed.rows[0] === undefined
        ? err(appError('not_found', 'brain is not mounted'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

const ScopeFilterDocument = Type.Object({
  repoFilter: Type.Optional(Type.Array(Type.String())),
  pathGlobs: Type.Optional(Type.Array(Type.String())),
  domainPrefixes: Type.Optional(Type.Array(Type.String())),
  catalogFilter: Type.Optional(Type.Array(Type.String())),
});

const CeilingDocument = Type.Object({
  classificationCeiling: Type.Optional(Type.String()),
});

type BindingDbRow = {
  project_id: string;
  brain_id: string;
  binding_role: RoutedProjectBrainBinding['bindingRole'];
  binding_order: number;
  scope_filter: unknown;
};

export class PgProjectBrainBindingRepository implements ProjectBrainBindingRepository {
  async getProject(tx: Tx, projectId: string): Promise<Result<ProjectRoutingRow | null>> {
    if (!isUuid(projectId)) {
      return ok(null);
    }
    try {
      const result = await sql<{
        id: string;
        slug: string;
        team_routing_mode: TeamRoutingMode;
        config_overrides: unknown;
      }>`
        SELECT id, slug, team_routing_mode, config_overrides
        FROM brain.project WHERE id = ${projectId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const config = decodeStored(CeilingDocument, row.config_overrides, 'project settings');
      if (!config.ok) {
        return config;
      }
      const ceiling = config.value.classificationCeiling ?? 'internal';
      const known = CLASSIFICATIONS.find((level) => level === ceiling);
      if (known === undefined) {
        return err(
          appError('schema_mismatch', 'stored classification ceiling is not a known level'),
        );
      }
      return ok({
        id: row.id,
        slug: row.slug,
        teamRoutingMode: row.team_routing_mode,
        classificationCeiling: known,
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async list(tx: Tx, projectId: string): Promise<Result<readonly RoutedProjectBrainBinding[]>> {
    if (!isUuid(projectId)) {
      return ok([]);
    }
    try {
      const result = await sql<BindingDbRow>`
        SELECT project_id, brain_id, binding_role, binding_order, scope_filter
        FROM brain.project_brain_binding
        WHERE project_id = ${projectId}::uuid
        ORDER BY binding_order, brain_id
      `.execute(txOf(tx));
      const bindings: RoutedProjectBrainBinding[] = [];
      for (const row of result.rows) {
        const filter = decodeStored(ScopeFilterDocument, row.scope_filter, 'binding scope filter');
        if (!filter.ok) {
          return filter;
        }
        bindings.push({
          projectId: row.project_id,
          brainId: row.brain_id,
          bindingRole: row.binding_role,
          bindingOrder: row.binding_order,
          scopeFilter: {
            repoFilter: [...(filter.value.repoFilter ?? [])],
            pathGlobs: [...(filter.value.pathGlobs ?? [])],
            domainPrefixes: [...(filter.value.domainPrefixes ?? [])],
            catalogFilter: [...(filter.value.catalogFilter ?? [])],
          },
        });
      }
      return ok(bindings);
    } catch (error) {
      return errOf(error);
    }
  }

  async replace(
    tx: Tx,
    projectId: string,
    mode: TeamRoutingMode,
    bindings: readonly RoutedProjectBrainBinding[],
  ): Promise<Result<void>> {
    if (!isUuid(projectId)) {
      return err(appError('not_found', 'project not found'));
    }
    const brainIds = bindings.map((binding) => binding.brainId);
    if (new Set(brainIds).size !== brainIds.length) {
      return err(appError('validation_failed', 'a brain can be bound to a project once'));
    }
    if (bindings.some((binding) => binding.projectId !== projectId)) {
      return err(appError('validation_failed', 'every binding must belong to the project'));
    }
    const filters = bindings.map((binding) => jsonbOf(binding.scopeFilter));
    const failedFilter = filters.find((filter) => !filter.ok);
    if (failedFilter !== undefined && !failedFilter.ok) {
      return failedFilter;
    }
    try {
      const db = txOf(tx);
      const mounts = await sql<{ brain_id: string; access_mode: string }>`
        SELECT brain_id, access_mode FROM brain.federated_brain_mount
        WHERE brain_id = ANY (${brainIds}::text[])
      `.execute(db);
      const modeOf = new Map(mounts.rows.map((row) => [row.brain_id, row.access_mode]));
      for (const binding of bindings) {
        const accessMode = modeOf.get(binding.brainId);
        if (accessMode === undefined) {
          return err(
            appError('validation_failed', 'a bound brain must be mounted', {
              reason: 'brain_not_mounted',
              brainId: binding.brainId,
            }),
          );
        }
        if (accessMode === 'read_only_archive' && binding.bindingRole !== 'read_only') {
          return err(
            appError('validation_failed', 'a read-only archive can only be bound read-only', {
              reason: 'archive_binding_read_only',
              brainId: binding.brainId,
            }),
          );
        }
      }
      const project = await sql<{ id: string }>`
        UPDATE brain.project SET team_routing_mode = ${mode}
        WHERE id = ${projectId}::uuid
        RETURNING id
      `.execute(db);
      if (project.rows[0] === undefined) {
        return err(appError('not_found', 'project not found'));
      }
      const stale = await sql<{ brain_id: string }>`
        SELECT brain_id FROM brain.project_brain_binding
        WHERE project_id = ${projectId}::uuid AND brain_id <> ALL (${brainIds}::text[])
      `.execute(db);
      if (stale.rows.length > 0) {
        await sql`
          DELETE FROM brain.project_brain_binding
          WHERE project_id = ${projectId}::uuid AND brain_id <> ALL (${brainIds}::text[])
        `.execute(db);
      }
      for (const [position, binding] of bindings.entries()) {
        const filter = filters[position];
        if (filter === undefined || !filter.ok) {
          return err(appError('validation_failed', 'binding scope filter is not valid'));
        }
        await sql`
          INSERT INTO brain.project_brain_binding (
            project_id, brain_id, binding_role, binding_order, scope_filter
          ) VALUES (
            ${projectId}::uuid, ${binding.brainId}, ${binding.bindingRole},
            ${binding.bindingOrder}, ${filter.value}
          )
          ON CONFLICT (project_id, brain_id) DO UPDATE SET
            binding_role = EXCLUDED.binding_role,
            binding_order = EXCLUDED.binding_order,
            scope_filter = EXCLUDED.scope_filter
        `.execute(db);
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async countBindingsForBrain(tx: Tx, brainId: string): Promise<Result<number>> {
    try {
      const result = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM brain.project_brain_binding WHERE brain_id = ${brainId}
      `.execute(txOf(tx));
      return ok(Number(result.rows[0]?.n ?? 0));
    } catch (error) {
      return errOf(error);
    }
  }
}

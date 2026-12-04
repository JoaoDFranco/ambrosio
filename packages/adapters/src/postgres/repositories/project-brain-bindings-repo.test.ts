// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { FederatedBrainMount, RoutedProjectBrainBinding } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import {
  PgBrainMountRepository,
  PgProjectBrainBindingRepository,
} from './project-brain-bindings-repo.js';
import { PgProjectRepository } from './projects-repo.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const MOUNTED_AT = '2026-06-01T10:00:00.000Z';

function mount(brainId: string, overrides: Partial<FederatedBrainMount> = {}): FederatedBrainMount {
  return {
    brainId,
    accessMode: 'read_write',
    classificationCeiling: 'internal',
    mountedAt: MOUNTED_AT,
    ...overrides,
  };
}

function binding(
  projectId: string,
  brainId: string,
  overrides: Partial<RoutedProjectBrainBinding> = {},
): RoutedProjectBrainBinding {
  return {
    projectId,
    brainId,
    bindingRole: 'write_team',
    bindingOrder: 0,
    scopeFilter: { repoFilter: [], pathGlobs: [], domainPrefixes: [], catalogFilter: [] },
    ...overrides,
  };
}

async function seedProject(tx: Tx): Promise<string> {
  const id = randomUUID();
  const inserted = await new PgProjectRepository().insert(
    tx,
    {
      id,
      slug: `bind-${id.slice(0, 8)}`,
      title: 'Binding project',
      paraKind: 'project',
      template: 'feature',
      ticketProvider: 'none',
      teamRoutingMode: 'personal_only',
      archivedAt: null,
      focus: false,
    },
    { stages: [], integrations: {}, featureTag: null },
  );
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return id;
}

describe.skipIf(!databaseTestsConfigured())('PgBrainMountRepository', () => {
  const mounts = new PgBrainMountRepository();

  it('mounts brains and lists them in mount order', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const personal = await mounts.insert(tx, mount('personal'));
      const team = await mounts.insert(
        tx,
        mount('team:payments', {
          accessMode: 'read_only_archive',
          classificationCeiling: 'confidential',
        }),
      );
      return { personal, team, listed: await mounts.list(tx) };
    });
    expect(outcome.personal.ok && outcome.team.ok).toBe(true);
    const listed = outcome.listed.ok ? outcome.listed.value : [];
    expect(listed.find((row) => row.brainId === 'team:payments')).toEqual(
      mount('team:payments', {
        accessMode: 'read_only_archive',
        classificationCeiling: 'confidential',
      }),
    );
  });

  it('refuses a duplicate mount, a second company brain and a read-only personal brain', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      await mounts.insert(tx, mount('team:alpha'));
      const duplicate = await sql`SAVEPOINT dup`
        .execute(txOf(tx))
        .then(() => mounts.insert(tx, mount('team:alpha')));
      await sql`ROLLBACK TO SAVEPOINT dup`.execute(txOf(tx));
      await mounts.insert(tx, mount('company:acme'));
      await sql`SAVEPOINT company`.execute(txOf(tx));
      const company = await mounts.insert(tx, mount('company:other'));
      await sql`ROLLBACK TO SAVEPOINT company`.execute(txOf(tx));
      const personal = await mounts.insert(
        tx,
        mount('personal', { accessMode: 'read_only_archive' }),
      );
      return { duplicate, company, personal };
    });
    expect(!outcome.duplicate.ok && outcome.duplicate.error.code).toBe('conflict');
    expect(!outcome.company.ok && outcome.company.error.code).toBe('conflict');
    expect(!outcome.personal.ok && outcome.personal.error.code).toBe('validation_failed');
  });

  it('removes a team mount but never the personal brain', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await mounts.insert(tx, mount('personal'));
      await mounts.insert(tx, mount('team:beta'));
      const removed = await mounts.remove(tx, 'team:beta');
      const again = await mounts.remove(tx, 'team:beta');
      const personal = await mounts.remove(tx, 'personal');
      return { removed, again, personal };
    });
    expect(outcome.removed.ok).toBe(true);
    expect(!outcome.again.ok && outcome.again.error.code).toBe('not_found');
    expect(!outcome.personal.ok && outcome.personal.error.code).toBe('invariant_violated');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgProjectBrainBindingRepository', () => {
  const mounts = new PgBrainMountRepository();
  const bindings = new PgProjectBrainBindingRepository();

  it('reads the routing row of a project with the default ceiling', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const projectId = await seedProject(tx);
      await setLocalRole(tx, 'review');
      return {
        projectId,
        row: await bindings.getProject(tx, projectId),
        none: await bindings.getProject(tx, randomUUID()),
      };
    });
    expect(outcome.row.ok && outcome.row.value).toMatchObject({
      id: outcome.projectId,
      teamRoutingMode: 'personal_only',
      classificationCeiling: 'internal',
    });
    expect(outcome.none.ok && outcome.none.value).toBeNull();
  });

  it('replaces bindings and stores the routing mode in one step', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const projectId = await seedProject(tx);
      await mounts.insert(tx, mount('personal'));
      await mounts.insert(tx, mount('team:alpha'));
      await mounts.insert(tx, mount('team:beta'));
      await setLocalRole(tx, 'review');
      const first = await bindings.replace(tx, projectId, 'multi_team', [
        binding(projectId, 'team:alpha', { bindingOrder: 0 }),
        binding(projectId, 'team:beta', {
          bindingOrder: 1,
          bindingRole: 'read_only',
          scopeFilter: {
            repoFilter: ['api'],
            pathGlobs: ['src/**'],
            domainPrefixes: [],
            catalogFilter: [],
          },
        }),
      ]);
      const listed = await bindings.list(tx, projectId);
      const project = await bindings.getProject(tx, projectId);
      const reordered = await bindings.replace(tx, projectId, 'multi_team', [
        binding(projectId, 'team:beta', { bindingOrder: 0, bindingRole: 'read_only' }),
        binding(projectId, 'team:alpha', { bindingOrder: 1 }),
      ]);
      const afterReorder = await bindings.list(tx, projectId);
      const count = await bindings.countBindingsForBrain(tx, 'team:alpha');
      return { first, listed, project, reordered, afterReorder, count };
    });
    expect(outcome.first.ok && outcome.reordered.ok).toBe(true);
    expect(outcome.listed.ok && outcome.listed.value.map((row) => row.brainId)).toEqual([
      'team:alpha',
      'team:beta',
    ]);
    expect(outcome.listed.ok && outcome.listed.value[1]?.scopeFilter.repoFilter).toEqual(['api']);
    expect(outcome.project.ok && outcome.project.value?.teamRoutingMode).toBe('multi_team');
    expect(outcome.afterReorder.ok && outcome.afterReorder.value.map((row) => row.brainId)).toEqual(
      ['team:beta', 'team:alpha'],
    );
    expect(outcome.count.ok && outcome.count.value).toBe(1);
  });

  it('drops a binding that is no longer listed', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const projectId = await seedProject(tx);
      await mounts.insert(tx, mount('team:alpha'));
      await mounts.insert(tx, mount('team:beta'));
      await bindings.replace(tx, projectId, 'multi_team', [
        binding(projectId, 'team:alpha'),
        binding(projectId, 'team:beta', { bindingOrder: 1 }),
      ]);
      await bindings.replace(tx, projectId, 'single_team', [binding(projectId, 'team:alpha')]);
      return bindings.list(tx, projectId);
    });
    expect(outcome.ok && outcome.value.map((row) => row.brainId)).toEqual(['team:alpha']);
  });

  it('refuses a write binding on a read-only archive and an unmounted brain and changes nothing', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const projectId = await seedProject(tx);
      await mounts.insert(tx, mount('team:archive', { accessMode: 'read_only_archive' }));
      await setLocalRole(tx, 'review');
      const archive = await bindings.replace(tx, projectId, 'single_team', [
        binding(projectId, 'team:archive', { bindingRole: 'write_team' }),
      ]);
      const unmounted = await bindings.replace(tx, projectId, 'single_team', [
        binding(projectId, 'team:ghost'),
      ]);
      const duplicate = await bindings.replace(tx, projectId, 'single_team', [
        binding(projectId, 'team:archive', { bindingRole: 'read_only' }),
        binding(projectId, 'team:archive', { bindingRole: 'read_only' }),
      ]);
      const readOnly = await bindings.replace(tx, projectId, 'single_team', [
        binding(projectId, 'team:archive', { bindingRole: 'read_only' }),
      ]);
      const project = await bindings.getProject(tx, projectId);
      return { archive, unmounted, duplicate, readOnly, project };
    });
    expect(!outcome.archive.ok && outcome.archive.error.details?.['reason']).toBe(
      'archive_binding_read_only',
    );
    expect(!outcome.unmounted.ok && outcome.unmounted.error.details?.['reason']).toBe(
      'brain_not_mounted',
    );
    expect(!outcome.duplicate.ok && outcome.duplicate.error.code).toBe('validation_failed');
    expect(outcome.readOnly.ok).toBe(true);
    expect(outcome.project.ok && outcome.project.value?.teamRoutingMode).toBe('single_team');
  });

  it('refuses a binding for an unknown project', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const projectId = randomUUID();
      await mounts.insert(tx, mount('team:alpha'));
      return bindings.replace(tx, projectId, 'single_team', [binding(projectId, 'team:alpha')]);
    });
    expect(!outcome.ok && outcome.error.code).toBe('not_found');
  });
});

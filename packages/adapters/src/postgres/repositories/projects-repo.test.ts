// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { ContextResumePacket, ParaProject, StudyTask } from '@ambrosio/domain-projects';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import {
  databaseTestsConfigured,
  ensureFixtureRows,
  FIXTURE_PROJECT_ID,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';
import {
  PgHandoffPacketRepository,
  PgProjectChangelogRepository,
  PgProjectRepository,
  PgRepoAgentAffinityRepository,
  PgRepoRegistry,
  PgStudyTaskRepository,
} from './projects-repo.js';

const SETTINGS = { stages: ['plan', 'build'], integrations: { tickets: true }, featureTag: null };

function project(overrides: Partial<ParaProject> = {}): ParaProject {
  const id = randomUUID();
  return {
    id,
    slug: `proj-${id.slice(0, 8)}`,
    title: 'Refund flow',
    paraKind: 'project',
    template: 'feature',
    ticketProvider: 'none',
    teamRoutingMode: 'personal_only',
    archivedAt: null,
    focus: false,
    ...overrides,
  };
}

async function seedProject(tx: Tx, overrides: Partial<ParaProject> = {}): Promise<ParaProject> {
  const created = project(overrides);
  const inserted = await new PgProjectRepository().insert(tx, created, SETTINGS);
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return created;
}

function packet(projectId: string, parkedAt: string, note: string | null): ContextResumePacket {
  return {
    projectId,
    breadcrumbNote: note,
    worktreeState: {
      state: 'ok',
      value: [{ path: '/work/a', branch: 'feature/a', dirtyFiles: ['a.ts'], headSha: 'abc123' }],
    },
    openPrs: { state: 'unavailable', reason: 'provider offline' },
    pendingTicketOps: { state: 'ok', value: { pendingOps: 1, unknownOps: 0, lastSyncAt: null } },
    pendingProposals: { state: 'ok', value: 3 },
    pendingContests: { state: 'ok', value: 0 },
    nextStep: { state: 'ok', value: { text: 'Write the tests', ref: 'ticket:1' } },
    parkedAt,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgProjectRepository', () => {
  const projects = new PgProjectRepository();

  it('stores a project with its settings and reads it back by slug', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const created = await seedProject(tx, { focus: true });
      const found = await projects.getBySlug(tx, created.slug);
      const settings = await projects.getSettings(tx, created.id);
      const missing = await projects.getBySlug(tx, 'nothing-here');
      return { created, found, settings, missing };
    });
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.created);
    expect(outcome.settings.ok && outcome.settings.value).toEqual(SETTINGS);
    expect(outcome.missing.ok && outcome.missing.value).toBeNull();
  });

  it('refuses a second project with the same slug', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const created = await seedProject(tx);
      return projects.insert(tx, project({ slug: created.slug }), SETTINGS);
    });
    expect(!outcome.ok && outcome.error.code).toBe('conflict');
  });

  it('updates focus and archives a project, keeping settings and template', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const created = await seedProject(tx);
      const focused = await projects.update(tx, { ...created, focus: true, title: 'Renamed' });
      const afterFocus = await projects.getBySlug(tx, created.slug);
      const archived = await projects.update(tx, {
        ...created,
        template: 'study',
        paraKind: 'archive',
        archivedAt: '2026-06-01T10:00:00.000Z',
      });
      const active = await projects.listActive(tx);
      const settings = await projects.getSettings(tx, created.id);
      const stored = await projects.getBySlug(tx, created.slug);
      const missing = await projects.update(tx, project());
      return { created, focused, afterFocus, archived, active, settings, stored, missing };
    });
    expect(outcome.focused.ok && outcome.archived.ok).toBe(true);
    expect(outcome.afterFocus.ok && outcome.afterFocus.value).toMatchObject({
      focus: true,
      title: 'Renamed',
    });
    expect(outcome.active.ok && outcome.active.value.map((row) => row.id)).not.toContain(
      outcome.created.id,
    );
    expect(outcome.settings.ok && outcome.settings.value.stages).toEqual(['plan', 'build']);
    expect(outcome.stored.ok && outcome.stored.value?.template).toBe('feature');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('saves new settings without losing the focus flag', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      const created = await seedProject(tx, { focus: true });
      const saved = await projects.saveSettings(tx, created.id, {
        stages: ['ship'],
        integrations: {},
        featureTag: 'feature:refunds',
      });
      const settings = await projects.getSettings(tx, created.id);
      const found = await projects.getBySlug(tx, created.slug);
      return { saved, settings, found };
    });
    expect(outcome.saved.ok).toBe(true);
    expect(outcome.settings.ok && outcome.settings.value).toEqual({
      stages: ['ship'],
      integrations: {},
      featureTag: 'feature:refunds',
    });
    expect(outcome.found.ok && outcome.found.value?.focus).toBe(true);
  });

  it('attaches a repository once and refuses an unknown repository', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const slug = `repo-${randomUUID().slice(0, 8)}`;
      await sql`
        INSERT INTO brain.workspace_repo (slug, local_realpath, enforced_git_mail, shadow_dir)
        VALUES (${slug}, ${`/tmp/${slug}`}, 'dev@example.com', ${`/tmp/${slug}-shadow`})
      `.execute(txOf(tx));
      await setLocalRole(tx, 'review');
      const created = await seedProject(tx);
      const first = await projects.attachRepo(tx, created.id, slug);
      const second = await projects.attachRepo(tx, created.id, slug);
      const unknown = await projects.attachRepo(tx, created.id, 'no-such-repo');
      const links = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM brain.project_repo WHERE project_id = ${created.id}::uuid
      `.execute(txOf(tx));
      const registry = new PgRepoRegistry();
      return {
        first,
        second,
        unknown,
        links: links.rows[0]?.n,
        known: await registry.exists(tx, slug),
        absent: await registry.exists(tx, 'no-such-repo'),
      };
    });
    expect(outcome.first.ok && outcome.second.ok).toBe(true);
    expect(!outcome.unknown.ok && outcome.unknown.error.code).toBe('not_found');
    expect(outcome.links).toBe('1');
    expect(outcome.known.ok && outcome.known.value).toBe(true);
    expect(outcome.absent.ok && outcome.absent.value).toBe(false);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgHandoffPacketRepository', () => {
  const packets = new PgHandoffPacketRepository();

  it('keeps one packet per project and lets a newer packet replace the older one', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const created = await seedProject(tx);
      const first = await packets.upsert(
        tx,
        packet(created.id, '2026-06-01T10:00:00.000Z', 'first'),
      );
      const second = await packets.upsert(
        tx,
        packet(created.id, '2026-06-01T11:00:00.000Z', 'second'),
      );
      const older = await packets.upsert(
        tx,
        packet(created.id, '2026-06-01T09:00:00.000Z', 'older'),
      );
      const stored = await packets.get(tx, created.id);
      const rows = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM work.context_handoff_packet WHERE project_id = ${created.id}::uuid
      `.execute(txOf(tx));
      const none = await packets.get(tx, randomUUID());
      return { first, second, older, stored, rows: rows.rows[0]?.n, none };
    });
    expect(outcome.first.ok && outcome.second.ok && outcome.older.ok).toBe(true);
    expect(outcome.rows).toBe('1');
    expect(outcome.stored.ok && outcome.stored.value?.breadcrumbNote).toBe('second');
    expect(outcome.none.ok && outcome.none.value).toBeNull();
  });

  it('round-trips ok and unavailable sections', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const created = await seedProject(tx);
      const written = packet(created.id, '2026-06-01T10:00:00.000Z', null);
      await packets.upsert(tx, written);
      return { written, stored: await packets.get(tx, created.id) };
    });
    expect(outcome.stored.ok && outcome.stored.value).toEqual(outcome.written);
  });

  it('refuses a packet for an unknown project', async () => {
    const outcome = await rolledBackAs('owner', async (tx) =>
      packets.upsert(tx, packet(randomUUID(), '2026-06-01T10:00:00.000Z', null)),
    );
    expect(outcome.ok).toBe(false);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgStudyTaskRepository', () => {
  const tasks = new PgStudyTaskRepository();

  beforeAll(ensureFixtureRows);

  function task(
    projectId: string,
    position: number,
    overrides: Partial<StudyTask> = {},
  ): StudyTask {
    return {
      id: randomUUID(),
      projectId,
      kind: 'chapter',
      title: `Chapter ${position}`,
      bodyMd: 'Read it.',
      status: 'open',
      position,
      ...overrides,
    };
  }

  it('inserts, updates and lists tasks of a project in position order', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const created = { id: FIXTURE_PROJECT_ID };
      const second = task(created.id, 2);
      const first = task(created.id, 1);
      await tasks.insert(tx, second);
      await tasks.insert(tx, first);
      const updated = await tasks.update(tx, { ...second, status: 'done', title: 'Finished' });
      const read = await tasks.get(tx, second.id);
      const listed = await tasks.listByProject(tx, created.id);
      const missing = await tasks.update(tx, task(created.id, 9));
      const absent = await tasks.get(tx, randomUUID());
      return { first, second, updated, read, listed, missing, absent };
    });
    expect(outcome.updated.ok).toBe(true);
    expect(outcome.read.ok && outcome.read.value).toMatchObject({
      status: 'done',
      title: 'Finished',
    });
    expect(outcome.listed.ok && outcome.listed.value.map((row) => row.id)).toEqual([
      outcome.first.id,
      outcome.second.id,
    ]);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.absent.ok && outcome.absent.value).toBeNull();
  });
});

describe.skipIf(!databaseTestsConfigured())('PgProjectChangelogRepository', () => {
  const changelog = new PgProjectChangelogRepository();

  beforeAll(ensureFixtureRows);

  it('appends entries and lists them from a point in time in order', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const created = { id: FIXTURE_PROJECT_ID };
      await changelog.append(tx, created.id, {
        kind: 'pr_merged',
        ref: 'pr:1',
        summary: 'Merged the first change',
        recordedAt: '2026-06-01T10:00:00.000Z',
      });
      await changelog.append(tx, created.id, {
        kind: 'spec_revised',
        ref: 'spec:2',
        summary: 'Revised the spec',
        recordedAt: '2026-06-02T10:00:00.000Z',
      });
      const all = await changelog.listSince(tx, created.id, '2026-06-01T00:00:00.000Z');
      const recent = await changelog.listSince(tx, created.id, '2026-06-02T00:00:00.000Z');
      const tooLong = await changelog.append(tx, created.id, {
        kind: 'pr_merged',
        ref: 'pr:3',
        summary: 'x'.repeat(401),
        recordedAt: '2026-06-03T10:00:00.000Z',
      });
      return { all, recent, tooLong };
    });
    expect(outcome.all.ok && outcome.all.value.map((entry) => entry.ref)).toEqual([
      'pr:1',
      'spec:2',
    ]);
    expect(outcome.recent.ok && outcome.recent.value.map((entry) => entry.ref)).toEqual(['spec:2']);
    expect(!outcome.tooLong.ok && outcome.tooLong.error.code).toBe('validation_failed');
  });

  it('refuses to rewrite or remove an entry', async () => {
    const codes = await rolledBackAs('app', async (tx) => {
      const created = { id: FIXTURE_PROJECT_ID };
      await changelog.append(tx, created.id, {
        kind: 'pr_merged',
        ref: 'pr:1',
        summary: 'Merged',
        recordedAt: '2026-06-01T10:00:00.000Z',
      });
      const attempts: string[] = [];
      for (const statement of [
        sql`UPDATE work.project_changelog SET summary = 'changed'`,
        sql`DELETE FROM work.project_changelog`,
      ]) {
        await sql`SAVEPOINT attempt`.execute(txOf(tx));
        try {
          await statement.execute(txOf(tx));
          attempts.push('allowed');
        } catch (error) {
          attempts.push((error as { code?: string }).code ?? 'unknown');
          await sql`ROLLBACK TO SAVEPOINT attempt`.execute(txOf(tx));
        }
      }
      return attempts;
    });
    expect(codes).toEqual(['42501', '42501']);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgRepoAgentAffinityRepository', () => {
  const affinity = new PgRepoAgentAffinityRepository();

  it('counts outcomes per repository and package and ranks the best package first', async () => {
    const repoSlug = `affinity-${randomUUID().slice(0, 8)}`;
    const outcome = await rolledBackAs('owner', async (tx) => {
      await setLocalRole(tx, 'review');
      for (const run of [
        { packageKey: 'pack-a', cleanMerge: true, verdictAccepted: true },
        { packageKey: 'pack-a', cleanMerge: true, verdictAccepted: true },
        { packageKey: 'pack-b', cleanMerge: false, verdictAccepted: false },
        { packageKey: 'pack-b', cleanMerge: true, verdictAccepted: false },
      ]) {
        await affinity.recordOutcome(tx, { repoSlug, ...run });
      }
      await affinity.recordOutcome(tx, {
        repoSlug: `${repoSlug}-other`,
        packageKey: 'pack-c',
        cleanMerge: true,
        verdictAccepted: true,
      });
      return affinity.topForRepo(tx, repoSlug);
    });
    expect(outcome.ok && outcome.value).toEqual([
      {
        repoSlug,
        packageKey: 'pack-a',
        cleanMerges: 2,
        merges: 2,
        verdictsAccepted: 2,
        verdictsTotal: 2,
      },
      {
        repoSlug,
        packageKey: 'pack-b',
        cleanMerges: 1,
        merges: 2,
        verdictsAccepted: 0,
        verdictsTotal: 2,
      },
    ]);
  });

  it('has no column that identifies a person', async () => {
    const columns = await rolledBackAs('owner', async (tx) => {
      const result = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'brain' AND table_name = 'repo_agent_affinity'
        ORDER BY ordinal_position
      `.execute(txOf(tx));
      return result.rows.map((row) => row.column_name);
    });
    expect(columns).toEqual([
      'repo_slug',
      'package_key',
      'clean_merges',
      'merges',
      'verdicts_accepted',
      'verdicts_total',
      'updated_at',
    ]);
  });
});

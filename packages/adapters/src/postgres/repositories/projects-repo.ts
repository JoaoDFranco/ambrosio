// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories for projects and the records that hang off them: the single handoff
 * packet per project, study tasks, the append-only changelog and the per-package outcome counters.
 *
 * A project keeps its focus flag, stage list and integration toggles in its `config_overrides`
 * document; the template of a project is fixed at creation and never updated. The handoff packet
 * stores each section of the packet, including its unavailable reason, as one JSON document. The
 * changelog repository has no update or delete path. Outcome counters are keyed by repository and
 * package only; no column or parameter identifies a person.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  AffinityOutcomeInput,
  HandoffPacketRepository,
  ProjectChangelogRepository,
  ProjectRepository,
  ProjectSettings,
  RepoAgentAffinityRepository,
  RepoRegistry,
  StudyTaskRepository,
} from '@ambrosio/app-projects';
import {
  AFFINITY_TOP_N,
  type AffinityRow,
  type ChangelogEntry,
  type ChangelogKind,
  type ContextResumePacket,
  type ParaKind,
  type ParaProject,
  type ProjectTemplate,
  type StudyTask,
} from '@ambrosio/domain-projects';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { Type, type TSchema } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

const SettingsSchema = Type.Object({
  stages: Type.Optional(Type.Array(Type.String())),
  integrations: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
  focus: Type.Optional(Type.Boolean()),
});

type ProjectDbRow = {
  id: string;
  slug: string;
  title: string;
  para_kind: ParaKind;
  template: ProjectTemplate;
  ticket_provider: string;
  team_routing_mode: ParaProject['teamRoutingMode'];
  feature_tag: string | null;
  config_overrides: unknown;
  archived_at: Date | string | null;
};

const PROJECT_COLUMNS = sql`
  id, slug, title, para_kind, template, ticket_provider, team_routing_mode, feature_tag,
  config_overrides, archived_at
`;

function projectFromRow(row: ProjectDbRow): Result<ParaProject> {
  const config = decodeStored(SettingsSchema, row.config_overrides, 'project settings');
  if (!config.ok) {
    return config;
  }
  return ok({
    id: row.id,
    slug: row.slug,
    title: row.title,
    paraKind: row.para_kind,
    template: row.template,
    ticketProvider: row.ticket_provider,
    teamRoutingMode: row.team_routing_mode,
    archivedAt: row.archived_at === null ? null : isoOf(row.archived_at),
    focus: config.value.focus ?? false,
  });
}

function settingsDocument(settings: ProjectSettings): Result<ReturnType<typeof sql>> {
  return jsonbOf({ stages: [...settings.stages], integrations: { ...settings.integrations } });
}

export class PgProjectRepository implements ProjectRepository {
  async insert(tx: Tx, project: ParaProject, settings: ProjectSettings): Promise<Result<void>> {
    if (!isUuid(project.id)) {
      return err(appError('validation_failed', 'a project needs a UUID'));
    }
    const document = jsonbOf({
      stages: [...settings.stages],
      integrations: { ...settings.integrations },
      focus: project.focus,
    });
    if (!document.ok) {
      return document;
    }
    try {
      await sql`
        INSERT INTO brain.project (
          id, slug, title, para_kind, template, ticket_provider, team_routing_mode, feature_tag,
          config_overrides, archived_at
        ) VALUES (
          ${project.id}::uuid, ${project.slug}, ${project.title}, ${project.paraKind},
          ${project.template}, ${project.ticketProvider}, ${project.teamRoutingMode},
          ${settings.featureTag}, ${document.value}, ${project.archivedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async getBySlug(tx: Tx, slug: string): Promise<Result<ParaProject | null>> {
    try {
      const result = await sql<ProjectDbRow>`
        SELECT ${PROJECT_COLUMNS} FROM brain.project WHERE slug = ${slug}
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : projectFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async update(tx: Tx, project: ParaProject): Promise<Result<void>> {
    if (!isUuid(project.id)) {
      return err(appError('not_found', 'the project does not exist'));
    }
    const focus = jsonbOf({ focus: project.focus });
    if (!focus.ok) {
      return focus;
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE brain.project
        SET title = ${project.title}, para_kind = ${project.paraKind},
            ticket_provider = ${project.ticketProvider},
            team_routing_mode = ${project.teamRoutingMode},
            archived_at = ${project.archivedAt}::timestamptz,
            config_overrides = config_overrides || ${focus.value}
        WHERE id = ${project.id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'the project does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async getSettings(tx: Tx, projectId: string): Promise<Result<ProjectSettings>> {
    if (!isUuid(projectId)) {
      return err(appError('not_found', 'the project does not exist'));
    }
    try {
      const result = await sql<{ feature_tag: string | null; config_overrides: unknown }>`
        SELECT feature_tag, config_overrides FROM brain.project WHERE id = ${projectId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return err(appError('not_found', 'the project does not exist'));
      }
      const config = decodeStored(SettingsSchema, row.config_overrides, 'project settings');
      if (!config.ok) {
        return config;
      }
      return ok({
        stages: config.value.stages ?? [],
        integrations: config.value.integrations ?? {},
        featureTag: row.feature_tag,
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async saveSettings(tx: Tx, projectId: string, settings: ProjectSettings): Promise<Result<void>> {
    if (!isUuid(projectId)) {
      return err(appError('not_found', 'the project does not exist'));
    }
    const document = settingsDocument(settings);
    if (!document.ok) {
      return document;
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE brain.project
        SET feature_tag = ${settings.featureTag},
            config_overrides = config_overrides || ${document.value}
        WHERE id = ${projectId}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'the project does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async attachRepo(tx: Tx, projectId: string, repoSlug: string): Promise<Result<void>> {
    if (!isUuid(projectId)) {
      return err(appError('not_found', 'the project does not exist'));
    }
    try {
      const db = txOf(tx);
      const known = await sql<{ id: string }>`
        SELECT p.id FROM brain.project p
        JOIN brain.workspace_repo r ON r.slug = ${repoSlug}
        WHERE p.id = ${projectId}::uuid
      `.execute(db);
      if (known.rows[0] === undefined) {
        return err(appError('not_found', 'the project or the repository does not exist'));
      }
      await sql`
        INSERT INTO brain.project_repo (project_id, repo_id)
        SELECT ${projectId}::uuid, r.id FROM brain.workspace_repo r WHERE r.slug = ${repoSlug}
        ON CONFLICT (project_id, repo_id) DO NOTHING
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listActive(tx: Tx): Promise<Result<readonly ParaProject[]>> {
    try {
      const result = await sql<ProjectDbRow>`
        SELECT ${PROJECT_COLUMNS} FROM brain.project
        WHERE archived_at IS NULL
        ORDER BY created_at, slug
      `.execute(txOf(tx));
      const projects: ParaProject[] = [];
      for (const row of result.rows) {
        const mapped = projectFromRow(row);
        if (!mapped.ok) {
          return mapped;
        }
        projects.push(mapped.value);
      }
      return ok(projects);
    } catch (error) {
      return errOf(error);
    }
  }
}

export class PgRepoRegistry implements RepoRegistry {
  async exists(tx: Tx, repoSlug: string): Promise<Result<boolean>> {
    try {
      const result = await sql<{ present: boolean }>`
        SELECT EXISTS (SELECT 1 FROM brain.workspace_repo WHERE slug = ${repoSlug}) AS present
      `.execute(txOf(tx));
      return ok(result.rows[0]?.present === true);
    } catch (error) {
      return errOf(error);
    }
  }
}

function sectionOf<T extends TSchema>(value: T): TSchema {
  return Type.Union([
    Type.Object({ state: Type.Literal('ok'), value }),
    Type.Object({ state: Type.Literal('unavailable'), reason: Type.String() }),
  ]);
}

const PacketSections = Type.Object({
  worktrees: sectionOf(
    Type.Array(
      Type.Object({
        path: Type.String(),
        branch: Type.String(),
        dirtyFiles: Type.Array(Type.String()),
        headSha: Type.String(),
      }),
    ),
  ),
  openPrs: sectionOf(
    Type.Array(
      Type.Object({
        repoSlug: Type.String(),
        number: Type.Number(),
        title: Type.String(),
        checks: Type.Union([
          Type.Literal('passing'),
          Type.Literal('failing'),
          Type.Literal('pending'),
        ]),
      }),
    ),
  ),
  tickets: sectionOf(
    Type.Object({
      pendingOps: Type.Number(),
      unknownOps: Type.Number(),
      lastSyncAt: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
  proposals: sectionOf(Type.Number()),
  contests: sectionOf(Type.Number()),
  nextStep: sectionOf(
    Type.Union([Type.Object({ text: Type.String(), ref: Type.String() }), Type.Null()]),
  ),
});

type PacketDbRow = {
  project_id: string;
  breadcrumb_note: string | null;
  active_worktrees: unknown;
  open_prs: unknown;
  ticket_snapshot: unknown;
  pending_proposals: unknown;
  pending_contests: unknown;
  next_step_spec: unknown;
  parked_at: Date | string;
};

export class PgHandoffPacketRepository implements HandoffPacketRepository {
  async upsert(tx: Tx, packet: ContextResumePacket): Promise<Result<void>> {
    if (!isUuid(packet.projectId)) {
      return err(appError('validation_failed', 'a handoff packet needs a project UUID'));
    }
    const worktrees = jsonbOf(packet.worktreeState);
    const prs = jsonbOf(packet.openPrs);
    const tickets = jsonbOf(packet.pendingTicketOps);
    const proposals = jsonbOf(packet.pendingProposals);
    const contests = jsonbOf(packet.pendingContests);
    const nextStep = jsonbOf(packet.nextStep);
    if (!worktrees.ok) {
      return worktrees;
    }
    if (!prs.ok) {
      return prs;
    }
    if (!tickets.ok) {
      return tickets;
    }
    if (!proposals.ok) {
      return proposals;
    }
    if (!contests.ok) {
      return contests;
    }
    if (!nextStep.ok) {
      return nextStep;
    }
    try {
      await sql`
        INSERT INTO work.context_handoff_packet (
          project_id, breadcrumb_note, active_worktrees, open_prs, ticket_snapshot,
          pending_proposals, pending_contests, next_step_spec, parked_at
        ) VALUES (
          ${packet.projectId}::uuid, ${packet.breadcrumbNote}, ${worktrees.value}, ${prs.value},
          ${tickets.value}, ${proposals.value}, ${contests.value}, ${nextStep.value},
          ${packet.parkedAt}::timestamptz
        )
        ON CONFLICT (project_id) DO UPDATE SET
          breadcrumb_note = EXCLUDED.breadcrumb_note,
          active_worktrees = EXCLUDED.active_worktrees,
          open_prs = EXCLUDED.open_prs,
          ticket_snapshot = EXCLUDED.ticket_snapshot,
          pending_proposals = EXCLUDED.pending_proposals,
          pending_contests = EXCLUDED.pending_contests,
          next_step_spec = EXCLUDED.next_step_spec,
          parked_at = EXCLUDED.parked_at
        WHERE work.context_handoff_packet.parked_at <= EXCLUDED.parked_at
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, projectId: string): Promise<Result<ContextResumePacket | null>> {
    if (!isUuid(projectId)) {
      return ok(null);
    }
    try {
      const result = await sql<PacketDbRow>`
        SELECT project_id, breadcrumb_note, active_worktrees, open_prs, ticket_snapshot,
               pending_proposals, pending_contests, next_step_spec, parked_at
        FROM work.context_handoff_packet
        WHERE project_id = ${projectId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const sections = decodeStored(
        PacketSections,
        {
          worktrees: row.active_worktrees,
          openPrs: row.open_prs,
          tickets: row.ticket_snapshot,
          proposals: row.pending_proposals,
          contests: row.pending_contests,
          nextStep: row.next_step_spec,
        },
        'handoff packet',
      );
      if (!sections.ok) {
        return sections;
      }
      return ok({
        projectId: row.project_id,
        breadcrumbNote: row.breadcrumb_note,
        worktreeState: sections.value.worktrees,
        openPrs: sections.value.openPrs,
        pendingTicketOps: sections.value.tickets,
        pendingProposals: sections.value.proposals,
        pendingContests: sections.value.contests,
        nextStep: sections.value.nextStep,
        parkedAt: isoOf(row.parked_at),
      } as ContextResumePacket);
    } catch (error) {
      return errOf(error);
    }
  }
}

type StudyTaskDbRow = {
  id: string;
  project_id: string;
  kind: StudyTask['kind'];
  title: string;
  body_md: string;
  status: StudyTask['status'];
  position: number;
};

const TASK_COLUMNS = sql`id, project_id, kind, title, body_md, status, position`;

function taskFromRow(row: StudyTaskDbRow): StudyTask {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    bodyMd: row.body_md,
    status: row.status,
    position: row.position,
  };
}

export class PgStudyTaskRepository implements StudyTaskRepository {
  async insert(tx: Tx, task: StudyTask): Promise<Result<void>> {
    if (!isUuid(task.id) || !isUuid(task.projectId)) {
      return err(appError('validation_failed', 'a study task needs task and project UUIDs'));
    }
    try {
      await sql`
        INSERT INTO work.study_task (id, project_id, kind, title, body_md, status, position)
        VALUES (${task.id}::uuid, ${task.projectId}::uuid, ${task.kind}, ${task.title},
                ${task.bodyMd}, ${task.status}, ${task.position})
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, taskId: string): Promise<Result<StudyTask | null>> {
    if (!isUuid(taskId)) {
      return ok(null);
    }
    try {
      const result = await sql<StudyTaskDbRow>`
        SELECT ${TASK_COLUMNS} FROM work.study_task WHERE id = ${taskId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : taskFromRow(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async update(tx: Tx, task: StudyTask): Promise<Result<void>> {
    if (!isUuid(task.id)) {
      return err(appError('not_found', 'the study task does not exist'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE work.study_task
        SET kind = ${task.kind}, title = ${task.title}, body_md = ${task.bodyMd},
            status = ${task.status}, position = ${task.position}, updated_at = now()
        WHERE id = ${task.id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'the study task does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listByProject(tx: Tx, projectId: string): Promise<Result<readonly StudyTask[]>> {
    if (!isUuid(projectId)) {
      return ok([]);
    }
    try {
      const result = await sql<StudyTaskDbRow>`
        SELECT ${TASK_COLUMNS} FROM work.study_task
        WHERE project_id = ${projectId}::uuid
        ORDER BY position, created_at, id
      `.execute(txOf(tx));
      return ok(result.rows.map(taskFromRow));
    } catch (error) {
      return errOf(error);
    }
  }
}

export class PgProjectChangelogRepository implements ProjectChangelogRepository {
  async append(tx: Tx, projectId: string, entry: ChangelogEntry): Promise<Result<void>> {
    if (!isUuid(projectId)) {
      return err(appError('validation_failed', 'a changelog entry needs a project UUID'));
    }
    try {
      await sql`
        INSERT INTO work.project_changelog (project_id, entry_kind, ref, summary, recorded_at)
        VALUES (${projectId}::uuid, ${entry.kind}, ${entry.ref}, ${entry.summary},
                ${entry.recordedAt}::timestamptz)
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listSince(
    tx: Tx,
    projectId: string,
    since: string,
  ): Promise<Result<readonly ChangelogEntry[]>> {
    if (!isUuid(projectId)) {
      return ok([]);
    }
    if (Number.isNaN(Date.parse(since))) {
      return err(appError('validation_failed', 'since must be a timestamp'));
    }
    try {
      const result = await sql<{
        entry_kind: ChangelogKind;
        ref: string;
        summary: string;
        recorded_at: Date | string;
      }>`
        SELECT entry_kind, ref, summary, recorded_at
        FROM work.project_changelog
        WHERE project_id = ${projectId}::uuid AND recorded_at >= ${since}::timestamptz
        ORDER BY recorded_at, seq
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          kind: row.entry_kind,
          ref: row.ref,
          summary: row.summary,
          recordedAt: isoOf(row.recorded_at),
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}

export class PgRepoAgentAffinityRepository implements RepoAgentAffinityRepository {
  async recordOutcome(tx: Tx, outcome: AffinityOutcomeInput): Promise<Result<void>> {
    if (outcome.repoSlug === '' || outcome.packageKey === '') {
      return err(appError('validation_failed', 'an outcome needs a repository and a package'));
    }
    const clean = outcome.cleanMerge ? 1 : 0;
    const accepted = outcome.verdictAccepted ? 1 : 0;
    try {
      await sql`
        INSERT INTO brain.repo_agent_affinity (
          repo_slug, package_key, clean_merges, merges, verdicts_accepted, verdicts_total
        ) VALUES (${outcome.repoSlug}, ${outcome.packageKey}, ${clean}, 1, ${accepted}, 1)
        ON CONFLICT (repo_slug, package_key) DO UPDATE SET
          clean_merges = brain.repo_agent_affinity.clean_merges + ${clean},
          merges = brain.repo_agent_affinity.merges + 1,
          verdicts_accepted = brain.repo_agent_affinity.verdicts_accepted + ${accepted},
          verdicts_total = brain.repo_agent_affinity.verdicts_total + 1,
          updated_at = now()
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async topForRepo(tx: Tx, repoSlug: string): Promise<Result<readonly AffinityRow[]>> {
    try {
      const result = await sql<{
        repo_slug: string;
        package_key: string;
        clean_merges: number;
        merges: number;
        verdicts_accepted: number;
        verdicts_total: number;
      }>`
        SELECT repo_slug, package_key, clean_merges, merges, verdicts_accepted, verdicts_total
        FROM brain.repo_agent_affinity
        WHERE repo_slug = ${repoSlug}
        ORDER BY ((clean_merges + 1)::float8 / (merges + 2)) * 0.6
                 + ((verdicts_accepted + 1)::float8 / (verdicts_total + 2)) * 0.4 DESC,
                 package_key
        LIMIT ${AFFINITY_TOP_N}::int
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          repoSlug: row.repo_slug,
          packageKey: row.package_key,
          cleanMerges: row.clean_merges,
          merges: row.merges,
          verdictsAccepted: row.verdicts_accepted,
          verdictsTotal: row.verdicts_total,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}

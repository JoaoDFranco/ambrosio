// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories of the learning context on the app pool: retrospectives, topics and
 * study items, digests and the first-generation learning cards.
 *
 * The learning tables are workspace-wide: none has a workspace column, so the workspace id of a
 * read is the one the caller asks for. The retrospective table has no failed status, so a failed
 * retrospective is stored as a draft whose gaps envelope carries the job error.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  CardRepository,
  DigestRepository,
  LearningRepository,
  StoredDigest,
  StoredLearningCard,
  StoredRetrospective,
} from '@ambrosio/app-learning';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { decodeCardState } from './learning-cards-v2-repo.js';
import { isUuid } from './knowledge-rows.js';
import { errOf, isoOf, throwFailure, throwMapped } from './repository-support.js';

type Topic = Parameters<LearningRepository['saveTopic']>[1];
type StudyItem = Parameters<LearningRepository['saveStudyItem']>[1];
type GapsEnvelope = StoredRetrospective['gaps'];
type DigestKind = StoredDigest['kind'];

const TOPIC_LEVELS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5]);
const RETRO_STATUSES: ReadonlySet<string> = new Set(['draft', 'in_review', 'decided']);

type RetroRow = {
  id: string;
  work_item_id: string;
  summary: string | null;
  deviations: unknown;
  gaps: unknown;
  proposal_ids: string[];
  study_item_ids: string[];
  status: string;
};

type TopicRow = {
  id: string;
  name: string;
  parent_id: string | null;
  level: number | null;
  evidence: unknown;
};

type StudyRow = {
  id: string;
  topic_id: string;
  resource_kind: StudyItem['resourceKind'];
  ref: string;
  reason: string;
  status: StudyItem['status'];
};

type DigestRow = {
  id: string;
  kind: DigestKind;
  period: string;
  content_json: unknown;
  created_at: Date;
};

type CardRow = {
  id: string;
  unit_id: string;
  fsrs_state: unknown;
  due_at: Date;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function gapsOf(stored: unknown): GapsEnvelope {
  const source = isRecord(stored) ? stored : {};
  return {
    knowledgeUsed: stringList(source['knowledgeUsed']),
    knowledgeMissing: stringList(source['knowledgeMissing']),
    gapQuestions: stringList(source['gapQuestions']),
    followUpDrafts: Array.isArray(source['followUpDrafts'])
      ? (source['followUpDrafts'] as GapsEnvelope['followUpDrafts'])
      : [],
    humanReflections: Array.isArray(source['humanReflections'])
      ? (source['humanReflections'] as GapsEnvelope['humanReflections'])
      : [],
    jobError: typeof source['jobError'] === 'string' ? source['jobError'] : null,
  };
}

function retrospectiveFromRow(workspaceId: string, row: RetroRow): Result<StoredRetrospective> {
  if (!RETRO_STATUSES.has(row.status) || !Array.isArray(row.deviations)) {
    return err(appError('schema_mismatch', 'stored retrospective does not match its shape'));
  }
  const gaps = gapsOf(row.gaps);
  const stored = row.status as 'draft' | 'in_review' | 'decided';
  return ok({
    id: row.id,
    workspaceId,
    workItemId: row.work_item_id,
    summary: row.summary ?? '',
    deviations: row.deviations as StoredRetrospective['deviations'],
    gaps,
    proposalIds: row.proposal_ids,
    studyItemIds: row.study_item_ids,
    status: stored === 'draft' && gaps.jobError !== null ? 'failed' : stored,
    decided: stored === 'decided',
  });
}

function storedRetroStatus(row: StoredRetrospective): string {
  if (row.decided) {
    return 'decided';
  }
  return row.status === 'failed' ? 'draft' : row.status;
}

function topicFromRow(row: TopicRow): Topic {
  return {
    id: row.id,
    name: row.name,
    parentId: row.parent_id,
    level:
      row.level !== null && TOPIC_LEVELS.has(row.level)
        ? (row.level as NonNullable<Topic['level']>)
        : null,
    evidence: Array.isArray(row.evidence) ? (row.evidence as Topic['evidence']) : [],
  };
}

function studyItemFromRow(row: StudyRow): StudyItem {
  return {
    id: row.id,
    topicId: row.topic_id,
    resourceKind: row.resource_kind,
    ref: row.ref,
    reason: row.reason,
    status: row.status,
  };
}

const RETRO_COLUMNS = sql`
  r.id, r.work_item_id, r.summary, r.deviations, r.gaps, r.proposal_ids::text[] AS proposal_ids,
  r.study_item_ids::text[] AS study_item_ids, r.status
`;

async function writeRetrospective(tx: Tx, row: StoredRetrospective): Promise<void> {
  await sql`
    UPDATE public.retrospective
    SET summary = ${row.summary}, deviations = ${JSON.stringify(row.deviations)}::jsonb,
        gaps = ${JSON.stringify(row.gaps)}::jsonb, proposal_ids = ${[...row.proposalIds]}::uuid[],
        study_item_ids = ${[...row.studyItemIds]}::uuid[], status = ${storedRetroStatus(row)},
        updated_at = now()
    WHERE id = ${row.id}::uuid
  `.execute(txOf(tx));
}

export class PgLearningRepository implements LearningRepository {
  async findRetrospectiveByWorkItem(
    tx: Tx,
    workspaceId: string,
    workItemId: string,
  ): Promise<StoredRetrospective | null> {
    try {
      if (!isUuid(workItemId)) {
        return null;
      }
      const result = await sql<RetroRow>`
        SELECT ${RETRO_COLUMNS} FROM public.retrospective r WHERE r.work_item_id = ${workItemId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }
      const decoded = retrospectiveFromRow(workspaceId, row);
      return decoded.ok ? decoded.value : throwFailure(decoded.error.code, decoded.error.message);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async startRetrospectiveIfAbsent(
    tx: Tx,
    placeholder: StoredRetrospective,
  ): ReturnType<LearningRepository['startRetrospectiveIfAbsent']> {
    try {
      const trx = txOf(tx);
      const inserted = await sql<{ id: string }>`
        INSERT INTO public.retrospective (
          id, work_item_id, summary, deviations, gaps, proposal_ids, study_item_ids, status
        )
        VALUES (
          ${placeholder.id}::uuid, ${placeholder.workItemId}::uuid, ${placeholder.summary},
          ${JSON.stringify(placeholder.deviations)}::jsonb, ${JSON.stringify(placeholder.gaps)}::jsonb,
          ${[...placeholder.proposalIds]}::uuid[], ${[...placeholder.studyItemIds]}::uuid[],
          ${storedRetroStatus(placeholder)}
        )
        ON CONFLICT (work_item_id) DO NOTHING
        RETURNING id
      `.execute(trx);
      const created = inserted.rows.length > 0;
      const result = await sql<RetroRow>`
        SELECT ${RETRO_COLUMNS} FROM public.retrospective r
        WHERE r.work_item_id = ${placeholder.workItemId}::uuid
      `.execute(trx);
      const row = result.rows[0];
      if (row === undefined) {
        return err(appError('not_found', 'retrospective row missing after insert'));
      }
      const decoded = retrospectiveFromRow(placeholder.workspaceId, row);
      return decoded.ok ? ok({ row: decoded.value, created }) : decoded;
    } catch (error) {
      return errOf(error);
    }
  }

  async getRetrospective(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StoredRetrospective | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<RetroRow>`
        SELECT ${RETRO_COLUMNS} FROM public.retrospective r WHERE r.id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : retrospectiveFromRow(workspaceId, row);
    } catch (error) {
      return errOf(error);
    }
  }

  async saveRetrospective(tx: Tx, row: StoredRetrospective): Promise<void> {
    try {
      await writeRetrospective(tx, row);
    } catch (error) {
      throwMapped(error);
    }
  }

  async listRetrospectives(
    tx: Tx,
    workspaceId: string,
  ): Promise<Result<readonly StoredRetrospective[]>> {
    try {
      const result = await sql<RetroRow>`
        SELECT ${RETRO_COLUMNS} FROM public.retrospective r ORDER BY r.created_at, r.id
      `.execute(txOf(tx));
      const rows: StoredRetrospective[] = [];
      for (const row of result.rows) {
        const decoded = retrospectiveFromRow(workspaceId, row);
        if (!decoded.ok) {
          return decoded;
        }
        rows.push(decoded.value);
      }
      return ok(rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async listTopics(tx: Tx): Promise<Result<readonly Topic[]>> {
    try {
      const result = await sql<TopicRow>`
        SELECT id, name, parent_id, level, evidence FROM public.learning_topic ORDER BY name, id
      `.execute(txOf(tx));
      return ok(result.rows.map(topicFromRow));
    } catch (error) {
      return errOf(error);
    }
  }

  async getTopic(tx: Tx, _workspaceId: string, id: string): Promise<Result<Topic | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<TopicRow>`
        SELECT id, name, parent_id, level, evidence FROM public.learning_topic WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : topicFromRow(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async saveTopic(tx: Tx, topic: Topic): Promise<void> {
    try {
      await sql`
        INSERT INTO public.learning_topic (id, name, parent_id, level, evidence)
        VALUES (
          ${topic.id}::uuid, ${topic.name}, ${topic.parentId}::uuid, ${topic.level},
          ${JSON.stringify(topic.evidence)}::jsonb
        )
        ON CONFLICT (id) DO UPDATE
          SET name = EXCLUDED.name, parent_id = EXCLUDED.parent_id, level = EXCLUDED.level,
              evidence = EXCLUDED.evidence, updated_at = now()
      `.execute(txOf(tx));
    } catch (error) {
      throwMapped(error);
    }
  }

  async listStudyItems(tx: Tx): Promise<Result<readonly StudyItem[]>> {
    try {
      const result = await sql<StudyRow>`
        SELECT id, topic_id, resource_kind, ref, reason, status
        FROM public.study_item ORDER BY created_at, id
      `.execute(txOf(tx));
      return ok(result.rows.map(studyItemFromRow));
    } catch (error) {
      return errOf(error);
    }
  }

  async getStudyItem(tx: Tx, _workspaceId: string, id: string): Promise<Result<StudyItem | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<StudyRow>`
        SELECT id, topic_id, resource_kind, ref, reason, status
        FROM public.study_item WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : studyItemFromRow(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async saveStudyItem(tx: Tx, item: StudyItem): Promise<void> {
    try {
      await sql`
        INSERT INTO public.study_item (id, topic_id, resource_kind, ref, reason, status)
        VALUES (
          ${item.id}::uuid, ${item.topicId}::uuid, ${item.resourceKind}, ${item.ref},
          ${item.reason}, ${item.status}
        )
        ON CONFLICT (id) DO UPDATE
          SET topic_id = EXCLUDED.topic_id, resource_kind = EXCLUDED.resource_kind,
              ref = EXCLUDED.ref, reason = EXCLUDED.reason, status = EXCLUDED.status,
              updated_at = now()
      `.execute(txOf(tx));
    } catch (error) {
      throwMapped(error);
    }
  }
}

function digestFromRow(workspaceId: string, row: DigestRow): Result<StoredDigest> {
  if (!isRecord(row.content_json)) {
    return err(appError('schema_mismatch', 'stored digest content does not match its shape'));
  }
  return ok({
    id: row.id,
    workspaceId,
    kind: row.kind,
    period: row.period,
    content: row.content_json as StoredDigest['content'],
    createdAt: isoOf(row.created_at),
  });
}

export class PgDigestRepository implements DigestRepository {
  async find(
    tx: Tx,
    workspaceId: string,
    kind: DigestKind,
    period: string,
  ): Promise<Result<StoredDigest | null>> {
    try {
      const result = await sql<DigestRow>`
        SELECT id, kind, period, content_json, created_at FROM public.digest
        WHERE kind = ${kind} AND period = ${period}
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : digestFromRow(workspaceId, row);
    } catch (error) {
      return errOf(error);
    }
  }

  async save(tx: Tx, digest: StoredDigest): Promise<void> {
    try {
      const createdAt = new Date(digest.createdAt);
      if (Number.isNaN(createdAt.getTime()) || !isUuid(digest.id)) {
        throwFailure('validation_failed', 'a digest needs a uuid and a timestamp');
      }
      await sql`
        INSERT INTO public.digest (id, kind, period, content_json, created_at)
        VALUES (
          ${digest.id}::uuid, ${digest.kind}, ${digest.period},
          ${JSON.stringify(digest.content)}::jsonb, ${createdAt}
        )
        ON CONFLICT (kind, period) DO UPDATE
          SET id = EXCLUDED.id, content_json = EXCLUDED.content_json,
              created_at = EXCLUDED.created_at
      `.execute(txOf(tx));
    } catch (error) {
      throwMapped(error);
    }
  }

  async list(
    tx: Tx,
    workspaceId: string,
    filter: { readonly kind?: DigestKind },
  ): Promise<Result<readonly StoredDigest[]>> {
    try {
      const result = await sql<DigestRow>`
        SELECT id, kind, period, content_json, created_at FROM public.digest
        WHERE (${filter.kind ?? null}::text IS NULL OR kind = ${filter.kind ?? null}::text)
        ORDER BY period DESC, kind, id
      `.execute(txOf(tx));
      const digests: StoredDigest[] = [];
      for (const row of result.rows) {
        const decoded = digestFromRow(workspaceId, row);
        if (!decoded.ok) {
          return decoded;
        }
        digests.push(decoded.value);
      }
      return ok(digests);
    } catch (error) {
      return errOf(error);
    }
  }
}

function cardFromRow(workspaceId: string, row: CardRow): Result<StoredLearningCard> {
  const state = decodeCardState(row.fsrs_state);
  if (!state.ok) {
    return state;
  }
  return ok({
    id: row.id,
    workspaceId,
    unitId: row.unit_id,
    fsrsState: state.value.fsrs,
    dueAt: isoOf(row.due_at),
  });
}

const WORKSPACE_MATCH = (workspaceId: string): ReturnType<typeof sql> =>
  sql`(c.fsrs_state ->> 'workspaceId' IS NULL OR c.fsrs_state ->> 'workspaceId' = ${workspaceId})`;

export type CardReadOptions = {
  /** Suspended cards are skipped unless this is set. */
  readonly includeSuspended?: boolean;
};

export class PgCardRepository implements CardRepository {
  async list(
    tx: Tx,
    workspaceId: string,
    options: CardReadOptions = {},
  ): Promise<Result<readonly StoredLearningCard[]>> {
    try {
      const result = await sql<CardRow>`
        SELECT c.id, c.unit_id, c.fsrs_state, c.due_at FROM public.learning_card c
        WHERE ${WORKSPACE_MATCH(workspaceId)}
          AND (${options.includeSuspended === true} OR c.suspended_at IS NULL)
        ORDER BY c.due_at, c.id
      `.execute(txOf(tx));
      const cards: StoredLearningCard[] = [];
      for (const row of result.rows) {
        const decoded = cardFromRow(workspaceId, row);
        if (!decoded.ok) {
          return decoded;
        }
        cards.push(decoded.value);
      }
      return ok(cards);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(
    tx: Tx,
    workspaceId: string,
    id: string,
    options: CardReadOptions = {},
  ): Promise<Result<StoredLearningCard | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<CardRow>`
        SELECT c.id, c.unit_id, c.fsrs_state, c.due_at FROM public.learning_card c
        WHERE c.id = ${id}::uuid AND ${WORKSPACE_MATCH(workspaceId)}
          AND (${options.includeSuspended === true} OR c.suspended_at IS NULL)
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : cardFromRow(workspaceId, row);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Inserts an active card for a unit. The app role cannot read knowledge units, so the card takes
   * the revision of the most recent card the unit already had; a unit with no earlier card is
   * refused and must get its first card from the revision-bound card repository. A unit that
   * already has an active card is a conflict.
   */
  async insert(tx: Tx, card: StoredLearningCard): Promise<void> {
    try {
      const envelope = JSON.stringify({
        v: 1,
        workspaceId: card.workspaceId,
        fsrs: card.fsrsState,
      });
      const inserted = await sql<{ id: string }>`
        INSERT INTO public.learning_card (id, unit_id, unit_revision_id, study_project_id, fsrs_state, due_at)
        SELECT ${card.id}::uuid, p.unit_id, p.unit_revision_id, p.study_project_id, ${envelope}::jsonb,
               ${new Date(card.dueAt)}
        FROM public.learning_card p
        WHERE p.unit_id = ${card.unitId}::uuid AND p.unit_revision_id IS NOT NULL
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT 1
        RETURNING id
      `.execute(txOf(tx));
      if (inserted.rows.length === 0) {
        throwFailure(
          'validation_failed',
          'a unit without an earlier card gets its first card from the revision-bound card repository',
        );
      }
    } catch (error) {
      throwMapped(error);
    }
  }

  async save(tx: Tx, card: StoredLearningCard): Promise<void> {
    try {
      const state = JSON.stringify(card.fsrsState);
      const fresh = JSON.stringify({ v: 1, workspaceId: card.workspaceId });
      await sql`
        UPDATE public.learning_card
        SET fsrs_state = CASE
              WHEN fsrs_state ? 'fsrs'
                THEN fsrs_state || jsonb_build_object('fsrs', ${state}::jsonb)
              ELSE ${fresh}::jsonb || jsonb_build_object('fsrs', ${state}::jsonb)
            END,
            due_at = ${new Date(card.dueAt)}, updated_at = now()
        WHERE id = ${card.id}::uuid
      `.execute(txOf(tx));
    } catch (error) {
      throwMapped(error);
    }
  }
}

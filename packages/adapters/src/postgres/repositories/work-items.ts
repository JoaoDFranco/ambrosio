// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories for work items, ticket source snapshots and the ticket link lookup.
 * They run on the app pool inside the caller's transaction.
 *
 * Work item saves are idempotent per workspace and external key: a second import of the same key
 * leaves the existing row in place and never creates a duplicate. Snapshots are idempotent per
 * external key and payload hash. A snapshot classified as restricted is refused before any SQL
 * runs, and the field ids dropped as restricted are recorded without their values.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  StoredTicketSourceSnapshot,
  TicketLinkLookup,
  TicketSourceSnapshotRepository,
  WorkItemListFilter,
  WorkItemRepository,
} from '@ambrosio/app-work';
import { ok, type AppError, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import {
  decodeStored,
  errOf,
  isoOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

type WorkItem = NonNullable<Awaited<ReturnType<WorkItemRepository['findByExternalKey']>>>;
type WorkItemStatus = NonNullable<WorkItemListFilter['status']>;
type Readiness = NonNullable<WorkItem['readiness']>;

/** Workflow key of the spec-first loop; its runs do not count against implementation capacity. */
const EGM_WORKFLOW_KEY = 'egm';

/** Reserved provider-field key that carries the ids of fields dropped as restricted. */
const SKIPPED_FIELDS_KEY = '__skippedFieldIds';

const TERMINAL_STATUSES: readonly WorkItemStatus[] = ['done', 'abandoned', 'followed_up'];

const ReadinessSchema = Type.Object({
  definitionOfReady: Type.Union([Type.Literal('passes'), Type.Literal('fails')]),
  missing: Type.Array(Type.String()),
  blocking: Type.Array(Type.String()),
});

type WorkItemDbRow = {
  id: string;
  workspace_id: string;
  source: WorkItem['source'];
  origin: WorkItem['origin'];
  imported_via: WorkItem['importedVia'];
  ticket_provider: string | null;
  external_key: string | null;
  title: string;
  status: WorkItem['status'];
  intake_substate: WorkItem['intakeSubstate'];
  flavour: string | null;
  repo: string | null;
  priority: string | null;
  readiness: unknown;
  created_at: Date | string;
  returned_from_waiting: boolean;
};

/**
 * Selects a work item with the derived waiting-return flag: an item in the gathering sub-state
 * has returned from waiting when a recorded state change moved it from a waiting sub-state back
 * to gathering.
 */
const WORK_ITEM_SELECT = sql`
  SELECT w.id, w.workspace_id, w.source, w.origin, w.imported_via, w.ticket_provider,
         w.external_key, w.title, w.status, w.intake_substate, w.flavour, w.repo, w.priority,
         w.readiness, w.created_at,
         (w.intake_substate = 'gathering' AND EXISTS (
            SELECT 1 FROM public.event e
            WHERE e.aggregate = 'work_item'
              AND e.aggregate_id = w.id::text
              AND e.type = 'work.state_changed'
              AND e.payload->>'toIntakeSubstate' = 'gathering'
              AND e.payload->>'fromIntakeSubstate' IN ('waiting_for_me', 'waiting_for_others')
         )) AS returned_from_waiting
  FROM public.work_item w
`;

function readinessOf(value: unknown): Result<Readiness | null> {
  if (value === null || value === undefined) {
    return ok(null);
  }
  return decodeStored(ReadinessSchema, value, 'work item readiness');
}

function itemOf(row: WorkItemDbRow): Result<WorkItem> {
  const readiness = readinessOf(row.readiness);
  if (!readiness.ok) {
    return readiness;
  }
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    source: row.source,
    origin: row.origin,
    importedVia: row.imported_via,
    ticketProvider: row.ticket_provider,
    externalKey: row.external_key,
    title: row.title,
    status: row.status,
    intakeSubstate: row.intake_substate,
    intakeReturnedFromWaiting: row.returned_from_waiting,
    repo: row.repo,
    priority: row.priority,
    readiness: readiness.value,
    profileKey: row.flavour,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  });
}

function itemsOf(rows: readonly WorkItemDbRow[]): Result<readonly WorkItem[], AppError> {
  const items: WorkItem[] = [];
  for (const row of rows) {
    const item = itemOf(row);
    if (!item.ok) {
      return item;
    }
    items.push(item.value);
  }
  return ok(items);
}

/** Implementation of {@link WorkItemRepository}; wire it with the app pool. */
export class PgWorkItemRepository implements WorkItemRepository {
  async list(
    tx: Tx,
    workspaceId: string,
    filter: WorkItemListFilter,
  ): Promise<Result<readonly WorkItem[], AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const status = filter.status === undefined ? sql`` : sql` AND w.status = ${filter.status}`;
      const result = await sql<WorkItemDbRow>`
        ${WORK_ITEM_SELECT}
        WHERE w.workspace_id = ${workspaceId}::uuid${status}
        ORDER BY w.created_at, w.id
      `.execute(txOf(tx));
      return itemsOf(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, workspaceId: string, id: string): Promise<Result<WorkItem | null, AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<WorkItemDbRow>`
        ${WORK_ITEM_SELECT}
        WHERE w.workspace_id = ${workspaceId}::uuid AND w.id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : itemOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async findByExternalKey(
    tx: Tx,
    workspaceId: string,
    externalKey: string,
  ): Promise<WorkItem | null> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return throwFailure('validation_failed', checked.error.message);
    }
    if (externalKey.trim().length === 0) {
      return throwFailure('validation_failed', 'an external key must not be empty');
    }
    try {
      const result = await sql<WorkItemDbRow>`
        ${WORK_ITEM_SELECT}
        WHERE w.workspace_id = ${workspaceId}::uuid AND w.external_key = ${externalKey}
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? null : unwrapStored(itemOf(row));
    } catch (error) {
      return throwMapped(error);
    }
  }

  async save(tx: Tx, item: WorkItem): Promise<void> {
    const checked = requireWorkspace(item.workspaceId);
    if (!checked.ok) {
      throwFailure('validation_failed', checked.error.message);
    }
    if (!isUuid(item.id)) {
      throwFailure('validation_failed', 'a work item needs a UUID');
    }
    const readiness = item.readiness === null ? ok(null) : jsonbOf<unknown>(item.readiness);
    if (!readiness.ok) {
      throwFailure('validation_failed', 'readiness is not canonical JSON');
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE public.work_item
        SET source = ${item.source}, origin = ${item.origin}, imported_via = ${item.importedVia},
            ticket_provider = ${item.ticketProvider}, external_key = ${item.externalKey},
            title = ${item.title}, status = ${item.status},
            intake_substate = ${item.intakeSubstate}, flavour = ${item.profileKey},
            repo = ${item.repo}, priority = ${item.priority}, readiness = ${readiness.value},
            updated_at = now()
        WHERE id = ${item.id}::uuid AND workspace_id = ${item.workspaceId}::uuid
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows[0] !== undefined) {
        return;
      }
      await sql`
        INSERT INTO public.work_item (
          id, workspace_id, source, origin, imported_via, ticket_provider, external_key, title,
          status, intake_substate, flavour, repo, priority, readiness, created_at
        ) VALUES (
          ${item.id}::uuid, ${item.workspaceId}::uuid, ${item.source}, ${item.origin},
          ${item.importedVia}, ${item.ticketProvider}, ${item.externalKey}, ${item.title},
          ${item.status}, ${item.intakeSubstate}, ${item.profileKey}, ${item.repo},
          ${item.priority}, ${readiness.value}, ${item.createdAt}
        )
        ON CONFLICT (workspace_id, external_key) WHERE external_key IS NOT NULL DO NOTHING
      `.execute(txOf(tx));
    } catch (error) {
      throwMapped(error);
    }
  }

  async listQueueCandidates(
    tx: Tx,
    workspaceId: string,
  ): Promise<Result<readonly WorkItem[], AppError>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const result = await sql<WorkItemDbRow>`
        ${WORK_ITEM_SELECT}
        WHERE w.workspace_id = ${workspaceId}::uuid
          AND w.status <> ALL(${sql.val(TERMINAL_STATUSES as string[])}::text[])
        ORDER BY w.created_at, w.id
      `.execute(txOf(tx));
      return itemsOf(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async countRunningImplementationRuns(tx: Tx, workspaceId: string): Promise<number> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return throwFailure('validation_failed', checked.error.message);
    }
    try {
      const result = await sql<{ total: string }>`
        SELECT count(*) AS total
        FROM public.run r
        JOIN public.work_item w ON w.id = r.work_item_id
        WHERE w.workspace_id = ${workspaceId}::uuid
          AND r.status = 'running'
          AND r.workflow_key <> ${EGM_WORKFLOW_KEY}
      `.execute(txOf(tx));
      return Number(result.rows[0]?.total ?? 0);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async countRunningRunsOnRepo(tx: Tx, workspaceId: string, repo: string | null): Promise<number> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return throwFailure('validation_failed', checked.error.message);
    }
    if (repo === null) {
      return 0;
    }
    try {
      const result = await sql<{ total: string }>`
        SELECT count(*) AS total
        FROM public.run r
        JOIN public.work_item w ON w.id = r.work_item_id
        WHERE w.workspace_id = ${workspaceId}::uuid
          AND w.repo = ${repo}
          AND r.status = 'running'
      `.execute(txOf(tx));
      return Number(result.rows[0]?.total ?? 0);
    } catch (error) {
      return throwMapped(error);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function providerFieldsWithSkipped(snapshot: StoredTicketSourceSnapshot): unknown {
  if (snapshot.skippedFields.length === 0) {
    return snapshot.providerFields;
  }
  if (!isPlainObject(snapshot.providerFields)) {
    return throwFailure(
      'validation_failed',
      'skipped fields can only be recorded alongside an object of provider fields',
    );
  }
  return { ...snapshot.providerFields, [SKIPPED_FIELDS_KEY]: [...snapshot.skippedFields] };
}

function jsonbOrThrow(value: unknown, what: string): ReturnType<typeof sql> {
  const encoded = jsonbOf<ReturnType<typeof sql>>(value);
  if (!encoded.ok) {
    return throwFailure('validation_failed', `${what} is not canonical JSON`);
  }
  return encoded.value;
}

/** Implementation of {@link TicketSourceSnapshotRepository} on `public.ticket_source_snapshot`. */
export class PgTicketSourceSnapshotRepository implements TicketSourceSnapshotRepository {
  async insert(tx: Tx, snapshot: StoredTicketSourceSnapshot): Promise<void> {
    if ((snapshot.classification as string) === 'restricted') {
      throwFailure('validation_failed', 'a restricted ticket snapshot is never stored');
    }
    if (!isUuid(snapshot.id)) {
      throwFailure('validation_failed', 'a ticket snapshot needs a UUID');
    }
    if (snapshot.issueKey.trim().length === 0 || snapshot.payloadHash.trim().length === 0) {
      throwFailure('validation_failed', 'a ticket snapshot needs an external key and a hash');
    }
    const fields = jsonbOrThrow(providerFieldsWithSkipped(snapshot), 'provider fields');
    const comments = jsonbOrThrow(snapshot.comments, 'comments');
    const changelog = jsonbOrThrow(snapshot.changelog, 'changelog');
    const links = jsonbOrThrow(snapshot.links, 'links');
    const externalLinks = jsonbOrThrow(snapshot.externalLinks, 'external links');
    const attachments = jsonbOrThrow(snapshot.attachmentsMeta, 'attachment metadata');
    try {
      await sql`
        INSERT INTO public.ticket_source_snapshot (
          id, external_key, provider, fetched_at, payload_hash, provider_fields, comments,
          changelog, links, external_links, attachments_meta, classification
        ) VALUES (
          ${snapshot.id}::uuid, ${snapshot.issueKey}, ${snapshot.provider}, ${snapshot.fetchedAt},
          ${snapshot.payloadHash}, ${fields}, ${comments}, ${changelog}, ${links},
          ${externalLinks}, ${attachments}, ${snapshot.classification}
        )
        ON CONFLICT (external_key, payload_hash) DO NOTHING
      `.execute(txOf(tx));
    } catch (error) {
      throwMapped(error);
    }
  }

  async countForWorkItem(tx: Tx, workItemId: string): Promise<number> {
    if (!isUuid(workItemId)) {
      return 0;
    }
    try {
      const result = await sql<{ total: string }>`
        SELECT count(*) AS total
        FROM public.ticket_source_snapshot s
        JOIN public.work_item w
          ON w.external_key = s.external_key AND w.ticket_provider = s.provider
        WHERE w.id = ${workItemId}::uuid
      `.execute(txOf(tx));
      return Number(result.rows[0]?.total ?? 0);
    } catch (error) {
      return throwMapped(error);
    }
  }

  /** Newest snapshot of one external key, with the dropped field ids split out of the fields. */
  async latest(
    tx: Tx,
    provider: string,
    externalKey: string,
  ): Promise<Result<StoredTicketSourceSnapshotView | null>> {
    try {
      const result = await sql<SnapshotDbRow>`
        SELECT id, external_key, provider, fetched_at, payload_hash, provider_fields, comments,
               changelog, links, external_links, attachments_meta, classification
        FROM public.ticket_source_snapshot
        WHERE provider = ${provider} AND external_key = ${externalKey}
        ORDER BY fetched_at DESC, created_at DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : ok(snapshotViewOf(row));
    } catch (error) {
      return errOf(error);
    }
  }
}

export type StoredTicketSourceSnapshotView = Omit<StoredTicketSourceSnapshot, 'workItemId'>;

type SnapshotDbRow = {
  id: string;
  external_key: string;
  provider: string;
  fetched_at: Date | string;
  payload_hash: string;
  provider_fields: unknown;
  comments: unknown;
  changelog: unknown;
  links: unknown;
  external_links: unknown;
  attachments_meta: unknown;
  classification: StoredTicketSourceSnapshot['classification'];
};

function snapshotViewOf(row: SnapshotDbRow): StoredTicketSourceSnapshotView {
  let providerFields = row.provider_fields;
  let skippedFields: readonly string[] = [];
  if (isPlainObject(providerFields) && SKIPPED_FIELDS_KEY in providerFields) {
    const { [SKIPPED_FIELDS_KEY]: skipped, ...rest } = providerFields;
    providerFields = rest;
    skippedFields = Array.isArray(skipped)
      ? skipped.filter((entry): entry is string => typeof entry === 'string')
      : [];
  }
  return {
    id: row.id,
    provider: row.provider,
    issueKey: row.external_key,
    fetchedAt: new Date(isoOf(row.fetched_at)),
    payloadHash: row.payload_hash,
    providerFields,
    comments: row.comments,
    changelog: row.changelog,
    links: row.links,
    externalLinks: row.external_links,
    attachmentsMeta: row.attachments_meta,
    classification: row.classification,
    skippedFields,
  };
}

/** Implementation of {@link TicketLinkLookup}: has a studio draft in this workspace published the key. */
export class PgTicketLinkLookup implements TicketLinkLookup {
  async hasTicketLink(tx: Tx, workspaceId: string, issueKey: string): Promise<boolean> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return throwFailure('validation_failed', checked.error.message);
    }
    try {
      const result = await sql<{ found: boolean }>`
        SELECT EXISTS (
          SELECT 1
          FROM public.ticket_link l
          JOIN public.ticket_draft d ON d.id = l.draft_id
          WHERE d.workspace_id = ${workspaceId}::uuid AND l.external_key = ${issueKey}
        ) AS found
      `.execute(txOf(tx));
      return result.rows[0]?.found === true;
    } catch (error) {
      return throwMapped(error);
    }
  }
}

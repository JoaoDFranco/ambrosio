// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL ticket repositories on the app pool: studio drafts and their published links, the
 * cached provider field maps and the per-project issue cache. Drafts keep the context a draft
 * needs before it has a spec (intent, pointers, estimate, session) next to the spec inside the
 * `spec` column, because the draft table has no columns for them.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  CreateTicketDraftRow,
  FieldMapLookup,
  StoredTicketDraft,
  TicketDraftListPage,
  TicketDraftPatch,
  TicketDraftRepository,
} from '@ambrosio/app-tickets';
import {
  appError,
  clampLimit,
  err,
  ok,
  type AppError,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import {
  ClassificationSchema,
  TicketFieldMapSchema,
  TicketSpec,
  TicketValidationResponse,
  type TicketFieldMap,
  type TicketIssue,
  type TicketProviderId,
  type TicketStatusCategory,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Insertable, type Kysely, type Selectable, type Updateable } from 'kysely';

import type {
  Database,
  TicketDraftTable,
  TicketLinkTable,
  WorkTicketIssueTable,
} from '../db-types.js';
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
  type ConstraintRule,
} from './repository-support.js';

const TERMINAL_DRAFT_STATUSES: ReadonlySet<StoredTicketDraft['status']> = new Set([
  'published',
  'abandoned',
]);

const LINK_RULES: readonly ConstraintRule[] = [
  {
    constraint: 'ticket_link_external_key_check',
    code: 'validation_failed',
    message: 'ticket link key must not be blank',
  },
  {
    constraint: 'ticket_link_provider_check',
    code: 'validation_failed',
    message: 'ticket link provider is not a valid provider id',
  },
  {
    constraint: 'ticket_link_provider_key',
    code: 'conflict',
    message: 'that ticket key is already linked to a draft',
  },
];

const NullableText = Type.Union([Type.String(), Type.Null()]);

const DraftEnvelopeSchema = Type.Object(
  {
    context: Type.Object(
      {
        intent: NullableText,
        links: Type.Array(Type.String()),
        unitRefs: Type.Array(Type.String()),
        codePointers: Type.Array(Type.String()),
        classification: ClassificationSchema,
        estimate: NullableText,
        agentSessionId: NullableText,
        parentEpicKey: NullableText,
        ticketSite: NullableText,
      },
      { additionalProperties: false },
    ),
    spec: Type.Union([TicketSpec, Type.Null()]),
  },
  { additionalProperties: false },
);

type DraftEnvelope = {
  readonly context: {
    readonly intent: string | null;
    readonly links: readonly string[];
    readonly unitRefs: readonly string[];
    readonly codePointers: readonly string[];
    readonly classification: StoredTicketDraft['classification'];
    readonly estimate: string | null;
    readonly agentSessionId: string | null;
    readonly parentEpicKey: string | null;
    readonly ticketSite: string | null;
  };
  readonly spec: StoredTicketDraft['spec'];
};

function envelopeJson(envelope: DraftEnvelope): Result<TicketDraftTable['spec']> {
  return jsonbOf<TicketDraftTable['spec']>(envelope);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function draftOf(row: Selectable<TicketDraftTable>): StoredTicketDraft {
  const decoded = decodeStored(DraftEnvelopeSchema, row.spec, 'ticket draft');
  if (!decoded.ok) {
    throwFailure('schema_mismatch', decoded.error.message);
  }
  const { context, spec } = decoded.value as unknown as DraftEnvelope;
  let validation: StoredTicketDraft['validation'] = null;
  if (row.validation !== null) {
    if (!Value.Check(TicketValidationResponse, row.validation)) {
      throwFailure('schema_mismatch', 'stored ticket validation does not match its schema');
    }
    validation = row.validation;
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    flavourKey: row.flavour_key,
    flavourVersion: row.flavour_version,
    parentDraftId: row.parent_draft_id,
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    spec,
    bodyMd: row.body_md,
    providerBody: isRecord(row.provider_body) ? row.provider_body : null,
    validation,
    intent: context.intent,
    links: context.links,
    unitRefs: context.unitRefs,
    codePointers: context.codePointers,
    classification: spec === null ? context.classification : spec.classification,
    estimate: context.estimate,
    agentSessionId: context.agentSessionId,
    parentEpicKey: context.parentEpicKey,
    ticketSite: context.ticketSite,
  };
}

function guarded<T>(read: () => T): Result<T> {
  try {
    return ok(read());
  } catch (error) {
    return errOf(error);
  }
}

/** Kysely implementation of {@link TicketDraftRepository}; wire it with the app pool. */
export class PgTicketDraftRepository implements TicketDraftRepository {
  async create(tx: Tx, row: CreateTicketDraftRow): Promise<Result<StoredTicketDraft, AppError>> {
    const envelope = envelopeJson({
      context: {
        intent: row.intent,
        links: row.links,
        unitRefs: row.unitRefs,
        codePointers: row.codePointers,
        classification: row.classification,
        estimate: null,
        agentSessionId: row.agentSessionId,
        parentEpicKey: row.parentEpicKey,
        ticketSite: row.ticketSite,
      },
      spec: null,
    });
    if (!envelope.ok) {
      return err(envelope.error);
    }
    const values: Insertable<TicketDraftTable> = {
      id: row.id,
      workspace_id: row.workspaceId,
      flavour_key: row.flavourKey,
      flavour_version: row.flavourVersion,
      parent_draft_id: row.parentDraftId,
      created_by: row.createdBy,
      spec: envelope.value,
    };
    try {
      const inserted = await txOf(tx)
        .insertInto('public.ticket_draft')
        .values(values)
        .returningAll()
        .executeTakeFirstOrThrow();
      return guarded(() => draftOf(inserted));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StoredTicketDraft | null, AppError>> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.ticket_draft')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', id)
        .executeTakeFirst();
      return guarded(() => (row === undefined ? null : draftOf(row)));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Lists drafts oldest first; the page size defaults to 50 and is capped at 200. */
  async list(
    tx: Tx,
    workspaceId: string,
    page: TicketDraftListPage,
  ): Promise<Result<readonly StoredTicketDraft[], AppError>> {
    const result = await this.listPage(tx, workspaceId, page);
    return result.ok ? ok(result.value.items) : result;
  }

  /** Same listing as {@link list}, with the cursor of the next page. */
  async listPage(
    tx: Tx,
    workspaceId: string,
    page: TicketDraftListPage,
  ): Promise<Result<Page<StoredTicketDraft>, AppError>> {
    const limit = clampLimit(page.limit);
    const position = decodePageCursor(page.cursor);
    if (!position.ok) {
      return position;
    }
    let after: { readonly at: string; readonly id: string } | null = null;
    if (position.value !== null) {
      const at = cursorText(position.value, 'at');
      const id = cursorText(position.value, 'id');
      if (!at.ok) {
        return at;
      }
      if (!id.ok) {
        return id;
      }
      after = { at: at.value, id: id.value };
    }
    try {
      let query = txOf(tx)
        .selectFrom('public.ticket_draft')
        .selectAll()
        .where('workspace_id', '=', workspaceId);
      if (page.parentDraftId === null) {
        query = query.where('parent_draft_id', 'is', null);
      } else if (page.parentDraftId !== undefined) {
        query = query.where('parent_draft_id', '=', page.parentDraftId);
      }
      if (after !== null) {
        query = query.where(
          sql<boolean>`(date_trunc('milliseconds', created_at), id) > (${after.at}::timestamptz, ${after.id}::uuid)`,
        );
      }
      const rows = await query
        .orderBy(sql`date_trunc('milliseconds', created_at)`, 'asc')
        .orderBy('id', 'asc')
        .limit(limit + 1)
        .execute();
      return guarded(() =>
        pageOf(rows, limit, draftOf, (row) => ({ at: isoOf(row.created_at), id: row.id })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Applies a patch under a row lock. A patch that changes the status only applies while the
   * stored status is the one just read, and a published or abandoned draft keeps its status.
   */
  async update(
    tx: Tx,
    workspaceId: string,
    id: string,
    patch: TicketDraftPatch,
  ): Promise<Result<StoredTicketDraft, AppError>> {
    try {
      const trx = txOf(tx);
      const current = await trx
        .selectFrom('public.ticket_draft')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      const stored = draftOf(current);
      if (
        patch.status !== undefined &&
        patch.status !== stored.status &&
        TERMINAL_DRAFT_STATUSES.has(stored.status)
      ) {
        return err(appError('conflict', `a ${stored.status} draft cannot change status`));
      }
      const nextSpec = patch.spec === undefined ? stored.spec : patch.spec;
      const envelope = envelopeJson({
        context: {
          intent: stored.intent,
          links: stored.links,
          unitRefs: stored.unitRefs,
          codePointers: stored.codePointers,
          classification: nextSpec === null ? stored.classification : nextSpec.classification,
          estimate: patch.estimate === undefined ? stored.estimate : patch.estimate,
          agentSessionId: stored.agentSessionId,
          parentEpicKey: stored.parentEpicKey,
          ticketSite: stored.ticketSite,
        },
        spec: nextSpec,
      });
      if (!envelope.ok) {
        return err(envelope.error);
      }
      const set: Updateable<TicketDraftTable> = {
        spec: envelope.value,
        updated_at: new Date(),
      };
      if (patch.spec !== undefined) {
        set.spec_version = current.spec_version + 1;
      }
      if (patch.status !== undefined) {
        set.status = patch.status;
      }
      if (patch.bodyMd !== undefined) {
        set.body_md = patch.bodyMd;
      }
      if (patch.validation !== undefined) {
        const validation =
          patch.validation === null
            ? { ok: true as const, value: null }
            : jsonbOf<NonNullable<TicketDraftTable['validation']>>(patch.validation);
        if (!validation.ok) {
          return err(validation.error);
        }
        set.validation = validation.value;
      }
      if (patch.providerBody !== undefined) {
        const body =
          patch.providerBody === null
            ? { ok: true as const, value: null }
            : jsonbOf<NonNullable<TicketDraftTable['provider_body']>>(patch.providerBody);
        if (!body.ok) {
          return err(body.error);
        }
        set.provider_body = body.value;
      }
      const updated = await trx
        .updateTable('public.ticket_draft')
        .set(set)
        .where('id', '=', id)
        .where('workspace_id', '=', workspaceId)
        .where('status', '=', stored.status)
        .returningAll()
        .executeTakeFirst();
      if (updated === undefined) {
        return err(appError('conflict', 'ticket draft status changed concurrently'));
      }
      return guarded(() => draftOf(updated));
    } catch (error) {
      return errOf(error);
    }
  }

  async listChildren(
    tx: Tx,
    workspaceId: string,
    parentDraftId: string,
  ): Promise<Result<readonly StoredTicketDraft[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.ticket_draft')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('parent_draft_id', '=', parentDraftId)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return guarded(() => rows.map(draftOf));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Links a draft to the key a provider returned. The provider is the one named by the draft's
   * spec target; saving the same key again for the same draft only refreshes the spec version.
   */
  async saveTicketLink(
    tx: Tx,
    workspaceId: string,
    draftId: string,
    issueKey: string,
    specVersion: number,
  ): Promise<Result<void, AppError>> {
    try {
      const trx = txOf(tx);
      const draft = await trx
        .selectFrom('public.ticket_draft')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', draftId)
        .executeTakeFirst();
      if (draft === undefined) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      const stored = draftOf(draft);
      if (stored.spec === null) {
        return err(appError('precondition_failed', 'a draft needs a spec before it is linked'));
      }
      const values: Insertable<TicketLinkTable> = {
        draft_id: draftId,
        provider: stored.spec.target.provider,
        external_key: issueKey,
        spec_version: specVersion,
        last_synced_at: new Date(),
      };
      const existing = await trx
        .selectFrom('public.ticket_link')
        .select(['id', 'provider', 'external_key'])
        .where('draft_id', '=', draftId)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        await trx.insertInto('public.ticket_link').values(values).execute();
        return ok(undefined);
      }
      if (existing.provider !== values.provider || existing.external_key !== issueKey) {
        return err(appError('conflict', 'ticket draft is already linked to another ticket'));
      }
      await trx
        .updateTable('public.ticket_link')
        .set({ spec_version: specVersion, last_synced_at: new Date(), updated_at: new Date() })
        .where('id', '=', existing.id)
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error, LINK_RULES);
    }
  }

  async getTicketLink(
    tx: Tx,
    workspaceId: string,
    draftId: string,
  ): Promise<Result<{ readonly issueKey: string } | null, AppError>> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.ticket_link as link')
        .innerJoin('public.ticket_draft as draft', 'draft.id', 'link.draft_id')
        .select('link.external_key')
        .where('draft.workspace_id', '=', workspaceId)
        .where('link.draft_id', '=', draftId)
        .executeTakeFirst();
      return ok(row === undefined ? null : { issueKey: row.external_key });
    } catch (error) {
      return errOf(error, LINK_RULES);
    }
  }
}

/**
 * Cached field maps for one provider. A missing entry reads as `null`; nothing is synthesised.
 * The lookup port has no transaction, so it runs on the handle it was constructed with.
 */
export class PgTicketFieldMapRepository implements FieldMapLookup {
  private readonly db: Kysely<Database>;
  private readonly provider: TicketProviderId;

  constructor(db: Kysely<Database>, provider: TicketProviderId) {
    this.db = db;
    this.provider = provider;
  }

  async get(container: string, kind: string): Promise<Result<TicketFieldMap | null, AppError>> {
    try {
      const row = await this.db
        .selectFrom('work.ticket_field_map')
        .selectAll()
        .where('provider', '=', this.provider)
        .where('container', '=', container)
        .where('kind', '=', kind)
        .executeTakeFirst();
      if (row === undefined) {
        return ok(null);
      }
      const map = {
        provider: row.provider,
        container: row.container,
        kind: row.kind,
        fields: row.fields,
        fetchedAt: isoOf(row.fetched_at),
      };
      return decodeStored(TicketFieldMapSchema, map, 'ticket field map');
    } catch (error) {
      return errOf(error);
    }
  }

  /** Replaces the cached map for its provider, container and kind. */
  async upsert(tx: Tx, map: TicketFieldMap): Promise<Result<void, AppError>> {
    const fields = jsonbOf<WorkTicketIssueTable['provider_meta']>(map.fields);
    if (!fields.ok) {
      return err(fields.error);
    }
    try {
      await txOf(tx)
        .insertInto('work.ticket_field_map')
        .values({
          provider: map.provider,
          container: map.container,
          kind: map.kind,
          fields: fields.value,
          fetched_at: map.fetchedAt,
        })
        .onConflict((conflict) =>
          conflict.columns(['provider', 'container', 'kind']).doUpdateSet({
            fields: fields.value,
            fetched_at: map.fetchedAt,
            updated_at: new Date(),
          }),
        )
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

export type TicketIssueSearch = {
  readonly statusCategory?: TicketStatusCategory;
  readonly parentKey?: string;
  readonly text?: string;
};

export type TicketIssuePage = {
  readonly cursor?: string;
  readonly limit?: number;
};

function issueOf(row: Selectable<WorkTicketIssueTable>): TicketIssue {
  const meta = isRecord(row.provider_meta) ? row.provider_meta : {};
  return {
    provider: row.provider,
    externalId: row.external_id,
    externalKey: row.external_key,
    url: row.url,
    kind: row.kind,
    title: row.title,
    statusCategory: row.status_category,
    providerStatus: row.provider_status ?? '',
    parentKey: row.parent_key,
    labels: row.labels,
    assignee: null,
    iteration: null,
    renderedBodyMd: row.rendered_body_md,
    updatedAt: isoOf(row.updated_at_external ?? row.synced_at),
    providerMeta: meta,
  };
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Per-project cache of provider issues. It stores rendered Markdown only, no assignee and no
 * iteration; both read back as `null`. A write never replaces a row synced more recently.
 */
export class PgTicketIssueCacheRepository {
  /** Upserts issues and returns how many rows were inserted or refreshed. */
  async upsertMany(
    tx: Tx,
    projectId: string,
    provider: TicketProviderId,
    issues: readonly TicketIssue[],
    syncedAt: Iso8601,
  ): Promise<Result<number, AppError>> {
    const latest = new Map<string, TicketIssue>();
    for (const issue of issues) {
      if (issue.provider !== provider) {
        return err(appError('validation_failed', 'every cached issue must use the given provider'));
      }
      latest.set(issue.externalKey, issue);
    }
    if (latest.size === 0) {
      return ok(0);
    }
    const values: Insertable<WorkTicketIssueTable>[] = [];
    for (const issue of latest.values()) {
      const meta = jsonbOf<WorkTicketIssueTable['provider_meta']>(issue.providerMeta);
      if (!meta.ok) {
        return err(meta.error);
      }
      values.push({
        project_id: projectId,
        provider,
        external_id: issue.externalId,
        external_key: issue.externalKey,
        url: issue.url,
        kind: issue.kind,
        title: issue.title,
        status_category: issue.statusCategory,
        provider_status: issue.providerStatus,
        parent_key: issue.parentKey,
        labels: [...issue.labels],
        rendered_body_md: issue.renderedBodyMd,
        provider_meta: meta.value,
        updated_at_external: issue.updatedAt,
        synced_at: syncedAt,
      });
    }
    try {
      const written = await txOf(tx)
        .insertInto('work.ticket_issue')
        .values(values)
        .onConflict((conflict) =>
          conflict
            .columns(['project_id', 'provider', 'external_key'])
            .doUpdateSet((eb) => ({
              external_id: eb.ref('excluded.external_id'),
              url: eb.ref('excluded.url'),
              kind: eb.ref('excluded.kind'),
              title: eb.ref('excluded.title'),
              status_category: eb.ref('excluded.status_category'),
              provider_status: eb.ref('excluded.provider_status'),
              parent_key: eb.ref('excluded.parent_key'),
              labels: eb.ref('excluded.labels'),
              rendered_body_md: eb.ref('excluded.rendered_body_md'),
              provider_meta: eb.ref('excluded.provider_meta'),
              updated_at_external: eb.ref('excluded.updated_at_external'),
              synced_at: eb.ref('excluded.synced_at'),
            }))
            .where(sql<boolean>`work.ticket_issue.synced_at < excluded.synced_at`),
        )
        .returning('id')
        .execute();
      return ok(written.length);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Searches one project's cache in key order; the text matches title and body, case blind. */
  async search(
    tx: Tx,
    projectId: string,
    query: TicketIssueSearch,
    page: TicketIssuePage,
  ): Promise<Result<Page<TicketIssue>, AppError>> {
    const limit = clampLimit(page.limit);
    const position = decodePageCursor(page.cursor);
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
      let select = txOf(tx)
        .selectFrom('work.ticket_issue')
        .selectAll()
        .where('project_id', '=', projectId);
      if (query.statusCategory !== undefined) {
        select = select.where('status_category', '=', query.statusCategory);
      }
      if (query.parentKey !== undefined) {
        select = select.where('parent_key', '=', query.parentKey);
      }
      if (query.text !== undefined && query.text.length > 0) {
        const pattern = `%${escapeLike(query.text)}%`;
        select = select.where((eb) =>
          eb.or([eb('title', 'ilike', pattern), eb('rendered_body_md', 'ilike', pattern)]),
        );
      }
      if (afterKey !== null) {
        select = select.where('external_key', '>', afterKey);
      }
      const rows = await select
        .orderBy('external_key', 'asc')
        .limit(limit + 1)
        .execute();
      return ok(pageOf(rows, limit, issueOf, (row) => ({ key: row.external_key })));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(
    tx: Tx,
    projectId: string,
    provider: TicketProviderId,
    externalKey: string,
  ): Promise<Result<TicketIssue | null, AppError>> {
    try {
      const row = await txOf(tx)
        .selectFrom('work.ticket_issue')
        .selectAll()
        .where('project_id', '=', projectId)
        .where('provider', '=', provider)
        .where('external_key', '=', externalKey)
        .executeTakeFirst();
      return ok(row === undefined ? null : issueOf(row));
    } catch (error) {
      return errOf(error);
    }
  }
}

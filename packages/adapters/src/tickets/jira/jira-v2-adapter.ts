// SPDX-License-Identifier: Apache-2.0
// Jira implementation of the ticket provider port, the board lookup and the field map lookup.
// Writes are gated by the ticket write toggle and an approval receipt bound to the exact
// payload, check the revision they were planned against and are never replayed blindly.

import type {
  FieldMapLookup,
  TicketBoardLookupPort,
  TicketCommentPage,
  TicketFieldMapPort,
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import {
  appError,
  err,
  hashPayload,
  isPayloadHash,
  ok,
  toIso,
  type Clock,
  type Result,
} from '@ambrosio/kernel';
import type {
  CanonicalTicketQuery,
  TicketBoardSummary,
  TicketComment,
  TicketDraft,
  TicketFieldDescriptor,
  TicketFieldMap,
  TicketIssue,
  TicketIteration,
  TicketPatch,
  TicketStatusCategory,
  TicketTransition,
  ToggleKey,
} from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';

import { adfToMarkdown } from './adf/adf-to-markdown';
import { markdownToAdf } from './adf/markdown-to-adf';
import type { JiraHttpClient } from './http';
import {
  compileJql,
  JIRA_ISSUE_KEY_PATTERN,
  JIRA_PROJECT_KEY_PATTERN,
  parseBoardFilterJql,
  quoteJql,
  type JiraBoardCondition,
  type JiraStatusMap,
} from './jql-compiler';

export const JIRA_PROVIDER_ID = 'jira';
export const JIRA_IDEMPOTENCY_PROPERTY = 'ambrosio.idempotency';

const WRITES_TOGGLE: ToggleKey = 'tickets.writes.enabled';
const ISSUE_FIELDS = [
  'summary',
  'description',
  'issuetype',
  'status',
  'resolution',
  'labels',
  'parent',
  'assignee',
  'updated',
].join(',');
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_FIELD_MAP_TTL_MS = 10 * 60_000;
const NUMERIC_ID = /^\d{1,18}$/;
const BASE_REV_FIELD = 'baseRev';

const IssueSchema = Type.Object(
  {
    id: Type.String(),
    key: Type.String(),
    fields: Type.Object(
      {
        summary: Type.String(),
        description: Type.Optional(Type.Unknown()),
        issuetype: Type.Object({ name: Type.String() }, { additionalProperties: true }),
        status: Type.Object(
          {
            name: Type.String(),
            statusCategory: Type.Object({ key: Type.String() }, { additionalProperties: true }),
          },
          { additionalProperties: true },
        ),
        resolution: Type.Optional(
          Type.Union([
            Type.Object({ name: Type.String() }, { additionalProperties: true }),
            Type.Null(),
          ]),
        ),
        labels: Type.Optional(Type.Array(Type.String())),
        parent: Type.Optional(
          Type.Union([
            Type.Object({ key: Type.String() }, { additionalProperties: true }),
            Type.Null(),
          ]),
        ),
        assignee: Type.Optional(
          Type.Union([
            Type.Object({ displayName: Type.String() }, { additionalProperties: true }),
            Type.Null(),
          ]),
        ),
        updated: Type.String(),
      },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);
type JiraIssue = Static<typeof IssueSchema>;

const SearchSchema = Type.Object(
  {
    issues: Type.Array(IssueSchema),
    nextPageToken: Type.Optional(Type.String()),
    isLast: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: true },
);
const KeySearchSchema = Type.Object(
  { issues: Type.Array(Type.Object({ key: Type.String() }, { additionalProperties: true })) },
  { additionalProperties: true },
);
const ScanSearchSchema = Type.Object(
  {
    issues: Type.Array(
      Type.Object(
        {
          key: Type.String(),
          fields: Type.Object({ summary: Type.String() }, { additionalProperties: true }),
        },
        { additionalProperties: true },
      ),
    ),
    nextPageToken: Type.Optional(Type.String()),
    isLast: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: true },
);
const CommentSchema = Type.Object(
  {
    id: Type.String(),
    author: Type.Optional(
      Type.Union([
        Type.Object({ displayName: Type.Optional(Type.String()) }, { additionalProperties: true }),
        Type.Null(),
      ]),
    ),
    created: Type.String(),
    body: Type.Optional(Type.Unknown()),
    properties: Type.Optional(
      Type.Array(
        Type.Object(
          { key: Type.String(), value: Type.Optional(Type.Unknown()) },
          { additionalProperties: true },
        ),
      ),
    ),
  },
  { additionalProperties: true },
);
type JiraComment = Static<typeof CommentSchema>;
const CreatedSchema = Type.Object(
  { id: Type.String(), key: Type.String() },
  { additionalProperties: true },
);
const SprintRefSchema = Type.Object(
  {
    fields: Type.Object(
      {
        sprint: Type.Optional(
          Type.Union([
            Type.Object(
              { id: Type.Number(), name: Type.String(), state: Type.String() },
              { additionalProperties: true },
            ),
            Type.Null(),
          ]),
        ),
      },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);
const BoardSchema = Type.Object(
  {
    id: Type.Number(),
    name: Type.String(),
    type: Type.String(),
    location: Type.Optional(
      Type.Object({ projectKey: Type.Optional(Type.String()) }, { additionalProperties: true }),
    ),
  },
  { additionalProperties: true },
);
type JiraBoard = Static<typeof BoardSchema>;
const BoardConfigSchema = Type.Object(
  {
    type: Type.String(),
    filter: Type.Object({ id: Type.String() }, { additionalProperties: true }),
  },
  { additionalProperties: true },
);
const FilterSchema = Type.Object({ jql: Type.String() }, { additionalProperties: true });
const SprintSchema = Type.Object(
  { id: Type.Number(), name: Type.String(), state: Type.String() },
  { additionalProperties: true },
);
const TransitionsSchema = Type.Object(
  {
    transitions: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          name: Type.String(),
          to: Type.Object(
            {
              name: Type.String(),
              statusCategory: Type.Object({ key: Type.String() }, { additionalProperties: true }),
            },
            { additionalProperties: true },
          ),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);
const IssueTypeSchema = Type.Object(
  { id: Type.String(), name: Type.String() },
  { additionalProperties: true },
);
const CreateMetaFieldSchema = Type.Object(
  {
    fieldId: Type.String(),
    name: Type.String(),
    required: Type.Boolean(),
    schema: Type.Optional(
      Type.Object({ type: Type.Optional(Type.String()) }, { additionalProperties: true }),
    ),
    allowedValues: Type.Optional(Type.Array(Type.Unknown())),
  },
  { additionalProperties: true },
);

export type JiraTicketProviderDeps = {
  readonly http: JiraHttpClient;
  readonly statusMap: JiraStatusMap;
  readonly clock: Clock;
  readonly toggles: { isOn(key: ToggleKey): boolean };
  readonly fieldMapTtlMs?: number;
};

/** Where to look for an earlier write: a comment's issue, or the project and title of an issue. */
export type IdempotencyScope =
  | { readonly issueKey: string }
  | { readonly container: string; readonly title: string; readonly since: string };

export type IdempotencyMatch =
  | { readonly kind: 'issue'; readonly issue: TicketIssue }
  | { readonly kind: 'comment'; readonly comment: TicketComment };

/**
 * Maps Jira's status category, status name and resolution to the neutral category. A configured
 * canceled resolution wins over `done`, and a configured review status wins over `in progress`.
 */
export function mapStatusCategory(
  categoryKey: string,
  statusName: string,
  resolutionName: string | null,
  map: JiraStatusMap,
): TicketStatusCategory {
  const lower = (value: string): string => value.trim().toLowerCase();
  if (
    categoryKey === 'done' &&
    resolutionName !== null &&
    map.canceledResolutions.some((name) => lower(name) === lower(resolutionName))
  ) {
    return 'canceled';
  }
  if (map.reviewStatuses.some((name) => lower(name) === lower(statusName))) {
    return 'review';
  }
  switch (categoryKey) {
    case 'indeterminate':
      return 'in_progress';
    case 'done':
      return 'done';
    case 'new':
    default:
      return 'todo';
  }
}

function revisionText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

const MARKER_PREFIX = 'ambrosio:idempotency=';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Appends the idempotency marker as the last paragraph of an ADF document. */
function withIdempotencyMarker(doc: unknown, key: string): unknown {
  if (!isRecord(doc) || !Array.isArray(doc['content'])) {
    return doc;
  }
  return {
    ...doc,
    content: [
      ...(doc['content'] as unknown[]),
      { type: 'paragraph', content: [{ type: 'text', text: `${MARKER_PREFIX}${key}` }] },
    ],
  };
}

function markerOf(node: unknown): string | null {
  if (!isRecord(node) || node['type'] !== 'paragraph' || !Array.isArray(node['content'])) {
    return null;
  }
  const parts = node['content'] as unknown[];
  const only = parts[0];
  if (parts.length !== 1 || !isRecord(only) || typeof only['text'] !== 'string') {
    return null;
  }
  return only['text'].startsWith(MARKER_PREFIX) ? only['text'].slice(MARKER_PREFIX.length) : null;
}

/** Splits a trailing idempotency marker off an ADF body. */
function splitMarker(body: unknown): { readonly body: unknown; readonly key: string | null } {
  if (!isRecord(body) || !Array.isArray(body['content'])) {
    return { body, key: null };
  }
  const content = body['content'] as unknown[];
  const key = markerOf(content[content.length - 1]);
  return key === null
    ? { body, key: null }
    : { body: { ...body, content: content.slice(0, -1) }, key };
}

function toIsoTimestamp(raw: string): Result<string> {
  const normalised = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const date = new Date(normalised);
  if (Number.isNaN(date.getTime())) {
    return err(appError('schema_mismatch', 'Jira returned an unreadable timestamp'));
  }
  return ok(toIso(date));
}

function descriptionMarkdown(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return adfToMarkdown(value);
}

function boardKind(type: string): TicketBoardSummary['kind'] {
  if (type === 'scrum') {
    return 'scrum';
  }
  if (type === 'kanban') {
    return 'kanban';
  }
  return 'list';
}

function sprintState(state: string): TicketIteration['state'] | null {
  const lowered = state.toLowerCase();
  return lowered === 'active' || lowered === 'future' || lowered === 'closed' ? lowered : null;
}

function allowedValueLabel(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const name of ['name', 'value', 'id']) {
      const candidate = record[name];
      if (typeof candidate === 'string') {
        return candidate;
      }
    }
  }
  return null;
}

type ReadIssue = { readonly issue: TicketIssue; readonly rawUpdated: string };

export class JiraTicketProvider
  implements TicketProviderPort, TicketBoardLookupPort, TicketFieldMapPort, FieldMapLookup
{
  readonly provider = JIRA_PROVIDER_ID;
  private readonly deps: JiraTicketProviderDeps;
  private readonly fieldMaps = new Map<
    string,
    { readonly at: number; readonly map: TicketFieldMap }
  >();

  constructor(deps: JiraTicketProviderDeps) {
    this.deps = deps;
  }

  async getIssue(key: string): Promise<Result<TicketIssue | null>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const read = await this.readIssue(key);
    if (!read.ok) {
      return read.error.code === 'not_found' ? ok(null) : read;
    }
    return ok(read.value.issue);
  }

  async searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    const jql = compileJql(query, this.deps.statusMap);
    if (!jql.ok) {
      return jql;
    }
    const cursor = query.cursor;
    const response = await this.deps.http.sendJson(
      'POST',
      '/rest/api/3/search/jql',
      {
        jql: jql.value,
        maxResults: query.limit ?? DEFAULT_PAGE_SIZE,
        fields: ISSUE_FIELDS.split(','),
        ...(cursor === undefined ? {} : { nextPageToken: cursor }),
      },
      SearchSchema,
      { readOnly: true },
    );
    if (!response.ok) {
      return response;
    }
    const issues: TicketIssue[] = [];
    for (const raw of response.value.issues) {
      const mapped = this.mapIssue(raw, null);
      if (!mapped.ok) {
        return mapped;
      }
      issues.push(mapped.value.issue);
    }
    const next = response.value.isLast === true ? null : (response.value.nextPageToken ?? null);
    return ok({ issues, nextCursor: next, truncated: false });
  }

  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    return this.searchIssues({ parentKey, ...(cursor === null ? {} : { cursor }) });
  }

  async listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const startAt = cursor === null ? 0 : Number(cursor);
    if (!Number.isInteger(startAt) || startAt < 0) {
      return err(appError('validation_failed', 'the comment cursor is not valid'));
    }
    const response = await this.deps.http.getJson(
      `/rest/api/3/issue/${key}/comment`,
      Type.Object(
        {
          comments: Type.Array(CommentSchema),
          total: Type.Optional(Type.Integer()),
        },
        { additionalProperties: true },
      ),
      { startAt, maxResults: DEFAULT_PAGE_SIZE },
    );
    if (!response.ok) {
      return response;
    }
    const comments: TicketComment[] = [];
    for (const raw of response.value.comments) {
      const mapped = this.mapComment(key, raw);
      if (!mapped.ok) {
        return mapped;
      }
      comments.push(mapped.value);
    }
    const reached = startAt + response.value.comments.length;
    const total = response.value.total ?? reached;
    return ok({
      comments,
      nextCursor: response.value.comments.length > 0 && reached < total ? String(reached) : null,
    });
  }

  async createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    const guarded = this.guardWrite(write, hashPayload(draft));
    if (!guarded.ok) {
      return guarded;
    }
    if (!JIRA_PROJECT_KEY_PATTERN.test(draft.container)) {
      return err(appError('validation_failed', 'not a valid project key'));
    }
    const fields: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(draft.fields)) {
      if (id !== 'summary' && id !== 'description') {
        fields[id] = value;
      }
    }
    fields['project'] = { key: draft.container };
    fields['issuetype'] = NUMERIC_ID.test(draft.kind) ? { id: draft.kind } : { name: draft.kind };
    fields['summary'] = draft.title;
    if (draft.bodyMd.trim() !== '') {
      const body = markdownToAdf(draft.bodyMd);
      if (!body.ok) {
        return body;
      }
      fields['description'] = body.value;
    }
    fields['labels'] = [...draft.labels];
    if (draft.parentKey !== undefined) {
      if (!JIRA_ISSUE_KEY_PATTERN.test(draft.parentKey)) {
        return err(
          appError('validation_failed', 'not a valid issue key', { key: draft.parentKey }),
        );
      }
      fields['parent'] = { key: draft.parentKey };
    }
    const created = await this.deps.http.sendJson(
      'POST',
      '/rest/api/3/issue',
      {
        fields,
        properties: [{ key: JIRA_IDEMPOTENCY_PROPERTY, value: { key: write.idempotencyKey } }],
      },
      CreatedSchema,
    );
    if (!created.ok) {
      return created;
    }
    const read = await this.readIssue(created.value.key);
    if (read.ok) {
      return ok(read.value.issue);
    }
    return ok(this.issueFromDraft(created.value, draft));
  }

  async updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const { [BASE_REV_FIELD]: baseRev, ...planned } = patch.fields ?? {};
    const bodyOnly =
      patch.bodyMd !== undefined &&
      patch.title === undefined &&
      patch.labels === undefined &&
      patch.placement === undefined &&
      Object.keys(planned).length === 0;
    const payload = bodyOnly
      ? { kind: 'update', provider: JIRA_PROVIDER_ID, externalKey: key, bodyMd: patch.bodyMd }
      : {
          kind: 'update',
          provider: JIRA_PROVIDER_ID,
          externalKey: key,
          patch: {
            ...(patch.title === undefined ? {} : { title: patch.title }),
            ...(patch.bodyMd === undefined ? {} : { bodyMd: patch.bodyMd }),
            ...(patch.labels === undefined ? {} : { labels: patch.labels }),
            ...(Object.keys(planned).length === 0 ? {} : { fields: planned }),
            ...(patch.placement === undefined ? {} : { placement: patch.placement }),
          },
        };
    const guarded = this.guardWrite(write, hashPayload(payload));
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(baseRev) === '') {
      return err(
        appError('validation_failed', 'an update needs the base revision it was planned against', {
          key,
        }),
      );
    }
    const current = await this.readIssue(key);
    if (!current.ok) {
      return current;
    }
    const moved = this.checkBaseRevision(key, baseRev, current.value);
    if (!moved.ok) {
      return moved;
    }

    const fields: Record<string, unknown> = { ...planned };
    if (patch.title !== undefined) {
      fields['summary'] = patch.title;
    }
    if (patch.bodyMd !== undefined) {
      const body = markdownToAdf(patch.bodyMd);
      if (!body.ok) {
        return body;
      }
      fields['description'] = body.value;
    }
    if (patch.labels !== undefined) {
      fields['labels'] = [...patch.labels];
    }
    if (Object.keys(fields).length > 0) {
      const sent = await this.deps.http.sendNoContent('PUT', `/rest/api/3/issue/${key}`, {
        fields,
      });
      if (!sent.ok) {
        return sent;
      }
    }
    if (patch.placement !== undefined) {
      const placed =
        patch.placement.kind === 'iteration'
          ? await this.sendToSprint(patch.placement.iterationId, [key])
          : await this.sendToBacklog([key]);
      if (!placed.ok) {
        return placed;
      }
    }
    return this.readBack(key);
  }

  async transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const guarded = this.guardWrite(
      write,
      hashPayload({
        kind: 'transition',
        provider: JIRA_PROVIDER_ID,
        externalKey: key,
        toCategory: transition.toCategory,
        providerTransitionId: transition.providerTransitionId ?? null,
      }),
    );
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(transition.baseRev) === '') {
      return err(
        appError(
          'validation_failed',
          'a transition needs the base revision it was planned against',
          { key },
        ),
      );
    }
    const current = await this.readIssue(key);
    if (!current.ok) {
      return current;
    }
    const moved = this.checkBaseRevision(key, transition.baseRev, current.value);
    if (!moved.ok) {
      return moved;
    }
    if (
      transition.providerTransitionId === undefined &&
      current.value.issue.statusCategory === transition.toCategory
    ) {
      return ok(current.value.issue);
    }
    if (transition.providerTransitionId === undefined && transition.toCategory === 'canceled') {
      return err(
        appError(
          'validation_failed',
          'canceling needs an explicit transition id and the resolution to set',
          { key, toCategory: transition.toCategory },
        ),
      );
    }
    const available = await this.deps.http.getJson(
      `/rest/api/3/issue/${key}/transitions`,
      TransitionsSchema,
    );
    if (!available.ok) {
      return available;
    }
    const options = available.value.transitions;
    let chosen: string | null = null;
    if (transition.providerTransitionId !== undefined) {
      chosen = options.some((option) => option.id === transition.providerTransitionId)
        ? transition.providerTransitionId
        : null;
      if (chosen === null) {
        return err(
          appError('precondition_failed', 'the transition is not available for this issue', {
            key,
            transitionId: transition.providerTransitionId,
          }),
        );
      }
    } else {
      const candidates = options.filter(
        (option) =>
          mapStatusCategory(
            option.to.statusCategory.key,
            option.to.name,
            null,
            this.deps.statusMap,
          ) === transition.toCategory,
      );
      if (candidates.length === 0) {
        return err(
          appError('precondition_failed', 'no transition reaches the requested category', {
            key,
            toCategory: transition.toCategory,
          }),
        );
      }
      if (candidates.length > 1 || candidates[0] === undefined) {
        return err(
          appError('validation_failed', 'several transitions reach the category; name one', {
            key,
            toCategory: transition.toCategory,
            transitionIds: candidates.map((candidate) => candidate.id),
          }),
        );
      }
      chosen = candidates[0].id;
    }
    const sent = await this.deps.http.sendNoContent(
      'POST',
      `/rest/api/3/issue/${key}/transitions`,
      {
        transition: { id: chosen },
      },
    );
    if (!sent.ok) {
      return sent;
    }
    return this.readBack(key);
  }

  async postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const guarded = this.guardWrite(
      write,
      hashPayload({ kind: 'comment', provider: JIRA_PROVIDER_ID, externalKey: key, bodyMd }),
    );
    if (!guarded.ok) {
      return guarded;
    }
    const earlier = await this.findComment(write.idempotencyKey, key);
    if (!earlier.ok) {
      return earlier;
    }
    if (earlier.value !== null && earlier.value.kind === 'comment') {
      return ok(earlier.value.comment);
    }
    const body = markdownToAdf(bodyMd);
    if (!body.ok) {
      return body;
    }
    const created = await this.deps.http.sendJson(
      'POST',
      `/rest/api/3/issue/${key}/comment`,
      {
        body: withIdempotencyMarker(body.value, write.idempotencyKey),
        properties: [{ key: JIRA_IDEMPOTENCY_PROPERTY, value: { key: write.idempotencyKey } }],
      },
      CommentSchema,
    );
    if (!created.ok) {
      return created;
    }
    const mapped = this.mapComment(key, created.value);
    if (!mapped.ok) {
      return err(
        appError('unknown_outcome', 'the comment was created but its answer could not be read', {
          key,
          reason: 'unreadable_created_comment',
        }),
      );
    }
    return mapped;
  }

  /**
   * Looks for the result of an earlier write by its idempotency key. With `scope.issueKey` it
   * scans that issue's comments for the marker. Otherwise it searches issues by the entity
   * property; because Jira only indexes properties declared by an installed app, an empty answer
   * is never taken as "not written": the project is then scanned for issues created in the
   * recovery window with the planned title and each candidate's property is read back. Without
   * that scope an empty search fails closed instead of answering `null`.
   */
  async findByIdempotencyKey(
    key: string,
    scope?: IdempotencyScope,
  ): Promise<Result<IdempotencyMatch | null>> {
    if (key === '') {
      return err(appError('validation_failed', 'an idempotency key is required'));
    }
    if (scope !== undefined && 'issueKey' in scope) {
      return this.findComment(key, scope.issueKey);
    }
    const response = await this.deps.http.sendJson(
      'POST',
      '/rest/api/3/search/jql',
      {
        jql: `issue.property[${JIRA_IDEMPOTENCY_PROPERTY}].key = ${quoteJql(key)} ORDER BY key ASC`,
        maxResults: 1,
        fields: ['summary'],
      },
      KeySearchSchema,
      { readOnly: true },
    );
    if (!response.ok && response.error.code !== 'validation_failed') {
      return response;
    }
    const first = response.ok ? response.value.issues[0] : undefined;
    if (first !== undefined) {
      const read = await this.readIssue(first.key);
      return read.ok ? ok({ kind: 'issue', issue: read.value.issue }) : read;
    }
    if (scope === undefined) {
      return err(
        appError(
          'precondition_failed',
          'the property search found nothing and cannot prove the write is absent; give the project and title to scan',
        ),
      );
    }
    return this.scanForIssue(key, scope);
  }

  private async findComment(
    key: string,
    issueKey: string,
  ): Promise<Result<IdempotencyMatch | null>> {
    const valid = this.requireKey(issueKey);
    if (!valid.ok) {
      return valid;
    }
    const listed = await this.deps.http.collectOffsetPages(
      `/rest/api/3/issue/${issueKey}/comment`,
      'comments',
      CommentSchema,
      { expand: 'properties' },
    );
    if (!listed.ok) {
      return listed;
    }
    const found = listed.value.items.find((comment) => this.carriesKey(comment, key));
    if (found !== undefined) {
      const mapped = this.mapComment(issueKey, found);
      return mapped.ok ? ok({ kind: 'comment', comment: mapped.value }) : mapped;
    }
    if (listed.value.truncated) {
      return err(
        appError('unavailable', 'the comment listing was cut short before the marker was found', {
          issueKey,
        }),
      );
    }
    return ok(null);
  }

  private async scanForIssue(
    key: string,
    scope: { readonly container: string; readonly title: string; readonly since: string },
  ): Promise<Result<IdempotencyMatch | null>> {
    if (!JIRA_PROJECT_KEY_PATTERN.test(scope.container)) {
      return err(appError('validation_failed', 'not a valid project key'));
    }
    const since = new Date(scope.since);
    if (Number.isNaN(since.getTime())) {
      return err(appError('validation_failed', 'the recovery window start is not a timestamp'));
    }
    const day = toIso(new Date(since.getTime() - 86_400_000)).slice(0, 10);
    const jql = `project = ${scope.container} AND created >= ${quoteJql(day)} ORDER BY created DESC`;
    const candidates = await this.deps.http.collectPages<{
      readonly key: string;
      readonly summary: string;
    }>(async (cursor) => {
      const page = await this.deps.http.sendJson(
        'POST',
        '/rest/api/3/search/jql',
        {
          jql,
          maxResults: DEFAULT_PAGE_SIZE,
          fields: ['summary'],
          ...(cursor === null ? {} : { nextPageToken: cursor }),
        },
        ScanSearchSchema,
        { readOnly: true },
      );
      if (!page.ok) {
        return page;
      }
      return ok({
        items: page.value.issues.map((issue) => ({
          key: issue.key,
          summary: issue.fields.summary,
        })),
        next: page.value.isLast === true ? null : (page.value.nextPageToken ?? null),
      });
    });
    if (!candidates.ok) {
      return candidates;
    }
    for (const candidate of candidates.value.items) {
      if (candidate.summary !== scope.title) {
        continue;
      }
      const property = await this.deps.http.request({
        method: 'GET',
        path: `/rest/api/3/issue/${candidate.key}/properties/${JIRA_IDEMPOTENCY_PROPERTY}`,
      });
      if (!property.ok) {
        if (property.error.code === 'not_found') {
          continue;
        }
        return property;
      }
      const json = property.value.json;
      const value = isRecord(json) ? json['value'] : undefined;
      if (isRecord(value) && value['key'] === key) {
        const read = await this.readIssue(candidate.key);
        return read.ok ? ok({ kind: 'issue', issue: read.value.issue }) : read;
      }
    }
    if (candidates.value.truncated) {
      return err(
        appError('unavailable', 'the project scan was cut short before it covered the window', {
          container: scope.container,
        }),
      );
    }
    return ok(null);
  }

  async moveToIteration(
    iterationId: string,
    keys: readonly string[],
    write: TicketWriteContext,
  ): Promise<Result<void>> {
    const guarded = this.guardWrite(
      write,
      hashPayload({ kind: 'place', provider: JIRA_PROVIDER_ID, iterationId, keys: [...keys] }),
    );
    if (!guarded.ok) {
      return guarded;
    }
    return this.sendToSprint(iterationId, keys);
  }

  async moveToBacklog(keys: readonly string[], write: TicketWriteContext): Promise<Result<void>> {
    const guarded = this.guardWrite(
      write,
      hashPayload({ kind: 'place', provider: JIRA_PROVIDER_ID, backlog: true, keys: [...keys] }),
    );
    if (!guarded.ok) {
      return guarded;
    }
    return this.sendToBacklog(keys);
  }

  async listBoards(container: string): Promise<Result<readonly TicketBoardSummary[]>> {
    if (!JIRA_PROJECT_KEY_PATTERN.test(container)) {
      return err(appError('validation_failed', 'not a valid project key', { container }));
    }
    const boards = await this.deps.http.collectOffsetPages(
      '/rest/agile/1.0/board',
      'values',
      BoardSchema,
      { projectKeyOrId: container },
    );
    if (!boards.ok) {
      return boards;
    }
    return ok(boards.value.items.map((board) => this.mapBoard(board, container)));
  }

  async getBoard(boardId: string): Promise<Result<TicketBoardSummary>> {
    if (!NUMERIC_ID.test(boardId)) {
      return err(appError('validation_failed', 'not a board id', { boardId }));
    }
    const board = await this.deps.http.getJson(`/rest/agile/1.0/board/${boardId}`, BoardSchema);
    if (!board.ok) {
      return board;
    }
    return ok(this.mapBoard(board.value, null));
  }

  async boardFilter(boardId: string): Promise<
    Result<{
      readonly kind: TicketBoardSummary['kind'];
      readonly conditions: readonly JiraBoardCondition[];
    }>
  > {
    if (!NUMERIC_ID.test(boardId)) {
      return err(appError('validation_failed', 'not a board id', { boardId }));
    }
    const config = await this.deps.http.getJson(
      `/rest/agile/1.0/board/${boardId}/configuration`,
      BoardConfigSchema,
    );
    if (!config.ok) {
      return config;
    }
    if (!NUMERIC_ID.test(config.value.filter.id)) {
      return err(appError('schema_mismatch', 'the board filter id is not numeric'));
    }
    const filter = await this.deps.http.getJson(
      `/rest/api/3/filter/${config.value.filter.id}`,
      FilterSchema,
    );
    if (!filter.ok) {
      return filter;
    }
    return ok({
      kind: boardKind(config.value.type),
      conditions: parseBoardFilterJql(filter.value.jql),
    });
  }

  async listIterations(boardId: string): Promise<Result<readonly TicketIteration[]>> {
    const board = await this.getBoard(boardId);
    if (!board.ok) {
      return board;
    }
    if (board.value.kind !== 'scrum') {
      return ok([]);
    }
    const sprints = await this.deps.http.collectOffsetPages(
      `/rest/agile/1.0/board/${boardId}/sprint`,
      'values',
      SprintSchema,
      { state: 'active,future' },
    );
    if (!sprints.ok) {
      return sprints;
    }
    const iterations: TicketIteration[] = [];
    for (const sprint of sprints.value.items) {
      const state = sprintState(sprint.state);
      if (state !== null && state !== 'closed') {
        iterations.push({ id: String(sprint.id), name: sprint.name, state });
      }
    }
    return ok(iterations);
  }

  get(container: string, kind: string): Promise<Result<TicketFieldMap | null>> {
    return this.loadFieldMap(container, kind, true);
  }

  fieldMap(container: string, kind: string): Promise<Result<TicketFieldMap>> {
    return this.loadFieldMap(container, kind, false).then((result) => {
      if (!result.ok) {
        return result;
      }
      return result.value === null
        ? err(
            appError('not_found', 'no field map for this project and issue type', {
              container,
              kind,
            }),
          )
        : ok(result.value);
    });
  }

  private async loadFieldMap(
    container: string,
    kind: string,
    nullWhenMissing: boolean,
  ): Promise<Result<TicketFieldMap | null>> {
    if (!JIRA_PROJECT_KEY_PATTERN.test(container)) {
      return err(appError('validation_failed', 'not a valid project key', { container }));
    }
    const cacheKey = `${container}:${kind}`;
    const nowMs = this.deps.clock.now().getTime();
    const cached = this.fieldMaps.get(cacheKey);
    if (
      cached !== undefined &&
      nowMs - cached.at < (this.deps.fieldMapTtlMs ?? DEFAULT_FIELD_MAP_TTL_MS)
    ) {
      return ok(cached.map);
    }
    let typeId: string | null = NUMERIC_ID.test(kind) ? kind : null;
    if (typeId === null) {
      const types = await this.deps.http.collectOffsetPages(
        `/rest/api/3/issue/createmeta/${container}/issuetypes`,
        'issueTypes',
        IssueTypeSchema,
      );
      if (!types.ok) {
        return nullWhenMissing && types.error.code === 'not_found' ? ok(null) : types;
      }
      typeId =
        types.value.items.find((type) => type.name.toLowerCase() === kind.toLowerCase())?.id ??
        null;
      if (typeId === null) {
        if (types.value.truncated) {
          return err(
            appError('unavailable', 'the issue type listing was cut short', { container, kind }),
          );
        }
        return ok(null);
      }
    }
    const meta = await this.deps.http.collectOffsetPages(
      `/rest/api/3/issue/createmeta/${container}/issuetypes/${typeId}`,
      'fields',
      CreateMetaFieldSchema,
    );
    if (!meta.ok) {
      return nullWhenMissing && meta.error.code === 'not_found' ? ok(null) : meta;
    }
    if (meta.value.truncated) {
      return err(
        appError('unavailable', 'the field listing was cut short; the field map is incomplete', {
          container,
          kind,
        }),
      );
    }
    const fields: TicketFieldDescriptor[] = meta.value.items.map((field) => {
      const allowed = (field.allowedValues ?? [])
        .map(allowedValueLabel)
        .filter((label): label is string => label !== null);
      return {
        id: field.fieldId,
        name: field.name,
        required: field.required,
        schemaType:
          field.fieldId === 'summary'
            ? 'title'
            : field.fieldId === 'description'
              ? 'body'
              : (field.schema?.type ?? 'unknown'),
        ...(allowed.length > 0 ? { allowedValues: allowed } : {}),
      };
    });
    const map: TicketFieldMap = {
      provider: JIRA_PROVIDER_ID,
      container,
      kind,
      fields,
      fetchedAt: toIso(this.deps.clock.now()),
    };
    this.fieldMaps.set(cacheKey, { at: nowMs, map });
    return ok(map);
  }

  private requireKey(key: string): Result<string> {
    if (!JIRA_ISSUE_KEY_PATTERN.test(key)) {
      return err(appError('validation_failed', 'not a valid issue key', { key }));
    }
    return ok(key);
  }

  private guardWrite(write: TicketWriteContext, payloadHash: string): Result<void> {
    if (!this.deps.toggles.isOn(WRITES_TOGGLE)) {
      return err(
        appError('toggle_off', `toggle ${WRITES_TOGGLE} is off`, { toggle: WRITES_TOGGLE }),
      );
    }
    const { receipt } = write;
    if (receipt.approvalId === '' || !isPayloadHash(receipt.payloadHash)) {
      return err(appError('approval_invalid', 'a consumed approval receipt is required'));
    }
    if (write.idempotencyKey === '') {
      return err(appError('validation_failed', 'a write needs an idempotency key'));
    }
    if (receipt.payloadHash !== payloadHash) {
      return err(
        appError('approval_invalid', 'the approval does not cover this payload', {
          expected: payloadHash,
        }),
      );
    }
    return ok(undefined);
  }

  private async readIssue(key: string): Promise<Result<ReadIssue>> {
    const response = await this.deps.http.getJson(`/rest/api/3/issue/${key}`, IssueSchema, {
      fields: ISSUE_FIELDS,
    });
    if (!response.ok) {
      return response;
    }
    const iteration = await this.readIteration(key);
    return this.mapIssue(response.value, iteration);
  }

  private async readBack(key: string): Promise<Result<TicketIssue>> {
    const read = await this.readIssue(key);
    if (read.ok) {
      return ok(read.value.issue);
    }
    return err(
      appError('unknown_outcome', 'the write was sent but the issue could not be read back', {
        key,
        reason: 'read_back_failed',
      }),
    );
  }

  private async readIteration(key: string): Promise<TicketIteration | null> {
    const response = await this.deps.http.getJson(`/rest/agile/1.0/issue/${key}`, SprintRefSchema, {
      fields: 'sprint',
    });
    if (!response.ok) {
      return null;
    }
    const sprint = response.value.fields.sprint;
    if (sprint === undefined || sprint === null) {
      return null;
    }
    const state = sprintState(sprint.state);
    return state === null ? null : { id: String(sprint.id), name: sprint.name, state };
  }

  private mapIssue(raw: JiraIssue, iteration: TicketIteration | null): Result<ReadIssue> {
    const updated = toIsoTimestamp(raw.fields.updated);
    if (!updated.ok) {
      return updated;
    }
    const resolution = raw.fields.resolution?.name ?? null;
    return ok({
      rawUpdated: raw.fields.updated,
      issue: {
        provider: JIRA_PROVIDER_ID,
        externalId: raw.id,
        externalKey: raw.key,
        url: `${this.deps.http.siteUrl}/browse/${raw.key}`,
        kind: raw.fields.issuetype.name,
        title: raw.fields.summary,
        statusCategory: mapStatusCategory(
          raw.fields.status.statusCategory.key,
          raw.fields.status.name,
          resolution,
          this.deps.statusMap,
        ),
        providerStatus: raw.fields.status.name,
        parentKey: raw.fields.parent?.key ?? null,
        labels: [...(raw.fields.labels ?? [])],
        assignee: raw.fields.assignee?.displayName ?? null,
        iteration,
        renderedBodyMd: descriptionMarkdown(raw.fields.description),
        updatedAt: updated.value,
        providerMeta: { issueId: raw.id, updated: raw.fields.updated, resolution },
      },
    });
  }

  private issueFromDraft(created: Static<typeof CreatedSchema>, draft: TicketDraft): TicketIssue {
    return {
      provider: JIRA_PROVIDER_ID,
      externalId: created.id,
      externalKey: created.key,
      url: `${this.deps.http.siteUrl}/browse/${created.key}`,
      kind: draft.kind,
      title: draft.title,
      statusCategory: 'todo',
      providerStatus: '',
      parentKey: draft.parentKey ?? null,
      labels: [...draft.labels],
      assignee: null,
      iteration: null,
      renderedBodyMd: draft.bodyMd,
      updatedAt: toIso(this.deps.clock.now()),
      providerMeta: { issueId: created.id, readBack: false },
    };
  }

  private mapComment(key: string, raw: JiraComment): Result<TicketComment> {
    const created = toIsoTimestamp(raw.created);
    if (!created.ok) {
      return created;
    }
    return ok({
      provider: JIRA_PROVIDER_ID,
      externalId: raw.id,
      issueKey: key,
      author: raw.author?.displayName ?? null,
      createdAt: created.value,
      bodyMd: descriptionMarkdown(splitMarker(raw.body).body),
    });
  }

  private checkBaseRevision(key: string, baseRev: unknown, current: ReadIssue): Result<void> {
    const planned = revisionText(baseRev);
    if (planned === current.rawUpdated || planned === current.issue.updatedAt) {
      return ok(undefined);
    }
    return err(
      appError('conflict', 'the issue changed since it was read', {
        reason: 'base_revision_changed',
        key,
        updated: current.issue.updatedAt,
      }),
    );
  }

  private carriesKey(comment: JiraComment, key: string): boolean {
    if (splitMarker(comment.body).key === key) {
      return true;
    }
    return (comment.properties ?? []).some((property) => {
      if (property.key !== JIRA_IDEMPOTENCY_PROPERTY) {
        return false;
      }
      const value = property.value;
      return (
        typeof value === 'object' &&
        value !== null &&
        (value as Record<string, unknown>)['key'] === key
      );
    });
  }

  private mapBoard(board: JiraBoard, container: string | null): TicketBoardSummary {
    const projectKey = board.location?.projectKey;
    const containers =
      projectKey !== undefined ? [projectKey] : container !== null ? [container] : [];
    return {
      id: String(board.id),
      name: board.name === '' ? `Board ${board.id}` : board.name,
      kind: boardKind(board.type),
      containers,
    };
  }

  private async sendToSprint(iterationId: string, keys: readonly string[]): Promise<Result<void>> {
    if (!NUMERIC_ID.test(iterationId)) {
      return err(appError('validation_failed', 'not a sprint id', { iterationId }));
    }
    for (const key of keys) {
      const valid = this.requireKey(key);
      if (!valid.ok) {
        return valid;
      }
    }
    return this.deps.http.sendNoContent('POST', `/rest/agile/1.0/sprint/${iterationId}/issue`, {
      issues: [...keys],
    });
  }

  private async sendToBacklog(keys: readonly string[]): Promise<Result<void>> {
    for (const key of keys) {
      const valid = this.requireKey(key);
      if (!valid.ok) {
        return valid;
      }
    }
    return this.deps.http.sendNoContent('POST', '/rest/agile/1.0/backlog/issue', {
      issues: [...keys],
    });
  }
}

// SPDX-License-Identifier: Apache-2.0
// Linear implementation of the ticket provider port over GraphQL: workflow states give the status,
// cycles act as iterations. Only named documents with variables are sent. Writes are gated by the
// ticket write toggle and an approval receipt bound to the exact payload, check the revision they
// were planned against and look for their idempotency marker before anything is sent.

import type {
  TicketCommentPage,
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import type { Logger } from '@ambrosio/app-kit';
import {
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type Clock,
  type ErrorCode,
  type Result,
} from '@ambrosio/kernel';
import type {
  CanonicalTicketQuery,
  TicketComment,
  TicketDraft,
  TicketIssue,
  TicketIteration,
  TicketPatch,
  TicketStatusCategory,
  TicketTransition,
} from '@ambrosio/schemas';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import type { SecretValue} from '../secrets/keychain';
import { type SecretStore } from '../secrets/keychain';
import { redactSecrets } from '../system/logger';

import type { IdempotencyMatch, IdempotencyScope } from './jira/jira-v2-adapter';
import { TicketHttpClient, type TicketAuth } from './ticket-http';
import {
  baseRevisionConflict,
  canonicalTimestamp,
  commentPayloadHash,
  followingPage,
  guardTicketWrite,
  missingBaseRevision,
  parsePageCursor,
  placementPayloadHash,
  planUpdate,
  revisionText,
  splitIdempotencyMarker,
  TICKET_DEFAULT_PAGE_SIZE,
  transitionPayloadHash,
  withIdempotencyMarker,
  type TicketToggles,
} from './ticket-write-support';

export const LINEAR_PROVIDER_ID = 'linear';
export const LINEAR_ENDPOINT = 'https://api.linear.app/graphql';
export const LINEAR_API_KEY_SECRET = 'linear.apikey';

const ISSUE_FIELDS = `id
    identifier
    title
    description
    url
    updatedAt
    state { id name type }
    labels { nodes { name } }
    assignee { name }
    parent { identifier }
    cycle { id name number isActive isFuture }
    team { id key }`;

export const ISSUE_QUERY = `query ISSUE_QUERY($id: String!) {
  issue(id: $id) {
    ${ISSUE_FIELDS}
  }
}`;

export const ISSUES_SEARCH_QUERY = `query ISSUES_SEARCH_QUERY($filter: IssueFilter, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
    nodes {
      ${ISSUE_FIELDS}
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

export const ISSUE_CHILDREN_QUERY = `query ISSUE_CHILDREN_QUERY($id: String!, $first: Int!, $after: String) {
  issue(id: $id) {
    children(first: $first, after: $after) {
      nodes {
        ${ISSUE_FIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const COMMENTS_QUERY = `query COMMENTS_QUERY($id: String!, $first: Int!, $after: String) {
  issue(id: $id) {
    id
    comments(first: $first, after: $after) {
      nodes { id body createdAt user { name } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const CYCLES_QUERY = `query CYCLES_QUERY($teamKey: String!) {
  cycles(filter: {team: {key: {eq: $teamKey}}, or: [{isActive: {eq: true}}, {isFuture: {eq: true}}]}, first: 50) {
    nodes { id name number isActive isFuture }
  }
}`;

export const TEAM_QUERY = `query TEAM_QUERY($key: String!) {
  teams(filter: {key: {eq: $key}}, first: 1) {
    nodes {
      id
      key
      states { nodes { id name type } }
      labels(first: 250) { nodes { id name } }
    }
  }
}`;

export const ISSUE_CREATE = `mutation ISSUE_CREATE($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue {
      ${ISSUE_FIELDS}
    }
  }
}`;

export const ISSUE_UPDATE = `mutation ISSUE_UPDATE($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue {
      ${ISSUE_FIELDS}
    }
  }
}`;

export const COMMENT_CREATE = `mutation COMMENT_CREATE($input: CommentCreateInput!) {
  commentCreate(input: $input) {
    success
    comment { id body createdAt user { name } }
  }
}`;

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,9}-[1-9]\d{0,8}$/;
const TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;
const RECOVERY_SCAN_FIRST = 50;

const NullableString = Type.Union([Type.String(), Type.Null()]);
const PageInfoSchema = Type.Object(
  { hasNextPage: Type.Boolean(), endCursor: Type.Optional(NullableString) },
  { additionalProperties: true },
);
const CycleSchema = Type.Object(
  {
    id: Type.String(),
    name: Type.Optional(NullableString),
    number: Type.Number(),
    isActive: Type.Boolean(),
    isFuture: Type.Boolean(),
  },
  { additionalProperties: true },
);
const IssueNodeSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    identifier: Type.String({ minLength: 1 }),
    title: Type.String(),
    description: Type.Optional(NullableString),
    url: Type.Optional(NullableString),
    updatedAt: Type.String(),
    state: Type.Object(
      { id: Type.String(), name: Type.String(), type: Type.String() },
      { additionalProperties: true },
    ),
    labels: Type.Object(
      { nodes: Type.Array(Type.Object({ name: Type.String() }, { additionalProperties: true })) },
      { additionalProperties: true },
    ),
    assignee: Type.Optional(
      Type.Union([Type.Object({ name: Type.String() }, { additionalProperties: true }), Type.Null()]),
    ),
    parent: Type.Optional(
      Type.Union([
        Type.Object({ identifier: Type.String() }, { additionalProperties: true }),
        Type.Null(),
      ]),
    ),
    cycle: Type.Optional(Type.Union([CycleSchema, Type.Null()])),
    team: Type.Object({ id: Type.String(), key: Type.String() }, { additionalProperties: true }),
  },
  { additionalProperties: true },
);
type LinearIssue = Static<typeof IssueNodeSchema>;

const CommentNodeSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    body: Type.String(),
    createdAt: Type.String(),
    user: Type.Optional(
      Type.Union([Type.Object({ name: Type.String() }, { additionalProperties: true }), Type.Null()]),
    ),
  },
  { additionalProperties: true },
);
type LinearComment = Static<typeof CommentNodeSchema>;

const IssueDataSchema = Type.Object(
  { issue: Type.Union([IssueNodeSchema, Type.Null()]) },
  { additionalProperties: true },
);
const IssuesDataSchema = Type.Object(
  {
    issues: Type.Object(
      { nodes: Type.Array(IssueNodeSchema), pageInfo: PageInfoSchema },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);
const ChildrenDataSchema = Type.Object(
  {
    issue: Type.Union([
      Type.Object(
        {
          children: Type.Object(
            { nodes: Type.Array(IssueNodeSchema), pageInfo: PageInfoSchema },
            { additionalProperties: true },
          ),
        },
        { additionalProperties: true },
      ),
      Type.Null(),
    ]),
  },
  { additionalProperties: true },
);
const CommentsDataSchema = Type.Object(
  {
    issue: Type.Union([
      Type.Object(
        {
          id: Type.String(),
          comments: Type.Object(
            { nodes: Type.Array(CommentNodeSchema), pageInfo: PageInfoSchema },
            { additionalProperties: true },
          ),
        },
        { additionalProperties: true },
      ),
      Type.Null(),
    ]),
  },
  { additionalProperties: true },
);
const CyclesDataSchema = Type.Object(
  { cycles: Type.Object({ nodes: Type.Array(CycleSchema) }, { additionalProperties: true }) },
  { additionalProperties: true },
);
const TeamDataSchema = Type.Object(
  {
    teams: Type.Object(
      {
        nodes: Type.Array(
          Type.Object(
            {
              id: Type.String(),
              key: Type.String(),
              states: Type.Object(
                {
                  nodes: Type.Array(
                    Type.Object(
                      { id: Type.String(), name: Type.String(), type: Type.String() },
                      { additionalProperties: true },
                    ),
                  ),
                },
                { additionalProperties: true },
              ),
              labels: Type.Object(
                {
                  nodes: Type.Array(
                    Type.Object(
                      { id: Type.String(), name: Type.String() },
                      { additionalProperties: true },
                    ),
                  ),
                },
                { additionalProperties: true },
              ),
            },
            { additionalProperties: true },
          ),
        ),
      },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);
const IssuePayloadSchema = Type.Object(
  { success: Type.Boolean(), issue: Type.Union([IssueNodeSchema, Type.Null()]) },
  { additionalProperties: true },
);
const IssueMutationDataSchema = Type.Object(
  {
    issueCreate: Type.Optional(IssuePayloadSchema),
    issueUpdate: Type.Optional(IssuePayloadSchema),
  },
  { additionalProperties: true },
);
const CommentMutationSchema = Type.Object(
  {
    commentCreate: Type.Object(
      { success: Type.Boolean(), comment: Type.Union([CommentNodeSchema, Type.Null()]) },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);

const EnvelopeSchema = Type.Object(
  {
    data: Type.Optional(Type.Unknown()),
    errors: Type.Optional(
      Type.Array(
        Type.Object(
          {
            message: Type.String(),
            extensions: Type.Optional(
              Type.Object({ code: Type.Optional(Type.String()) }, { additionalProperties: true }),
            ),
          },
          { additionalProperties: true },
        ),
      ),
    ),
  },
  { additionalProperties: true },
);

export type LinearStatusConfig = {
  /** Names of started workflow states that count as in review. */
  readonly reviewStateNames: readonly string[];
};

export type LinearTicketProviderDeps = {
  readonly endpoint: string;
  readonly workspaceSlug: string;
  readonly secrets: SecretStore;
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly teamKey: string;
  readonly statusConfig: LinearStatusConfig;
  readonly toggles: TicketToggles;
};

type ReadIssue = { readonly issue: TicketIssue; readonly raw: LinearIssue };

type TeamData = {
  readonly id: string;
  readonly states: readonly { readonly id: string; readonly name: string; readonly type: string }[];
  readonly labels: readonly { readonly id: string; readonly name: string }[];
};

function lower(value: string): string {
  return value.trim().toLowerCase();
}

/** Maps a workflow state type and name to the neutral category. */
export function mapLinearState(
  type: string,
  name: string,
  config: LinearStatusConfig,
): TicketStatusCategory {
  switch (type) {
    case 'started':
      return config.reviewStateNames.some((review) => lower(review) === lower(name))
        ? 'review'
        : 'in_progress';
    case 'completed':
      return 'done';
    case 'canceled':
      return 'canceled';
    case 'triage':
    case 'backlog':
    case 'unstarted':
    default:
      return 'todo';
  }
}

const STATE_TYPES: Readonly<Record<TicketStatusCategory, readonly string[]>> = {
  todo: ['triage', 'backlog', 'unstarted'],
  in_progress: ['started'],
  review: ['started'],
  done: ['completed'],
  canceled: ['canceled'],
};

/** Compiles a canonical query to the variables of the issue search document. */
export function compileLinearFilter(
  teamKey: string,
  query: CanonicalTicketQuery,
): Result<Record<string, unknown>> {
  if (query.container !== undefined && query.container !== teamKey) {
    return err(appError('validation_failed', 'the container is not this team'));
  }
  const clauses: Record<string, unknown>[] = [{ team: { key: { eq: teamKey } } }];
  if (query.keys !== undefined) {
    const numbers: number[] = [];
    for (const key of query.keys) {
      if (!key.startsWith(`${teamKey}-`) || !ISSUE_KEY_PATTERN.test(key)) {
        return err(appError('validation_failed', 'not a key of this team', { key }));
      }
      numbers.push(Number(key.slice(teamKey.length + 1)));
    }
    clauses.push({ number: { in: numbers } });
  }
  if (query.parentKey !== undefined) {
    if (!query.parentKey.startsWith(`${teamKey}-`) || !ISSUE_KEY_PATTERN.test(query.parentKey)) {
      return err(appError('validation_failed', 'not a key of this team', { key: query.parentKey }));
    }
    clauses.push({
      parent: {
        team: { key: { eq: teamKey } },
        number: { eq: Number(query.parentKey.slice(teamKey.length + 1)) },
      },
    });
  }
  if (query.statusCategories !== undefined && query.statusCategories.length > 0) {
    const types = [...new Set(query.statusCategories.flatMap((category) => STATE_TYPES[category]))];
    clauses.push({ state: { type: { in: types } } });
  }
  for (const label of query.labels ?? []) {
    clauses.push({ labels: { some: { name: { eq: label } } } });
  }
  if (query.text !== undefined && query.text.trim() !== '') {
    clauses.push({
      or: [
        { title: { containsIgnoreCase: query.text } },
        { description: { containsIgnoreCase: query.text } },
      ],
    });
  }
  if (query.updatedSince !== undefined) {
    clauses.push({ updatedAt: { gte: query.updatedSince } });
  }
  if (query.iterationId !== undefined) {
    clauses.push({ cycle: { id: { eq: query.iterationId } } });
  }
  return ok({ and: clauses });
}

function cycleIteration(cycle: Static<typeof CycleSchema>): TicketIteration {
  const name = cycle.name === undefined || cycle.name === null || cycle.name === ''
    ? `Cycle ${cycle.number}`
    : cycle.name;
  return {
    id: cycle.id,
    name,
    state: cycle.isActive ? 'active' : cycle.isFuture ? 'future' : 'closed',
  };
}

function graphqlError(error: { message: string; extensions?: { code?: string } }): AppError {
  const code = error.extensions?.code ?? '';
  const details = { code };
  const byCode: Readonly<Record<string, ErrorCode>> = {
    AUTHENTICATION_ERROR: 'unavailable',
    FORBIDDEN: 'forbidden',
    RATELIMITED: 'rate_limited',
    INVALID_INPUT: 'validation_failed',
    BAD_USER_INPUT: 'validation_failed',
    NOT_FOUND: 'not_found',
  };
  const mapped = byCode[code];
  if (mapped !== undefined) {
    return appError(mapped, 'Linear rejected the request', details);
  }
  if (/not found/i.test(error.message)) {
    return appError('not_found', 'Linear resource not found', details);
  }
  return appError('external_failed', 'Linear reported an error', {
    ...details,
    reason: redactSecrets(error.message).slice(0, 200),
  });
}

export class LinearTicketProvider implements TicketProviderPort {
  readonly provider = LINEAR_PROVIDER_ID;
  private readonly deps: LinearTicketProviderDeps;
  private readonly http: TicketHttpClient;

  constructor(deps: LinearTicketProviderDeps) {
    if (!TEAM_KEY_PATTERN.test(deps.teamKey)) {
      throw new Error('the team key is not valid');
    }
    const http = TicketHttpClient.create({
      label: 'Linear',
      baseUrl: deps.endpoint,
      authHeaders: () => this.authHeaders(),
      fetchFn: deps.fetchFn,
      sleep: deps.sleep,
      clock: deps.clock,
      logger: deps.logger,
    });
    if (!http.ok) {
      throw new Error(http.error.message);
    }
    this.deps = deps;
    this.http = http.value;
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
    const filter = compileLinearFilter(this.deps.teamKey, query);
    if (!filter.ok) {
      return filter;
    }
    const cursor = parsePageCursor(query.cursor);
    if (!cursor.ok) {
      return cursor;
    }
    const data = await this.query(
      ISSUES_SEARCH_QUERY,
      {
        filter: filter.value,
        first: query.limit ?? TICKET_DEFAULT_PAGE_SIZE,
        after: cursor.value.token === '' ? null : cursor.value.token,
      },
      IssuesDataSchema,
    );
    if (!data.ok) {
      return data;
    }
    return this.page(
      data.value.issues.nodes,
      data.value.issues.pageInfo,
      cursor.value.page,
      query.statusCategories,
    );
  }

  async listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    const valid = this.requireKey(parentKey);
    if (!valid.ok) {
      return valid;
    }
    const position = parsePageCursor(cursor);
    if (!position.ok) {
      return position;
    }
    const data = await this.query(
      ISSUE_CHILDREN_QUERY,
      {
        id: parentKey,
        first: TICKET_DEFAULT_PAGE_SIZE,
        after: position.value.token === '' ? null : position.value.token,
      },
      ChildrenDataSchema,
    );
    if (!data.ok) {
      return data;
    }
    if (data.value.issue === null) {
      return err(appError('not_found', 'issue not found', { key: parentKey }));
    }
    return this.page(
      data.value.issue.children.nodes,
      data.value.issue.children.pageInfo,
      position.value.page,
      undefined,
    );
  }

  async listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    const valid = this.requireKey(key);
    if (!valid.ok) {
      return valid;
    }
    const position = parsePageCursor(cursor);
    if (!position.ok) {
      return position;
    }
    const data = await this.query(
      COMMENTS_QUERY,
      {
        id: key,
        first: TICKET_DEFAULT_PAGE_SIZE,
        after: position.value.token === '' ? null : position.value.token,
      },
      CommentsDataSchema,
    );
    if (!data.ok) {
      return data;
    }
    if (data.value.issue === null) {
      return err(appError('not_found', 'issue not found', { key }));
    }
    const comments: TicketComment[] = [];
    for (const raw of data.value.issue.comments.nodes) {
      const mapped = this.mapComment(key, raw);
      if (!mapped.ok) {
        return mapped;
      }
      comments.push(mapped.value);
    }
    const info = data.value.issue.comments.pageInfo;
    const next = followingPage(position.value.page, info.endCursor ?? null, info.hasNextPage);
    return ok({ comments, nextCursor: next.nextCursor });
  }

  async createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    const guarded = guardTicketWrite(this.deps.toggles, write, hashPayload(draft));
    if (!guarded.ok) {
      return guarded;
    }
    if (draft.container !== this.deps.teamKey) {
      return err(appError('validation_failed', 'the container is not this team'));
    }
    if (draft.parentKey !== undefined) {
      const parent = this.requireKey(draft.parentKey);
      if (!parent.ok) {
        return parent;
      }
    }
    const earlier = await this.findIssueByMarker(write.idempotencyKey);
    if (!earlier.ok) {
      return earlier;
    }
    if (earlier.value !== null) {
      return ok(earlier.value);
    }
    const team = await this.loadTeam();
    if (!team.ok) {
      return team;
    }
    const labelIds = this.resolveLabels(team.value, draft.labels);
    if (!labelIds.ok) {
      return labelIds;
    }
    const input: Record<string, unknown> = {
      teamId: team.value.id,
      title: draft.title,
      description: withIdempotencyMarker(draft.bodyMd, write.idempotencyKey),
      labelIds: labelIds.value,
    };
    if (draft.parentKey !== undefined) {
      const parent = await this.readIssue(draft.parentKey);
      if (!parent.ok) {
        return parent;
      }
      input['parentId'] = parent.value.issue.externalId;
    }
    if (draft.iterationId !== undefined) {
      input['cycleId'] = draft.iterationId;
    }
    const created = await this.mutateIssue(
      ISSUE_CREATE,
      { input },
      'issueCreate',
    );
    if (!created.ok) {
      return created;
    }
    const mapped = this.mapIssue(created.value);
    return mapped.ok
      ? ok(mapped.value.issue)
      : err(
          appError('unknown_outcome', 'the issue was created but its answer could not be read', {
            reason: 'unreadable_created_issue',
          }),
        );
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
    const plan = planUpdate(LINEAR_PROVIDER_ID, key, patch);
    const guarded = guardTicketWrite(this.deps.toggles, write, hashPayload(plan.payload));
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(plan.baseRev) === '') {
      return missingBaseRevision('update', key);
    }
    if (Object.keys(plan.planned).length > 0) {
      return err(
        appError('unsupported', 'Linear issues have no custom fields here', {
          fields: Object.keys(plan.planned),
        }),
      );
    }
    const current = await this.readIssue(key);
    if (!current.ok) {
      return current;
    }
    const moved = this.checkBaseRevision(key, plan.baseRev, current.value);
    if (!moved.ok) {
      return moved;
    }
    const input: Record<string, unknown> = {};
    if (patch.title !== undefined) {
      input['title'] = patch.title;
    }
    if (patch.bodyMd !== undefined) {
      const marker = splitIdempotencyMarker(current.value.raw.description ?? '').key;
      input['description'] =
        marker === null ? patch.bodyMd : withIdempotencyMarker(patch.bodyMd, marker);
    }
    if (patch.labels !== undefined) {
      const team = await this.loadTeam();
      if (!team.ok) {
        return team;
      }
      const labelIds = this.resolveLabels(team.value, patch.labels);
      if (!labelIds.ok) {
        return labelIds;
      }
      input['labelIds'] = labelIds.value;
    }
    if (patch.placement !== undefined) {
      input['cycleId'] = patch.placement.kind === 'iteration' ? patch.placement.iterationId : null;
    }
    const sent = await this.mutateIssue(
      ISSUE_UPDATE,
      { id: key, input },
      'issueUpdate',
    );
    if (!sent.ok) {
      return sent;
    }
    const mapped = this.mapIssue(sent.value);
    return mapped.ok
      ? ok(mapped.value.issue)
      : err(
          appError('unknown_outcome', 'the write was sent but the issue could not be read back', {
            key,
            reason: 'read_back_failed',
          }),
        );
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
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      transitionPayloadHash(LINEAR_PROVIDER_ID, key, transition),
    );
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(transition.baseRev) === '') {
      return missingBaseRevision('transition', key);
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
    const team = await this.loadTeam(current.value.raw.team.key);
    if (!team.ok) {
      return team;
    }
    const stateId = this.resolveState(key, transition, team.value);
    if (!stateId.ok) {
      return stateId;
    }
    const sent = await this.mutateIssue(
      ISSUE_UPDATE,
      { id: key, input: { stateId: stateId.value } },
      'issueUpdate',
    );
    if (!sent.ok) {
      return sent;
    }
    const mapped = this.mapIssue(sent.value);
    return mapped.ok
      ? ok(mapped.value.issue)
      : err(
          appError('unknown_outcome', 'the write was sent but the issue could not be read back', {
            key,
            reason: 'read_back_failed',
          }),
        );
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
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      commentPayloadHash(LINEAR_PROVIDER_ID, key, bodyMd),
    );
    if (!guarded.ok) {
      return guarded;
    }
    const scan = await this.scanComments(write.idempotencyKey, key);
    if (!scan.ok) {
      return scan;
    }
    if (scan.value.comment !== null) {
      return ok(scan.value.comment);
    }
    const created = await this.post(
      COMMENT_CREATE,
      {
        input: {
          issueId: scan.value.issueId,
          body: withIdempotencyMarker(bodyMd, write.idempotencyKey),
        },
      },
      CommentMutationSchema,
      true,
    );
    if (!created.ok) {
      return created;
    }
    if (!created.value.commentCreate.success) {
      return err(appError('external_failed', 'Linear did not apply the change'));
    }
    const comment = created.value.commentCreate.comment;
    const mapped = comment === null ? null : this.mapComment(key, comment);
    return mapped !== null && mapped.ok
      ? mapped
      : err(
          appError('unknown_outcome', 'the comment was created but its answer could not be read', {
            key,
            reason: 'unreadable_created_comment',
          }),
        );
  }

  /**
   * Looks for the result of an earlier write by its idempotency key: with `scope.issueKey` in that
   * issue's comments, otherwise among the team's issues whose description carries the marker.
   */
  async findByIdempotencyKey(
    key: string,
    scope?: IdempotencyScope,
  ): Promise<Result<IdempotencyMatch | null>> {
    if (key === '') {
      return err(appError('validation_failed', 'an idempotency key is required'));
    }
    if (scope !== undefined && 'issueKey' in scope) {
      const valid = this.requireKey(scope.issueKey);
      if (!valid.ok) {
        return valid;
      }
      const scanned = await this.scanComments(key, scope.issueKey);
      if (!scanned.ok) {
        return scanned;
      }
      return ok(scanned.value.comment === null ? null : { kind: 'comment', comment: scanned.value.comment });
    }
    if (scope !== undefined && scope.container !== this.deps.teamKey) {
      return err(appError('validation_failed', 'the container is not this team'));
    }
    const found = await this.findIssueByMarker(key);
    if (!found.ok) {
      return found;
    }
    return ok(found.value === null ? null : { kind: 'issue', issue: found.value });
  }

  /** Active and upcoming cycles of the team. */
  async listIterations(): Promise<Result<readonly TicketIteration[]>> {
    const data = await this.query(CYCLES_QUERY, { teamKey: this.deps.teamKey }, CyclesDataSchema);
    return data.ok ? ok(data.value.cycles.nodes.map(cycleIteration)) : data;
  }

  async moveToIteration(
    iterationId: string,
    keys: readonly string[],
    write: TicketWriteContext,
  ): Promise<Result<void>> {
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      placementPayloadHash(LINEAR_PROVIDER_ID, iterationId, keys),
    );
    return guarded.ok ? this.placeAll(keys, iterationId) : guarded;
  }

  async moveToBacklog(keys: readonly string[], write: TicketWriteContext): Promise<Result<void>> {
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      placementPayloadHash(LINEAR_PROVIDER_ID, null, keys),
    );
    return guarded.ok ? this.placeAll(keys, null) : guarded;
  }

  private async placeAll(keys: readonly string[], cycleId: string | null): Promise<Result<void>> {
    for (const key of keys) {
      const valid = this.requireKey(key);
      if (!valid.ok) {
        return valid;
      }
    }
    for (const key of keys) {
      const sent = await this.mutateIssue(
        ISSUE_UPDATE,
        { id: key, input: { cycleId } },
        'issueUpdate',
      );
      if (!sent.ok) {
        return sent;
      }
    }
    return ok(undefined);
  }

  private async authHeaders(): Promise<TicketAuth> {
    const key = await this.deps.secrets.get(LINEAR_API_KEY_SECRET);
    if (!key.ok) {
      return key;
    }
    if (key.value === null) {
      return err(
        appError('precondition_failed', 'the Linear API key is not stored for this workspace', {
          workspace: this.deps.workspaceSlug,
        }),
      );
    }
    const value: SecretValue = key.value;
    return ok({ headers: { Authorization: value.reveal() }, secrets: [value.reveal()] });
  }

  private requireKey(key: string): Result<string> {
    return ISSUE_KEY_PATTERN.test(key)
      ? ok(key)
      : err(appError('validation_failed', 'not a valid issue key', { key }));
  }

  private async post<T extends TSchema>(
    document: string,
    variables: Record<string, unknown>,
    schema: T,
    write: boolean,
  ): Promise<Result<Static<T>>> {
    const response = await this.http.sendJson(
      'POST',
      '',
      { query: document, variables },
      EnvelopeSchema,
      write ? {} : { readOnly: true },
    );
    if (!response.ok) {
      return response;
    }
    const errors = response.value.errors;
    if (errors !== undefined && errors.length > 0 && errors[0] !== undefined) {
      return err(graphqlError(errors[0]));
    }
    const data = response.value.data;
    if (!Value.Check(schema, data)) {
      return err(
        write
          ? appError('unknown_outcome', 'the write was accepted but the answer could not be read')
          : appError('schema_mismatch', 'the response does not have the expected shape'),
      );
    }
    return ok(data);
  }

  private query<T extends TSchema>(
    document: string,
    variables: Record<string, unknown>,
    schema: T,
  ): Promise<Result<Static<T>>> {
    return this.post(document, variables, schema, false);
  }

  private async mutateIssue(
    document: string,
    variables: Record<string, unknown>,
    field: 'issueCreate' | 'issueUpdate',
  ): Promise<Result<LinearIssue>> {
    const result = await this.post(document, variables, IssueMutationDataSchema, true);
    if (!result.ok) {
      return result;
    }
    const payload = result.value[field];
    if (payload === undefined || !payload.success) {
      return err(appError('external_failed', 'Linear did not apply the change', { field }));
    }
    return payload.issue === null
      ? err(
          appError('unknown_outcome', 'the write was accepted but the answer could not be read', {
            field,
          }),
        )
      : ok(payload.issue);
  }

  private async readIssue(key: string): Promise<Result<ReadIssue>> {
    const data = await this.query(ISSUE_QUERY, { id: key }, IssueDataSchema);
    if (!data.ok) {
      return data;
    }
    if (data.value.issue === null) {
      return err(appError('not_found', 'issue not found', { key }));
    }
    return this.mapIssue(data.value.issue);
  }

  private async loadTeam(teamKey: string = this.deps.teamKey): Promise<Result<TeamData>> {
    const data = await this.query(TEAM_QUERY, { key: teamKey }, TeamDataSchema);
    if (!data.ok) {
      return data;
    }
    const team = data.value.teams.nodes[0];
    if (team === undefined) {
      return err(appError('not_found', 'team not found', { teamKey }));
    }
    return ok({ id: team.id, states: team.states.nodes, labels: team.labels.nodes });
  }

  private resolveLabels(team: TeamData, names: readonly string[]): Result<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      const found = team.labels.find((label) => lower(label.name) === lower(name));
      if (found === undefined) {
        return err(appError('validation_failed', 'the label does not exist in this team', { label: name }));
      }
      ids.push(found.id);
    }
    return ok(ids);
  }

  private resolveState(key: string, transition: TicketTransition, team: TeamData): Result<string> {
    if (transition.providerTransitionId !== undefined) {
      const chosen = team.states.find((state) => state.id === transition.providerTransitionId);
      if (chosen === undefined) {
        return err(
          appError('precondition_failed', 'the workflow state is not available for this team', {
            key,
            stateId: transition.providerTransitionId,
          }),
        );
      }
      if (
        mapLinearState(chosen.type, chosen.name, this.deps.statusConfig) !== transition.toCategory
      ) {
        return err(
          appError('validation_failed', 'the workflow state does not reach the requested category', {
            key,
            stateId: transition.providerTransitionId,
            toCategory: transition.toCategory,
          }),
        );
      }
      return ok(chosen.id);
    }
    const candidates = team.states.filter(
      (state) =>
        mapLinearState(state.type, state.name, this.deps.statusConfig) === transition.toCategory,
    );
    const only = candidates[0];
    if (only === undefined) {
      return err(
        appError('precondition_failed', 'no workflow state reaches the requested category', {
          key,
          toCategory: transition.toCategory,
        }),
      );
    }
    if (candidates.length > 1) {
      return err(
        appError('validation_failed', 'several workflow states reach the category; name one', {
          key,
          toCategory: transition.toCategory,
          stateIds: candidates.map((state) => state.id),
        }),
      );
    }
    return ok(only.id);
  }

  private page(
    nodes: readonly LinearIssue[],
    info: Static<typeof PageInfoSchema>,
    page: number,
    categories: CanonicalTicketQuery['statusCategories'],
  ): Result<TicketSearchPage> {
    const issues: TicketIssue[] = [];
    for (const raw of nodes) {
      const mapped = this.mapIssue(raw);
      if (!mapped.ok) {
        return mapped;
      }
      if (
        categories === undefined ||
        categories.length === 0 ||
        categories.includes(mapped.value.issue.statusCategory)
      ) {
        issues.push(mapped.value.issue);
      }
    }
    return ok({ issues, ...followingPage(page, info.endCursor ?? null, info.hasNextPage) });
  }

  private mapIssue(raw: LinearIssue): Result<ReadIssue> {
    const updated = canonicalTimestamp(raw.updatedAt);
    if (!updated.ok) {
      return updated;
    }
    return ok({
      raw,
      issue: {
        provider: LINEAR_PROVIDER_ID,
        externalId: raw.id,
        externalKey: raw.identifier,
        url: raw.url === undefined || raw.url === null || raw.url === '' ? null : raw.url,
        kind: 'issue',
        title: raw.title,
        statusCategory: mapLinearState(raw.state.type, raw.state.name, this.deps.statusConfig),
        providerStatus: raw.state.name,
        parentKey: raw.parent?.identifier ?? null,
        labels: raw.labels.nodes.map((label) => label.name),
        assignee: raw.assignee?.name ?? null,
        iteration: raw.cycle === undefined || raw.cycle === null ? null : cycleIteration(raw.cycle),
        renderedBodyMd: splitIdempotencyMarker(raw.description ?? '').body,
        updatedAt: updated.value,
        providerMeta: { issueId: raw.id, updated: raw.updatedAt, stateType: raw.state.type },
      },
    });
  }

  private mapComment(key: string, raw: LinearComment): Result<TicketComment> {
    const created = canonicalTimestamp(raw.createdAt);
    if (!created.ok) {
      return created;
    }
    return ok({
      provider: LINEAR_PROVIDER_ID,
      externalId: raw.id,
      issueKey: key,
      author: raw.user?.name ?? null,
      createdAt: created.value,
      bodyMd: splitIdempotencyMarker(raw.body).body,
    });
  }

  private checkBaseRevision(key: string, baseRev: unknown, current: ReadIssue): Result<void> {
    const planned = revisionText(baseRev);
    if (planned === current.raw.updatedAt || planned === current.issue.updatedAt) {
      return ok(undefined);
    }
    return baseRevisionConflict(key, current.issue.updatedAt);
  }

  private async scanComments(
    key: string,
    issueKey: string,
  ): Promise<
    Result<{ readonly comment: TicketComment | null; readonly issueId: string }>
  > {
    let position = parsePageCursor(null);
    for (;;) {
      if (!position.ok) {
        return position;
      }
      const data = await this.query(
        COMMENTS_QUERY,
        {
          id: issueKey,
          first: RECOVERY_SCAN_FIRST,
          after: position.value.token === '' ? null : position.value.token,
        },
        CommentsDataSchema,
      );
      if (!data.ok) {
        return data;
      }
      if (data.value.issue === null) {
        return err(appError('not_found', 'issue not found', { key: issueKey }));
      }
      const found = data.value.issue.comments.nodes.find(
        (comment) => splitIdempotencyMarker(comment.body).key === key,
      );
      if (found !== undefined) {
        const mapped = this.mapComment(issueKey, found);
        return mapped.ok ? ok({ comment: mapped.value, issueId: data.value.issue.id }) : mapped;
      }
      const info = data.value.issue.comments.pageInfo;
      const next = followingPage(position.value.page, info.endCursor ?? null, info.hasNextPage);
      if (next.truncated) {
        return err(
          appError('unavailable', 'the comment listing was cut short before the marker was found', {
            issueKey,
          }),
        );
      }
      if (next.nextCursor === null) {
        return ok({ comment: null, issueId: data.value.issue.id });
      }
      position = parsePageCursor(next.nextCursor);
    }
  }

  private async findIssueByMarker(key: string): Promise<Result<TicketIssue | null>> {
    const data = await this.query(
      ISSUES_SEARCH_QUERY,
      {
        filter: {
          and: [
            { team: { key: { eq: this.deps.teamKey } } },
            { description: { contains: `<!-- ambrosio:idem:${key} -->` } },
          ],
        },
        first: 5,
        after: null,
      },
      IssuesDataSchema,
    );
    if (!data.ok) {
      return data;
    }
    for (const raw of data.value.issues.nodes) {
      if (splitIdempotencyMarker(raw.description ?? '').key === key) {
        const mapped = this.mapIssue(raw);
        return mapped.ok ? ok(mapped.value.issue) : mapped;
      }
    }
    return ok(null);
  }
}

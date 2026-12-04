// SPDX-License-Identifier: Apache-2.0
// GitHub Issues implementation of the ticket provider port, built on the allowlisted `gh`
// wrapper. Milestones act as iterations and, when configured, a Projects status column is the
// status source. Writes are gated by the ticket write toggle and an approval receipt bound to the
// exact payload, check the revision they were planned against and look for their idempotency
// marker before anything is sent.

import type {
  TicketCommentPage,
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import {
  appError,
  err,
  hashPayload,
  ok,
  toIso,
  type AppError,
  type Clock,
  type Result,
} from '@ambrosio/kernel';
import type {
  ApprovalAction,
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

import {
  parseJsonWith,
  splitRepo,
  UPDATE_PROJECT_ITEM_STATUS_MUTATION,
  type GhCli,
  type GhRunOptions,
} from '../github/gh';

import type { IdempotencyMatch, IdempotencyScope } from './jira/jira-v2-adapter';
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

export const GITHUB_ISSUES_PROVIDER_ID = 'github-issues';

export const ISSUE_PROJECT_ITEMS_QUERY = `query ISSUE_PROJECT_ITEMS($owner: String!, $name: String!, $number: Int!, $statusField: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      projectItems(first: 20) {
        nodes {
          id
          project {
            id
          }
          fieldValueByName(name: $statusField) {
            __typename
            ... on ProjectV2ItemFieldSingleSelectValue {
              name
              optionId
            }
          }
        }
      }
    }
  }
}`;

const ISSUE_KEY_PATTERN = /^#([1-9]\d{0,9})$/;
const MILESTONE_NUMBER = /^[1-9]\d{0,9}$/;
const RECOVERY_WINDOW_MS = 7 * 86_400_000;

const UserSchema = Type.Union([
  Type.Object({ login: Type.String() }, { additionalProperties: true }),
  Type.Null(),
]);

const MilestoneSchema = Type.Object(
  { number: Type.Integer(), title: Type.String(), state: Type.String() },
  { additionalProperties: true },
);

const IssueSchema = Type.Object(
  {
    id: Type.Integer(),
    node_id: Type.String({ minLength: 1 }),
    number: Type.Integer({ minimum: 1 }),
    html_url: Type.String(),
    title: Type.String(),
    body: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    state: Type.String(),
    state_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    labels: Type.Array(
      Type.Union([Type.String(), Type.Object({ name: Type.String() }, { additionalProperties: true })]),
    ),
    assignee: Type.Optional(UserSchema),
    milestone: Type.Optional(Type.Union([MilestoneSchema, Type.Null()])),
    updated_at: Type.String(),
    pull_request: Type.Optional(Type.Unknown()),
    type: Type.Optional(
      Type.Union([Type.Object({ name: Type.String() }, { additionalProperties: true }), Type.Null()]),
    ),
    parent_issue_url: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { additionalProperties: true },
);
type GitHubIssue = Static<typeof IssueSchema>;

const IssueListSchema = Type.Array(IssueSchema);
const SearchSchema = Type.Object(
  {
    total_count: Type.Integer(),
    items: Type.Array(IssueSchema),
  },
  { additionalProperties: true },
);
const CommentSchema = Type.Object(
  {
    id: Type.Integer(),
    body: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    created_at: Type.String(),
    user: Type.Optional(UserSchema),
  },
  { additionalProperties: true },
);
type GitHubComment = Static<typeof CommentSchema>;
const CommentListSchema = Type.Array(CommentSchema);
const MilestoneListSchema = Type.Array(MilestoneSchema);
const ProjectItemsSchema = Type.Object(
  {
    data: Type.Object(
      {
        repository: Type.Union([
          Type.Object(
            {
              issue: Type.Union([
                Type.Object(
                  {
                    projectItems: Type.Object(
                      {
                        nodes: Type.Array(
                          Type.Object(
                            {
                              id: Type.String(),
                              project: Type.Object({ id: Type.String() }),
                              fieldValueByName: Type.Union([
                                Type.Object(
                                  { name: Type.Optional(Type.String()) },
                                  { additionalProperties: true },
                                ),
                                Type.Null(),
                              ]),
                            },
                            { additionalProperties: true },
                          ),
                        ),
                      },
                      { additionalProperties: true },
                    ),
                  },
                  { additionalProperties: true },
                ),
                Type.Null(),
              ]),
            },
            { additionalProperties: true },
          ),
          Type.Null(),
        ]),
      },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);

export type GitHubProjectStatusOption = {
  readonly optionId: string;
  /** Option name as shown in the Projects status column. */
  readonly name: string;
  readonly category: TicketStatusCategory;
};

export type GitHubProjectConfig = {
  readonly projectId: string;
  readonly statusFieldId: string;
  /** Column name, `Status` by default. */
  readonly statusFieldName?: string;
  readonly options: readonly GitHubProjectStatusOption[];
};

export type GitHubStatusConfig = {
  /** Label that marks an open issue as in progress when no project is configured. */
  readonly inProgressLabel?: string;
  /** Label that marks an open issue as in review when no project is configured. */
  readonly reviewLabel?: string;
  readonly project?: GitHubProjectConfig;
};

export type GitHubIssuesTicketProviderDeps = {
  readonly gh: GhCli;
  /** `owner/name` of the repository whose issues this provider serves. */
  readonly repo: string;
  readonly statusConfig: GitHubStatusConfig;
  readonly toggles: TicketToggles;
  readonly clock: Clock;
};

type ProjectStatus = {
  readonly itemId: string;
  readonly statusName: string | null;
};

type ReadIssue = {
  readonly issue: TicketIssue;
  readonly rawUpdated: string;
  readonly rawBody: string;
  readonly rawState: string;
  readonly projectItem: ProjectStatus | null;
};

function labelNames(raw: GitHubIssue): string[] {
  return raw.labels.map((label) => (typeof label === 'string' ? label : label.name));
}

function lower(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Maps a GitHub issue to the neutral category. A project status option wins when one is
 * configured and matches; otherwise the issue state, state reason and configured labels decide.
 */
export function mapGitHubStatus(
  state: string,
  stateReason: string | null,
  labels: readonly string[],
  projectStatus: string | null,
  config: GitHubStatusConfig,
): TicketStatusCategory {
  if (projectStatus !== null && config.project !== undefined) {
    const option = config.project.options.find((entry) => lower(entry.name) === lower(projectStatus));
    if (option !== undefined) {
      return option.category;
    }
  }
  if (state === 'closed') {
    return stateReason === 'not_planned' ? 'canceled' : 'done';
  }
  const has = (label: string | undefined): boolean =>
    label !== undefined && labels.some((candidate) => lower(candidate) === lower(label));
  if (has(config.reviewLabel)) {
    return 'review';
  }
  if (has(config.inProgressLabel)) {
    return 'in_progress';
  }
  return 'todo';
}

function quoteSearchTerm(value: string): string {
  return `"${value.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()}"`;
}

/**
 * Compiles a canonical query to a GitHub issue search string. Qualifiers cover what the search
 * can express; status categories, iterations and keys are checked on the returned issues.
 */
export function compileGitHubSearch(repo: string, query: CanonicalTicketQuery): Result<string> {
  const parts = [`repo:${repo}`, 'is:issue'];
  if (query.container !== undefined && query.container !== repo) {
    return err(appError('validation_failed', 'the container is not this repository'));
  }
  for (const label of query.labels ?? []) {
    parts.push(`label:${quoteSearchTerm(label)}`);
  }
  const categories = query.statusCategories ?? [];
  if (categories.length > 0) {
    const closedOnly = categories.every((category) => category === 'done' || category === 'canceled');
    const openOnly = categories.every((category) => category !== 'done' && category !== 'canceled');
    if (closedOnly) {
      parts.push('state:closed');
      if (categories.length === 1) {
        parts.push(categories[0] === 'canceled' ? 'reason:"not planned"' : 'reason:completed');
      }
    } else if (openOnly) {
      parts.push('state:open');
    }
  }
  if (query.updatedSince !== undefined) {
    parts.push(`updated:>=${query.updatedSince}`);
  }
  if (query.text !== undefined && query.text.trim() !== '') {
    parts.push(`${quoteSearchTerm(query.text)} in:title,body`);
  }
  return ok(parts.join(' '));
}

function milestoneIteration(raw: Static<typeof MilestoneSchema>): TicketIteration {
  return {
    id: String(raw.number),
    name: raw.title === '' ? `Milestone ${raw.number}` : raw.title,
    state: raw.state === 'open' ? 'active' : 'closed',
  };
}

function httpStatusOf(error: AppError): number | null {
  const excerpt = error.details?.['stderrExcerpt'];
  if (typeof excerpt !== 'string') {
    return null;
  }
  const match = /HTTP (\d{3})/.exec(excerpt);
  return match === null ? null : Number(match[1]);
}

function isRateLimited(error: AppError): boolean {
  const excerpt = error.details?.['stderrExcerpt'];
  return typeof excerpt === 'string' && /rate limit/i.test(excerpt);
}

/** Turns a failed `gh` call into a ticket error; a write that may have gone out is `unknown_outcome`. */
function mapGhFailure(error: AppError, path: string, write: boolean): AppError {
  const status = httpStatusOf(error);
  const details = { path, ...(status === null ? {} : { status }) };
  if (error.code === 'forbidden' || error.code === 'validation_failed') {
    return error;
  }
  if (status !== null) {
    if (status === 429 || (status === 403 && isRateLimited(error))) {
      return appError('rate_limited', 'GitHub rate limit reached', details);
    }
    switch (status) {
      case 400:
      case 422:
        return appError('validation_failed', 'GitHub rejected the request', details);
      case 401:
        return appError('unavailable', 'GitHub rejected the credentials; authorise again', details);
      case 403:
        return appError('forbidden', 'GitHub denied access to this resource', details);
      case 404:
        return appError('not_found', 'GitHub resource not found', details);
      case 409:
        return appError('conflict', 'GitHub reported a conflict', details);
      default:
        break;
    }
    if (status >= 500) {
      return write
        ? appError('unknown_outcome', 'the write may have been processed', details)
        : appError('unavailable', 'GitHub is unavailable', details);
    }
    return appError('external_failed', 'GitHub answered with an unexpected status', details);
  }
  if (write) {
    return appError('unknown_outcome', 'the write may have been sent but no response was seen', details);
  }
  return error.code === 'timeout'
    ? appError('timeout', 'the GitHub request timed out', details)
    : appError('unavailable', 'GitHub could not be reached', details);
}

export class GitHubIssuesTicketProvider implements TicketProviderPort {
  readonly provider = GITHUB_ISSUES_PROVIDER_ID;
  private readonly deps: GitHubIssuesTicketProviderDeps;
  private readonly owner: string;
  private readonly name: string;
  private readonly repoPath: string;

  constructor(deps: GitHubIssuesTicketProviderDeps) {
    const split = splitRepo(deps.repo);
    if (!split.ok) {
      throw new Error('the repository must look like owner/name');
    }
    this.deps = deps;
    this.owner = split.value.owner;
    this.name = split.value.name;
    this.repoPath = `repos/${deps.repo}`;
  }

  async getIssue(key: string): Promise<Result<TicketIssue | null>> {
    const number = this.parseKey(key);
    if (!number.ok) {
      return number;
    }
    const read = await this.readIssue(number.value);
    if (!read.ok) {
      return read.error.code === 'not_found' ? ok(null) : read;
    }
    return ok(read.value.issue);
  }

  async searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    if (query.keys !== undefined) {
      return this.searchByKeys(query);
    }
    if (query.parentKey !== undefined) {
      return this.listChildren(query.parentKey, query.cursor ?? null, query);
    }
    const search = compileGitHubSearch(this.deps.repo, query);
    if (!search.ok) {
      return search;
    }
    const cursor = parsePageCursor(query.cursor);
    if (!cursor.ok) {
      return cursor;
    }
    const perPage = query.limit ?? TICKET_DEFAULT_PAGE_SIZE;
    const response = await this.get(
      'search/issues',
      SearchSchema,
      { q: search.value, per_page: perPage, page: cursor.value.page },
    );
    if (!response.ok) {
      return response;
    }
    const issues = await this.hydrateAll(response.value.items, query, true);
    if (!issues.ok) {
      return issues;
    }
    const hasMore = cursor.value.page * perPage < response.value.total_count;
    return ok({ issues: issues.value, ...followingPage(cursor.value.page, null, hasMore) });
  }

  listChildren(
    parentKey: string,
    cursor: string | null,
    filter?: CanonicalTicketQuery,
  ): Promise<Result<TicketSearchPage>> {
    return this.listChildrenPage(parentKey, cursor, filter);
  }

  async listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    const number = this.parseKey(key);
    if (!number.ok) {
      return number;
    }
    const page = parsePageCursor(cursor);
    if (!page.ok) {
      return page;
    }
    const response = await this.get(
      `${this.repoPath}/issues/${number.value}/comments`,
      CommentListSchema,
      { per_page: TICKET_DEFAULT_PAGE_SIZE, page: page.value.page },
    );
    if (!response.ok) {
      return response;
    }
    const comments: TicketComment[] = [];
    for (const raw of response.value) {
      const mapped = this.mapComment(key, raw);
      if (!mapped.ok) {
        return mapped;
      }
      comments.push(mapped.value);
    }
    const hasMore = response.value.length >= TICKET_DEFAULT_PAGE_SIZE;
    return ok({ comments, nextCursor: followingPage(page.value.page, null, hasMore).nextCursor });
  }

  async createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    const guarded = guardTicketWrite(this.deps.toggles, write, hashPayload(draft));
    if (!guarded.ok) {
      return guarded;
    }
    if (draft.container !== this.deps.repo) {
      return err(appError('validation_failed', 'the container is not this repository'));
    }
    if (draft.parentKey !== undefined) {
      return err(appError('unsupported', 'GitHub issues cannot be linked to a parent on create'));
    }
    const body: Record<string, unknown> = {
      title: draft.title,
      body: withIdempotencyMarker(draft.bodyMd, write.idempotencyKey),
      labels: [...draft.labels],
    };
    if (draft.iterationId !== undefined) {
      const milestone = this.milestoneNumber(draft.iterationId);
      if (!milestone.ok) {
        return milestone;
      }
      body['milestone'] = milestone.value;
    }
    const earlier = await this.scanForIssue(write.idempotencyKey, {
      container: draft.container,
      title: draft.title,
      since: toIso(new Date(this.deps.clock.now().getTime() - RECOVERY_WINDOW_MS)),
    });
    if (!earlier.ok) {
      return earlier;
    }
    if (earlier.value !== null) {
      return ok(earlier.value);
    }
    const created = await this.send(
      'POST',
      `${this.repoPath}/issues`,
      body,
      IssueSchema,
      'ticket.issue.create',
    );
    if (!created.ok) {
      return created;
    }
    const mapped = this.mapIssue(created.value, null);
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
    const number = this.parseKey(key);
    if (!number.ok) {
      return number;
    }
    const plan = planUpdate(GITHUB_ISSUES_PROVIDER_ID, key, patch);
    const guarded = guardTicketWrite(this.deps.toggles, write, hashPayload(plan.payload));
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(plan.baseRev) === '') {
      return missingBaseRevision('update', key);
    }
    if (Object.keys(plan.planned).length > 0) {
      return err(
        appError('unsupported', 'GitHub issues have no custom fields', {
          fields: Object.keys(plan.planned),
        }),
      );
    }
    const current = await this.readIssue(number.value);
    if (!current.ok) {
      return current;
    }
    const moved = this.checkBaseRevision(key, plan.baseRev, current.value);
    if (!moved.ok) {
      return moved;
    }
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) {
      body['title'] = patch.title;
    }
    if (patch.bodyMd !== undefined) {
      const marker = splitIdempotencyMarker(current.value.rawBody).key;
      body['body'] = marker === null ? patch.bodyMd : withIdempotencyMarker(patch.bodyMd, marker);
    }
    if (patch.labels !== undefined) {
      body['labels'] = [...patch.labels];
    }
    if (patch.placement !== undefined) {
      if (patch.placement.kind === 'iteration') {
        const milestone = this.milestoneNumber(patch.placement.iterationId);
        if (!milestone.ok) {
          return milestone;
        }
        body['milestone'] = milestone.value;
      } else {
        body['milestone'] = null;
      }
    }
    const sent = await this.send(
      'PATCH',
      `${this.repoPath}/issues/${number.value}`,
      body,
      IssueSchema,
      'ticket.issue.update',
    );
    if (!sent.ok) {
      return sent;
    }
    return this.readBack(number.value);
  }

  async transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const number = this.parseKey(key);
    if (!number.ok) {
      return number;
    }
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      transitionPayloadHash(GITHUB_ISSUES_PROVIDER_ID, key, transition),
    );
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(transition.baseRev) === '') {
      return missingBaseRevision('transition', key);
    }
    const current = await this.readIssue(number.value);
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
    const plan = this.planTransition(key, transition, current.value);
    if (!plan.ok) {
      return plan;
    }
    if (Object.keys(plan.value.patch).length > 0) {
      const sent = await this.send(
        'PATCH',
        `${this.repoPath}/issues/${number.value}`,
        plan.value.patch,
        IssueSchema,
        'ticket.issue.transition',
      );
      if (!sent.ok) {
        return sent;
      }
    }
    if (plan.value.project !== null) {
      const moved = await this.setProjectStatus(plan.value.project);
      if (!moved.ok) {
        return moved;
      }
    }
    const verified = await this.readBack(number.value);
    if (verified.ok && verified.value.statusCategory !== transition.toCategory) {
      return err(
        appError('unknown_outcome', 'the transition was sent but the issue reads back in another category', {
          key,
          expected: transition.toCategory,
          actual: verified.value.statusCategory,
          reason: 'read_back_mismatch',
        }),
      );
    }
    return verified;
  }

  async postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    const number = this.parseKey(key);
    if (!number.ok) {
      return number;
    }
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      commentPayloadHash(GITHUB_ISSUES_PROVIDER_ID, key, bodyMd),
    );
    if (!guarded.ok) {
      return guarded;
    }
    const earlier = await this.findComment(write.idempotencyKey, key);
    if (!earlier.ok) {
      return earlier;
    }
    if (earlier.value !== null) {
      return ok(earlier.value);
    }
    const created = await this.send(
      'POST',
      `${this.repoPath}/issues/${number.value}/comments`,
      { body: withIdempotencyMarker(bodyMd, write.idempotencyKey) },
      CommentSchema,
      'ticket.comment.create',
    );
    if (!created.ok) {
      return created;
    }
    const mapped = this.mapComment(key, created.value);
    return mapped.ok
      ? mapped
      : err(
          appError('unknown_outcome', 'the comment was created but its answer could not be read', {
            key,
            reason: 'unreadable_created_comment',
          }),
        );
  }

  /**
   * Looks for the result of an earlier write by its idempotency key. With `scope.issueKey` it
   * scans that issue's comments for the marker. With a container, title and window start it scans
   * the issues updated since then. Without a scope it uses the issue search, which indexes new
   * issues late, so an empty answer fails closed instead of answering `null`.
   */
  async findByIdempotencyKey(
    key: string,
    scope?: IdempotencyScope,
  ): Promise<Result<IdempotencyMatch | null>> {
    if (key === '') {
      return err(appError('validation_failed', 'an idempotency key is required'));
    }
    if (scope !== undefined && 'issueKey' in scope) {
      const found = await this.findComment(key, scope.issueKey);
      return found.ok
        ? ok(found.value === null ? null : { kind: 'comment', comment: found.value })
        : found;
    }
    if (scope !== undefined) {
      if (scope.container !== this.deps.repo) {
        return err(appError('validation_failed', 'the container is not this repository'));
      }
      const found = await this.scanForIssue(key, scope);
      return found.ok
        ? ok(found.value === null ? null : { kind: 'issue', issue: found.value })
        : found;
    }
    const response = await this.get('search/issues', SearchSchema, {
      q: `repo:${this.deps.repo} is:issue in:body ${quoteSearchTerm(`ambrosio:idem:${key}`)}`,
      per_page: 5,
    });
    if (!response.ok) {
      return response;
    }
    for (const raw of response.value.items) {
      if (splitIdempotencyMarker(raw.body ?? '').key === key && raw.pull_request === undefined) {
        const mapped = await this.hydrate(raw);
        return mapped.ok ? ok({ kind: 'issue', issue: mapped.value.issue }) : mapped;
      }
    }
    return err(
      appError(
        'precondition_failed',
        'the search found nothing and cannot prove the write is absent; give the repository and title to scan',
      ),
    );
  }

  /** Active milestones, offered as iterations. */
  async listIterations(): Promise<Result<readonly TicketIteration[]>> {
    const iterations: TicketIteration[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const response = await this.get(`${this.repoPath}/milestones`, MilestoneListSchema, {
        state: 'open',
        per_page: 100,
        page,
      });
      if (!response.ok) {
        return response;
      }
      iterations.push(...response.value.map(milestoneIteration));
      if (response.value.length < 100) {
        break;
      }
    }
    return ok(iterations);
  }

  async moveToIteration(
    iterationId: string,
    keys: readonly string[],
    write: TicketWriteContext,
  ): Promise<Result<void>> {
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      placementPayloadHash(GITHUB_ISSUES_PROVIDER_ID, iterationId, keys),
    );
    if (!guarded.ok) {
      return guarded;
    }
    const milestone = this.milestoneNumber(iterationId);
    return milestone.ok ? this.placeAll(keys, milestone.value) : milestone;
  }

  async moveToBacklog(keys: readonly string[], write: TicketWriteContext): Promise<Result<void>> {
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      placementPayloadHash(GITHUB_ISSUES_PROVIDER_ID, null, keys),
    );
    return guarded.ok ? this.placeAll(keys, null) : guarded;
  }

  private async placeAll(keys: readonly string[], milestone: number | null): Promise<Result<void>> {
    const numbers: number[] = [];
    for (const key of keys) {
      const number = this.parseKey(key);
      if (!number.ok) {
        return number;
      }
      numbers.push(number.value);
    }
    for (const number of numbers) {
      const sent = await this.send(
        'PATCH',
        `${this.repoPath}/issues/${number}`,
        { milestone },
        IssueSchema,
        'ticket.issue.update',
      );
      if (!sent.ok) {
        return sent;
      }
    }
    return ok(undefined);
  }

  private parseKey(key: string): Result<number> {
    const match = ISSUE_KEY_PATTERN.exec(key);
    if (match === null) {
      return err(appError('validation_failed', 'not a valid issue key', { key }));
    }
    return ok(Number(match[1]));
  }

  private milestoneNumber(iterationId: string): Result<number> {
    return MILESTONE_NUMBER.test(iterationId)
      ? ok(Number(iterationId))
      : err(appError('validation_failed', 'not a milestone number', { iterationId }));
  }

  private async get<T extends TSchema>(
    endpoint: string,
    schema: T,
    query: Readonly<Record<string, string | number>>,
  ): Promise<Result<Static<T>>> {
    const args = ['api', '--method', 'GET', endpoint];
    for (const [name, value] of Object.entries(query)) {
      args.push('-f', `${name}=${value}`);
    }
    const out = await this.deps.gh.exec(args);
    if (!out.ok) {
      return err(mapGhFailure(out.error, endpoint, false));
    }
    return parseJsonWith(schema, out.value.stdout, 'the GitHub response');
  }

  private async send<T extends TSchema>(
    method: 'POST' | 'PATCH',
    endpoint: string,
    body: unknown,
    schema: T,
    action: ApprovalAction,
  ): Promise<Result<Static<T>>> {
    const options: GhRunOptions = { stdin: JSON.stringify(body), action };
    const out = await this.deps.gh.exec(
      ['api', '--method', method, '--input', '-', endpoint],
      options,
    );
    if (!out.ok) {
      return err(mapGhFailure(out.error, endpoint, true));
    }
    const parsed = parseJsonWith(schema, out.value.stdout, 'the GitHub response');
    return parsed.ok
      ? parsed
      : err(
          appError('unknown_outcome', 'the write was accepted but the answer could not be read', {
            path: endpoint,
          }),
        );
  }

  private async readIssue(number: number): Promise<Result<ReadIssue>> {
    const response = await this.get(`${this.repoPath}/issues/${number}`, IssueSchema, {});
    if (!response.ok) {
      return response;
    }
    if (response.value.pull_request !== undefined) {
      return err(appError('not_found', 'this number is a pull request', { key: `#${number}` }));
    }
    return this.hydrate(response.value);
  }

  private async readBack(number: number): Promise<Result<TicketIssue>> {
    const read = await this.readIssue(number);
    return read.ok
      ? ok(read.value.issue)
      : err(
          appError('unknown_outcome', 'the write was sent but the issue could not be read back', {
            key: `#${number}`,
            reason: 'read_back_failed',
          }),
        );
  }

  private async projectStatusOf(number: number): Promise<Result<ProjectStatus | null>> {
    const project = this.deps.statusConfig.project;
    if (project === undefined) {
      return ok(null);
    }
    const out = await this.deps.gh.exec([
      'api',
      'graphql',
      '-f',
      `query=${ISSUE_PROJECT_ITEMS_QUERY}`,
      '-f',
      `owner=${this.owner}`,
      '-f',
      `name=${this.name}`,
      '-F',
      `number=${number}`,
      '-f',
      `statusField=${project.statusFieldName ?? 'Status'}`,
    ]);
    if (!out.ok) {
      return err(mapGhFailure(out.error, 'graphql', false));
    }
    const parsed = parseJsonWith(ProjectItemsSchema, out.value.stdout, 'the GitHub project response');
    if (!parsed.ok) {
      return parsed;
    }
    const nodes = parsed.value.data.repository?.issue?.projectItems.nodes ?? [];
    const item = nodes.find((node) => node.project.id === project.projectId);
    if (item === undefined) {
      return ok(null);
    }
    return ok({ itemId: item.id, statusName: item.fieldValueByName?.name ?? null });
  }

  private async hydrate(raw: GitHubIssue): Promise<Result<ReadIssue>> {
    const project = await this.projectStatusOf(raw.number);
    if (!project.ok) {
      return project;
    }
    return this.mapIssue(raw, project.value);
  }

  private async hydrateAll(
    items: readonly GitHubIssue[],
    query: CanonicalTicketQuery,
    skipText: boolean,
  ): Promise<Result<TicketIssue[]>> {
    const issues: TicketIssue[] = [];
    for (const raw of items) {
      if (raw.pull_request !== undefined) {
        continue;
      }
      const read = await this.hydrate(raw);
      if (!read.ok) {
        return read;
      }
      if (this.matches(read.value.issue, query, skipText)) {
        issues.push(read.value.issue);
      }
    }
    return ok(issues);
  }

  private matches(issue: TicketIssue, query: CanonicalTicketQuery, skipText: boolean): boolean {
    if (
      query.statusCategories !== undefined &&
      query.statusCategories.length > 0 &&
      !query.statusCategories.includes(issue.statusCategory)
    ) {
      return false;
    }
    if (query.iterationId !== undefined && issue.iteration?.id !== query.iterationId) {
      return false;
    }
    if (!skipText) {
      if (query.labels !== undefined && !query.labels.every((label) => issue.labels.includes(label))) {
        return false;
      }
      if (query.updatedSince !== undefined && issue.updatedAt < query.updatedSince) {
        return false;
      }
      if (
        query.text !== undefined &&
        !`${issue.title}\n${issue.renderedBodyMd}`.toLowerCase().includes(query.text.toLowerCase())
      ) {
        return false;
      }
    }
    return true;
  }

  private async searchByKeys(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    const issues: TicketIssue[] = [];
    for (const key of query.keys ?? []) {
      const number = this.parseKey(key);
      if (!number.ok) {
        return number;
      }
      const read = await this.readIssue(number.value);
      if (!read.ok) {
        if (read.error.code === 'not_found') {
          continue;
        }
        return read;
      }
      if (this.matches(read.value.issue, query, false)) {
        issues.push(read.value.issue);
      }
    }
    return ok({ issues, nextCursor: null, truncated: false });
  }

  private async listChildrenPage(
    parentKey: string,
    cursor: string | null,
    filter?: CanonicalTicketQuery,
  ): Promise<Result<TicketSearchPage>> {
    const number = this.parseKey(parentKey);
    if (!number.ok) {
      return number;
    }
    const page = parsePageCursor(cursor);
    if (!page.ok) {
      return page;
    }
    const response = await this.get(
      `${this.repoPath}/issues/${number.value}/sub_issues`,
      IssueListSchema,
      { per_page: TICKET_DEFAULT_PAGE_SIZE, page: page.value.page },
    );
    if (!response.ok) {
      return response;
    }
    const issues = await this.hydrateAll(response.value, filter ?? { parentKey }, false);
    if (!issues.ok) {
      return issues;
    }
    const hasMore = response.value.length >= TICKET_DEFAULT_PAGE_SIZE;
    return ok({ issues: issues.value, ...followingPage(page.value.page, null, hasMore) });
  }

  private mapIssue(raw: GitHubIssue, project: ProjectStatus | null): Result<ReadIssue> {
    const updated = canonicalTimestamp(raw.updated_at);
    if (!updated.ok) {
      return updated;
    }
    const labels = labelNames(raw);
    const rawBody = raw.body ?? '';
    const parent = raw.parent_issue_url === undefined || raw.parent_issue_url === null
      ? null
      : /\/issues\/(\d+)$/.exec(raw.parent_issue_url);
    const projectStatus = project?.statusName ?? null;
    return ok({
      rawUpdated: raw.updated_at,
      rawBody,
      rawState: raw.state,
      projectItem: project,
      issue: {
        provider: GITHUB_ISSUES_PROVIDER_ID,
        externalId: raw.node_id,
        externalKey: `#${raw.number}`,
        url: raw.html_url,
        kind: raw.type?.name ?? 'issue',
        title: raw.title,
        statusCategory: mapGitHubStatus(
          raw.state,
          raw.state_reason ?? null,
          labels,
          projectStatus,
          this.deps.statusConfig,
        ),
        providerStatus:
          projectStatus ??
          (raw.state === 'closed' ? `closed:${raw.state_reason ?? 'completed'}` : 'open'),
        parentKey: parent === null ? null : `#${parent[1] ?? ''}`,
        labels,
        assignee: raw.assignee?.login ?? null,
        iteration: raw.milestone === undefined || raw.milestone === null ? null : milestoneIteration(raw.milestone),
        renderedBodyMd: splitIdempotencyMarker(rawBody).body,
        updatedAt: updated.value,
        providerMeta: { issueNumber: raw.number, updated: raw.updated_at },
      },
    });
  }

  private mapComment(key: string, raw: GitHubComment): Result<TicketComment> {
    const created = canonicalTimestamp(raw.created_at);
    if (!created.ok) {
      return created;
    }
    return ok({
      provider: GITHUB_ISSUES_PROVIDER_ID,
      externalId: String(raw.id),
      issueKey: key,
      author: raw.user?.login ?? null,
      createdAt: created.value,
      bodyMd: splitIdempotencyMarker(raw.body ?? '').body,
    });
  }

  private checkBaseRevision(key: string, baseRev: unknown, current: ReadIssue): Result<void> {
    const planned = revisionText(baseRev);
    if (planned === current.rawUpdated || planned === current.issue.updatedAt) {
      return ok(undefined);
    }
    return baseRevisionConflict(key, current.issue.updatedAt);
  }

  private async findComment(key: string, issueKey: string): Promise<Result<TicketComment | null>> {
    const number = this.parseKey(issueKey);
    if (!number.ok) {
      return number;
    }
    let page = parsePageCursor(null);
    for (;;) {
      if (!page.ok) {
        return page;
      }
      const response = await this.get(
        `${this.repoPath}/issues/${number.value}/comments`,
        CommentListSchema,
        { per_page: TICKET_DEFAULT_PAGE_SIZE, page: page.value.page },
      );
      if (!response.ok) {
        return response;
      }
      const found = response.value.find(
        (comment) => splitIdempotencyMarker(comment.body ?? '').key === key,
      );
      if (found !== undefined) {
        return this.mapComment(issueKey, found);
      }
      const next = followingPage(
        page.value.page,
        null,
        response.value.length >= TICKET_DEFAULT_PAGE_SIZE,
      );
      if (next.truncated) {
        return err(
          appError('unavailable', 'the comment listing was cut short before the marker was found', {
            issueKey,
          }),
        );
      }
      if (next.nextCursor === null) {
        return ok(null);
      }
      page = parsePageCursor(next.nextCursor);
    }
  }

  private async scanForIssue(
    key: string,
    scope: { readonly container: string; readonly title: string; readonly since: string },
  ): Promise<Result<TicketIssue | null>> {
    if (Number.isNaN(Date.parse(scope.since))) {
      return err(appError('validation_failed', 'the recovery window start is not a timestamp'));
    }
    let page = parsePageCursor(null);
    for (;;) {
      if (!page.ok) {
        return page;
      }
      const response = await this.get(`${this.repoPath}/issues`, IssueListSchema, {
        state: 'all',
        since: toIso(new Date(Date.parse(scope.since))),
        sort: 'created',
        direction: 'desc',
        per_page: TICKET_DEFAULT_PAGE_SIZE,
        page: page.value.page,
      });
      if (!response.ok) {
        return response;
      }
      const found = response.value.find(
        (raw) => raw.pull_request === undefined && splitIdempotencyMarker(raw.body ?? '').key === key,
      );
      if (found !== undefined) {
        const read = await this.hydrate(found);
        return read.ok ? ok(read.value.issue) : read;
      }
      const next = followingPage(
        page.value.page,
        null,
        response.value.length >= TICKET_DEFAULT_PAGE_SIZE,
      );
      if (next.truncated) {
        return err(
          appError('unavailable', 'the issue scan was cut short before it covered the window', {
            container: scope.container,
          }),
        );
      }
      if (next.nextCursor === null) {
        return ok(null);
      }
      page = parsePageCursor(next.nextCursor);
    }
  }

  private planTransition(
    key: string,
    transition: TicketTransition,
    current: ReadIssue,
  ): Result<{
    readonly patch: Record<string, unknown>;
    readonly project: { readonly itemId: string; readonly optionId: string } | null;
  }> {
    const config = this.deps.statusConfig;
    const category = transition.toCategory;
    const patch: Record<string, unknown> = {};
    const closing = category === 'done' || category === 'canceled';
    if (closing) {
      patch['state'] = 'closed';
      patch['state_reason'] = category === 'canceled' ? 'not_planned' : 'completed';
    } else if (current.rawState === 'closed') {
      patch['state'] = 'open';
      patch['state_reason'] = 'reopened';
    }
    let project: { readonly itemId: string; readonly optionId: string } | null = null;
    if (config.project !== undefined) {
      const candidates = config.project.options.filter((option) => option.category === category);
      if (candidates.length > 1) {
        return err(
          appError('validation_failed', 'several project statuses match the category; name one', {
            key,
            toCategory: category,
          }),
        );
      }
      const option = candidates[0];
      if (option !== undefined && current.projectItem !== null) {
        project = { itemId: current.projectItem.itemId, optionId: option.optionId };
      } else if (option !== undefined && (category === 'in_progress' || category === 'review')) {
        return err(
          appError('precondition_failed', 'the issue is not on the configured project board', {
            key,
            toCategory: category,
            reason: 'missing_project_item',
          }),
        );
      } else if (option === undefined && !closing && category !== 'todo') {
        return err(
          appError('precondition_failed', 'no project status reaches the requested category', {
            key,
            toCategory: category,
          }),
        );
      }
    } else if (category === 'in_progress' || category === 'review') {
      const wanted = category === 'review' ? config.reviewLabel : config.inProgressLabel;
      if (wanted === undefined) {
        return err(
          appError('precondition_failed', 'no label is configured for the requested category', {
            key,
            toCategory: category,
          }),
        );
      }
    }
    if (config.project === undefined) {
      const managed = [config.inProgressLabel, config.reviewLabel].filter(
        (label): label is string => label !== undefined,
      );
      const wanted =
        category === 'review'
          ? config.reviewLabel
          : category === 'in_progress'
            ? config.inProgressLabel
            : undefined;
      const kept = current.issue.labels.filter(
        (label) => !managed.some((name) => lower(name) === lower(label)),
      );
      const next = wanted === undefined ? kept : [...kept, wanted];
      const changed =
        next.length !== current.issue.labels.length ||
        next.some((label) => !current.issue.labels.includes(label));
      if (changed) {
        patch['labels'] = next;
      }
    }
    return ok({ patch, project });
  }

  private async setProjectStatus(target: {
    readonly itemId: string;
    readonly optionId: string;
  }): Promise<Result<void>> {
    const project = this.deps.statusConfig.project;
    if (project === undefined) {
      return ok(undefined);
    }
    const out = await this.deps.gh.exec(
      [
        'api',
        'graphql',
        '-f',
        `query=${UPDATE_PROJECT_ITEM_STATUS_MUTATION}`,
        '-f',
        `projectId=${project.projectId}`,
        '-f',
        `itemId=${target.itemId}`,
        '-f',
        `fieldId=${project.statusFieldId}`,
        '-f',
        `optionId=${target.optionId}`,
      ],
      { action: 'ticket.issue.transition' },
    );
    return out.ok ? ok(undefined) : err(mapGhFailure(out.error, 'graphql', true));
  }
}

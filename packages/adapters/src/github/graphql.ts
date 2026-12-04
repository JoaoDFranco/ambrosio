// SPDX-License-Identifier: Apache-2.0
// Batched GraphQL pull request snapshots through `gh api graphql`. Returns raw typed data only:
// derived states and per-person aggregation belong to the callers.

import { Type, type Static } from '@sinclair/typebox';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { parseJsonWith, requirePositiveInteger, splitRepo, type GhCli } from './gh.js';

export const GRAPHQL_BATCH_SIZE = 10;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

const ActorSchema = Type.Union([Type.Object({ login: Type.String() }), Type.Null()]);
const CommitRefSchema = Type.Union([Type.Object({ oid: Type.String() }), Type.Null()]);

const PageInfoSchema = Type.Object({
  hasNextPage: Type.Boolean(),
  endCursor: Type.Union([Type.String(), Type.Null()]),
});

function connection<T extends ReturnType<typeof Type.Object>>(node: T) {
  return Type.Object({ nodes: Type.Array(node), pageInfo: PageInfoSchema });
}

export const GraphqlCommitSchema = Type.Object({
  commit: Type.Object({
    oid: Type.String(),
    messageHeadline: Type.String(),
    committedDate: Type.String(),
  }),
});

export const GraphqlTimelineItemSchema = Type.Object({
  __typename: Type.String(),
  createdAt: Type.Optional(Type.String()),
  beforeCommit: Type.Optional(CommitRefSchema),
  afterCommit: Type.Optional(CommitRefSchema),
});

export const GraphqlReviewSchema = Type.Object({
  databaseId: Type.Union([Type.Integer(), Type.Null()]),
  state: Type.String(),
  body: Type.String(),
  submittedAt: Type.Union([Type.String(), Type.Null()]),
  commit: CommitRefSchema,
  author: ActorSchema,
});

export const GraphqlThreadCommentSchema = Type.Object({
  databaseId: Type.Union([Type.Integer(), Type.Null()]),
  body: Type.String(),
  author: ActorSchema,
});

export const GraphqlThreadSchema = Type.Object({
  id: Type.String(),
  path: Type.Union([Type.String(), Type.Null()]),
  line: Type.Union([Type.Integer(), Type.Null()]),
  isResolved: Type.Boolean(),
  isOutdated: Type.Boolean(),
  comments: Type.Object({ nodes: Type.Array(GraphqlThreadCommentSchema) }),
});

export const GraphqlCommentSchema = Type.Object({
  databaseId: Type.Union([Type.Integer(), Type.Null()]),
  body: Type.String(),
  createdAt: Type.String(),
  author: ActorSchema,
});

export const GraphqlFileSchema = Type.Object({
  path: Type.String(),
  additions: Type.Integer({ minimum: 0 }),
  deletions: Type.Integer({ minimum: 0 }),
  changeType: Type.String(),
});

export const GraphqlRollupContextSchema = Type.Object({
  __typename: Type.String(),
  name: Type.Optional(Type.String()),
  status: Type.Optional(Type.String()),
  conclusion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  detailsUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  isRequired: Type.Optional(Type.Boolean()),
  context: Type.Optional(Type.String()),
  state: Type.Optional(Type.String()),
  targetUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const HeadCommitSchema = Type.Object({
  nodes: Type.Array(
    Type.Object({
      commit: Type.Object({
        oid: Type.String(),
        statusCheckRollup: Type.Union([
          Type.Object({
            state: Type.String(),
            contexts: Type.Object({ nodes: Type.Array(GraphqlRollupContextSchema) }),
          }),
          Type.Null(),
        ]),
      }),
    }),
  ),
});

export const GraphqlPrNodeSchema = Type.Object({
  number: Type.Integer({ minimum: 1 }),
  title: Type.String(),
  body: Type.String(),
  state: Type.String(),
  isDraft: Type.Boolean(),
  url: Type.String(),
  createdAt: Type.String(),
  mergedAt: Type.Union([Type.String(), Type.Null()]),
  closedAt: Type.Union([Type.String(), Type.Null()]),
  headRefName: Type.String(),
  baseRefName: Type.String(),
  headRefOid: Type.String(),
  baseRefOid: Type.String(),
  mergeable: Type.String(),
  mergeStateStatus: Type.String(),
  reviewDecision: Type.Union([Type.String(), Type.Null()]),
  author: ActorSchema,
  labels: Type.Object({ nodes: Type.Array(Type.Object({ name: Type.String() })) }),
  headCommit: HeadCommitSchema,
  commits: connection(GraphqlCommitSchema),
  timelineItems: connection(GraphqlTimelineItemSchema),
  reviews: connection(GraphqlReviewSchema),
  reviewThreads: connection(GraphqlThreadSchema),
  comments: connection(GraphqlCommentSchema),
  files: connection(GraphqlFileSchema),
});
export type GraphqlPrNode = Static<typeof GraphqlPrNodeSchema>;

const ErrorsEnvelopeSchema = Type.Object({
  data: Type.Optional(Type.Unknown()),
  errors: Type.Optional(Type.Array(Type.Unknown())),
});

const SnapshotResponseSchema = Type.Object({
  data: Type.Object({
    repository: Type.Union([
      Type.Record(Type.String(), Type.Union([GraphqlPrNodeSchema, Type.Null()])),
      Type.Null(),
    ]),
  }),
});

type PagedName = 'commits' | 'timelineItems' | 'reviews' | 'reviewThreads' | 'comments' | 'files';

const PAGED: readonly PagedName[] = [
  'commits',
  'timelineItems',
  'reviews',
  'reviewThreads',
  'comments',
  'files',
];

const NODE_SELECTION: Readonly<Record<PagedName, string>> = {
  commits: 'commit { oid messageHeadline committedDate }',
  timelineItems:
    '__typename ... on HeadRefForcePushedEvent { createdAt beforeCommit { oid } afterCommit { oid } }',
  reviews: 'databaseId state body submittedAt commit { oid } author { login }',
  reviewThreads:
    'id path line isResolved isOutdated comments(first: 50) { nodes { databaseId body author { login } } }',
  comments: 'databaseId body createdAt author { login }',
  files: 'path additions deletions changeType',
};

const CONNECTION_ARGS: Readonly<Record<PagedName, string>> = {
  commits: `first: ${PAGE_SIZE}`,
  timelineItems: `first: ${PAGE_SIZE}, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]`,
  reviews: `first: ${PAGE_SIZE}`,
  reviewThreads: `first: ${PAGE_SIZE}`,
  comments: `first: ${PAGE_SIZE}`,
  files: `first: ${PAGE_SIZE}`,
};

function connectionSelection(name: PagedName, after: boolean): string {
  const args = `${CONNECTION_ARGS[name]}${after ? ', after: $cursor' : ''}`;
  return `${name}(${args}) { nodes { ${NODE_SELECTION[name]} } pageInfo { hasNextPage endCursor } }`;
}

function prSelection(number: number): string {
  const paged = PAGED.map((name) => connectionSelection(name, false)).join(' ');
  return [
    'number title body state isDraft url createdAt mergedAt closedAt headRefName baseRefName headRefOid baseRefOid',
    'mergeable mergeStateStatus reviewDecision author { login }',
    'labels(first: 100) { nodes { name } }',
    `headCommit: commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: ${PAGE_SIZE}) { nodes { __typename ... on CheckRun { name status conclusion detailsUrl isRequired(pullRequestNumber: ${number}) } ... on StatusContext { context state targetUrl } } } } } } }`,
    paged,
  ].join(' ');
}

/** Builds the batched query: one aliased `pullRequest` selection per number. */
export function buildSnapshotQuery(numbers: readonly number[]): string {
  const aliases = numbers
    .map((number) => `pr${number}: pullRequest(number: ${number}) { ${prSelection(number)} }`)
    .join(' ');
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${aliases} } }`;
}

function buildPageQuery(number: number, name: PagedName): string {
  return `query($owner: String!, $name: String!, $cursor: String!) { repository(owner: $owner, name: $name) { pr: pullRequest(number: ${number}) { ${connectionSelection(name, true)} } } }`;
}

export const PR_SNAPSHOT_QUERY = buildSnapshotQuery([1]);

export type EtagProbe =
  { readonly kind: 'modified'; readonly etag: string } | { readonly kind: 'not_modified' };

const ETAG_PATTERN = /^(?:W\/)?"[A-Za-z0-9._+/=-]{1,128}"$/;

export class GhGraphqlClient {
  private readonly gh: GhCli;

  constructor(gh: GhCli) {
    this.gh = gh;
  }

  /** Fetches full snapshots for the numbers, ten pull requests per request, following cursors. */
  async snapshot(
    repo: string,
    numbers: readonly number[],
  ): Promise<Result<readonly GraphqlPrNode[]>> {
    const target = splitRepo(repo);
    if (!target.ok) {
      return target;
    }
    for (const number of numbers) {
      const checked = requirePositiveInteger(number, 'Pull request number');
      if (!checked.ok) {
        return checked;
      }
    }
    const unique = [...new Set(numbers)];
    const nodes: GraphqlPrNode[] = [];
    for (let start = 0; start < unique.length; start += GRAPHQL_BATCH_SIZE) {
      const batch = unique.slice(start, start + GRAPHQL_BATCH_SIZE);
      const fetched = await this.fetchBatch(target.value, batch);
      if (!fetched.ok) {
        return fetched;
      }
      for (const node of fetched.value) {
        const completed = await this.completePages(target.value, node);
        if (!completed.ok) {
          return completed;
        }
        nodes.push(completed.value);
      }
    }
    return ok(nodes);
  }

  /** Conditional REST read of one pull request: reports a fresh ETag or that nothing changed. */
  async probe(repo: string, number: number, etag: string | null): Promise<Result<EtagProbe>> {
    const target = splitRepo(repo);
    if (!target.ok) {
      return target;
    }
    const n = requirePositiveInteger(number, 'Pull request number');
    if (!n.ok) {
      return n;
    }
    const args = ['api', '--method', 'GET', '--include'];
    if (etag !== null) {
      if (!ETAG_PATTERN.test(etag)) {
        return err(appError('validation_failed', 'ETag is malformed'));
      }
      args.push('--header', `If-None-Match: ${etag}`);
    }
    args.push(`repos/${repo}/pulls/${number}`);
    const out = await this.gh.exec(args);
    if (!out.ok) {
      const excerpt = out.error.details?.['stderrExcerpt'];
      if (etag !== null && typeof excerpt === 'string' && /^\s*gh: HTTP 304\s*$/m.test(excerpt)) {
        return ok({ kind: 'not_modified' });
      }
      return out;
    }
    const headerBlock = out.value.stdout.split(/\r?\n\r?\n/, 1)[0] ?? '';
    const lines = headerBlock.split(/\r?\n/);
    if (etag !== null && /^HTTP\/\S+\s+304(?:\s|$)/.test(lines[0] ?? '')) {
      return ok({ kind: 'not_modified' });
    }
    const etagLine = lines.find((line) => /^etag:/i.test(line));
    const value = etagLine?.slice(etagLine.indexOf(':') + 1).trim() ?? '';
    if (!ETAG_PATTERN.test(value)) {
      return err(appError('schema_mismatch', 'GitHub response carried no usable ETag'));
    }
    return ok({ kind: 'modified', etag: value });
  }

  private async query(
    repo: { readonly owner: string; readonly name: string },
    query: string,
    cursor?: string,
  ): Promise<Result<string>> {
    const args = [
      'api',
      'graphql',
      '--raw-field',
      `owner=${repo.owner}`,
      '--raw-field',
      `name=${repo.name}`,
      '--raw-field',
      `query=${query}`,
    ];
    if (cursor !== undefined) {
      args.push('--raw-field', `cursor=${cursor}`);
    }
    const out = await this.gh.exec(args);
    if (!out.ok) {
      return out;
    }
    const envelope = parseJsonWith(ErrorsEnvelopeSchema, out.value.stdout, 'GraphQL response');
    if (!envelope.ok) {
      return envelope;
    }
    if (envelope.value.errors !== undefined && envelope.value.errors.length > 0) {
      return err(
        appError('external_failed', 'GitHub GraphQL returned errors', {
          errorCount: envelope.value.errors.length,
        }),
      );
    }
    return ok(out.value.stdout);
  }

  private async fetchBatch(
    repo: { readonly owner: string; readonly name: string },
    numbers: readonly number[],
  ): Promise<Result<readonly GraphqlPrNode[]>> {
    const text = await this.query(repo, buildSnapshotQuery(numbers));
    if (!text.ok) {
      return text;
    }
    const parsed = parseJsonWith(SnapshotResponseSchema, text.value, 'GraphQL snapshot');
    if (!parsed.ok) {
      return parsed;
    }
    const repository = parsed.value.data.repository;
    if (repository === null) {
      return err(appError('not_found', 'Repository was not found'));
    }
    const nodes: GraphqlPrNode[] = [];
    for (const number of numbers) {
      const node = repository[`pr${number}`];
      if (node === undefined || node === null) {
        return err(appError('not_found', 'Pull request was not found', { number }));
      }
      nodes.push(node);
    }
    return ok(nodes);
  }

  private async completePages(
    repo: { readonly owner: string; readonly name: string },
    node: GraphqlPrNode,
  ): Promise<Result<GraphqlPrNode>> {
    let current = node;
    for (const name of PAGED) {
      let info = current[name].pageInfo;
      let pages = 0;
      while (info.hasNextPage) {
        pages += 1;
        if (info.endCursor === null || pages > MAX_PAGES) {
          return err(appError('external_failed', 'GraphQL pagination did not terminate', { name }));
        }
        const text = await this.query(repo, buildPageQuery(node.number, name), info.endCursor);
        if (!text.ok) {
          return text;
        }
        const page = parseJsonWith(
          Type.Object({
            data: Type.Object({
              repository: Type.Object({
                pr: Type.Object({ [name]: PAGE_SCHEMAS[name] }),
              }),
            }),
          }),
          text.value,
          'GraphQL page',
        );
        if (!page.ok) {
          return page;
        }
        const fetched = (page.value.data.repository.pr as unknown as Record<string, unknown>)[
          name
        ] as {
          readonly nodes: readonly never[];
          readonly pageInfo: typeof info;
        };
        current = {
          ...current,
          [name]: {
            nodes: [...current[name].nodes, ...fetched.nodes],
            pageInfo: fetched.pageInfo,
          },
        };
        info = fetched.pageInfo;
      }
    }
    return ok(current);
  }
}

const PAGE_SCHEMAS = {
  commits: connection(GraphqlCommitSchema),
  timelineItems: connection(GraphqlTimelineItemSchema),
  reviews: connection(GraphqlReviewSchema),
  reviewThreads: connection(GraphqlThreadSchema),
  comments: connection(GraphqlCommentSchema),
  files: connection(GraphqlFileSchema),
} as const;

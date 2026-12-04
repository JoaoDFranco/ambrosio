// SPDX-License-Identifier: Apache-2.0
// Comment-only review posting, issue comments and labels, and the GitHubPort gateway that ties the
// gh readers and writers together. Approving, requesting changes and merging do not exist here.

import { Type } from '@sinclair/typebox';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import type {
  GitHubPort,
  GithubPrSnapshotData,
  IssueCommentLookup,
  OpenPrListEntry,
  PrRef,
  SnapshotBatchEntry,
  SnapshotBatchRequest,
  StoredPrCheck,
} from '@ambrosio/app-reviews';
import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  PR_MERGEABLE,
  PR_MERGE_STATE_STATUSES,
  PR_REVIEW_DECISIONS,
  PR_STATES,
  type PostedReviewPayload,
  type PrCiState,
  type PrMergeable,
  type PrMergeStateStatus,
  type PrReviewDecision,
  type PrStateEnum,
} from '@ambrosio/schemas';

import { parseJsonWith, requirePositiveInteger, splitRepo, type GhCli } from './gh.js';
import type { GhGraphqlClient, GraphqlPrNode } from './graphql.js';
import type { GhPrReader } from './pr-reads.js';

const CreatedSchema = Type.Object({ id: Type.Integer({ minimum: 1 }) });

const ReviewsPagesSchema = Type.Array(
  Type.Array(
    Type.Object({
      id: Type.Integer({ minimum: 1 }),
      state: Type.String(),
      body: Type.Union([Type.String(), Type.Null()]),
      commit_id: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
);

const CommentsPagesSchema = Type.Array(
  Type.Array(Type.Object({ id: Type.Integer({ minimum: 1 }), body: Type.String() })),
);

function checkRef(ref: PrRef): Result<void> {
  const repo = splitRepo(ref.repo);
  if (!repo.ok) {
    return repo;
  }
  const number = requirePositiveInteger(ref.number, 'Pull request number');
  return number.ok ? ok(undefined) : number;
}

function requireReceipt(receipt: ApprovalReceipt): Result<void> {
  return receipt.approvalId === ''
    ? err(appError('approval_required', 'A consumed approval receipt is required'))
    : ok(undefined);
}

function requireHash(payload: unknown, receipt: ApprovalReceipt, label: string): Result<void> {
  return hashPayload(payload) === receipt.payloadHash
    ? ok(undefined)
    : err(appError('approval_invalid', `${label} payload does not match the approved hash`));
}

function maybeSent(code: string): boolean {
  return code === 'timeout' || code === 'external_failed';
}

export class GhReviewPoster {
  private readonly gh: GhCli;
  private readonly reader: GhPrReader;

  constructor(gh: GhCli, reader: GhPrReader) {
    this.gh = gh;
    this.reader = reader;
  }

  async createCommentReview(
    ref: PrRef,
    payload: PostedReviewPayload,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly reviewId: number }>> {
    if ((payload.event as string) !== 'COMMENT') {
      return err(appError('forbidden', 'Only comment reviews can be posted'));
    }
    const checked = checkRef(ref);
    if (!checked.ok) {
      return checked;
    }
    if (hashPayload(payload) !== receipt.payloadHash) {
      return err(appError('approval_invalid', 'Review payload does not match the approved hash'));
    }
    const head = await this.reader.headSha(ref.repo, ref.number);
    if (!head.ok) {
      return head;
    }
    if (head.value !== payload.commit_id) {
      return err(
        appError('stale', 'The pull request head moved since the review was drafted', {
          expected: payload.commit_id,
          current: head.value,
        }),
      );
    }
    const body = JSON.stringify({
      event: 'COMMENT',
      commit_id: payload.commit_id,
      body: payload.body,
      comments: payload.comments.map((comment) => ({
        path: comment.path,
        line: comment.line,
        side: comment.side,
        body: comment.body,
        ...(comment.start_line === undefined
          ? {}
          : { start_line: comment.start_line, start_side: comment.side }),
      })),
    });
    const posted = await this.gh.exec(
      ['api', '--method', 'POST', '--input', '-', `repos/${ref.repo}/pulls/${ref.number}/reviews`],
      { stdin: body, action: 'github.review.colleague' },
    );
    if (posted.ok) {
      const created = parseJsonWith(CreatedSchema, posted.value.stdout, 'review response');
      if (created.ok) {
        return ok({ reviewId: created.value.id });
      }
      return this.recover(ref, payload);
    }
    if (!maybeSent(posted.error.code)) {
      return posted;
    }
    return this.recover(ref, payload);
  }

  private async recover(
    ref: PrRef,
    payload: PostedReviewPayload,
  ): Promise<Result<{ readonly reviewId: number }>> {
    const listed = await this.gh.exec([
      'api',
      '--method',
      'GET',
      '--paginate',
      '--slurp',
      `repos/${ref.repo}/pulls/${ref.number}/reviews`,
    ]);
    if (listed.ok) {
      const pages = parseJsonWith(ReviewsPagesSchema, listed.value.stdout, 'reviews list');
      if (pages.ok) {
        const match = pages.value
          .flat()
          .find(
            (review) =>
              review.commit_id === payload.commit_id &&
              review.body === payload.body &&
              review.state === 'COMMENTED',
          );
        if (match !== undefined) {
          return ok({ reviewId: match.id });
        }
      }
    }
    return err(
      appError('unknown_outcome', 'Could not confirm whether the review was posted', {
        repo: ref.repo,
        number: ref.number,
      }),
    );
  }
}

const TICKET_KEY_PATTERN = /\b[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*\b/g;

function oneOf<T extends string>(values: readonly T[], value: string, label: string): Result<T> {
  const found = values.find((candidate) => candidate === value);
  return found === undefined
    ? err(appError('schema_mismatch', `${label} has an unknown value`))
    : ok(found);
}

const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

function collectChecks(node: GraphqlPrNode): readonly StoredPrCheck[] {
  const head = node.headCommit.nodes[0];
  const rollup = head?.commit.statusCheckRollup ?? null;
  if (head === undefined || rollup === null) {
    return [];
  }
  const checks: StoredPrCheck[] = [];
  for (const context of rollup.contexts.nodes) {
    if (context.__typename === 'CheckRun' && context.name !== undefined) {
      checks.push({
        sha: head.commit.oid,
        name: context.name,
        status: context.status ?? null,
        conclusion: context.conclusion ?? null,
        required: context.isRequired ?? false,
        url: context.detailsUrl ?? null,
      });
    } else if (context.context !== undefined) {
      checks.push({
        sha: head.commit.oid,
        name: context.context,
        status:
          context.state === 'PENDING' || context.state === 'EXPECTED' ? 'IN_PROGRESS' : 'COMPLETED',
        conclusion: context.state === undefined ? null : context.state,
        required: false,
        url: context.targetUrl ?? null,
      });
    }
  }
  return checks;
}

function deriveCi(checks: readonly StoredPrCheck[]): {
  readonly state: PrCiState;
  readonly failing: readonly { readonly name: string; readonly excerpt: string }[];
} {
  const failing = checks
    .filter(
      (check) =>
        check.conclusion !== null &&
        (FAILING_CONCLUSIONS.has(check.conclusion) ||
          check.conclusion === 'ERROR' ||
          (check.status === 'COMPLETED' && check.conclusion === 'FAILURE')),
    )
    .map((check) => ({ name: check.name, excerpt: '' }));
  if (failing.length > 0) {
    return { state: 'failing', failing };
  }
  const pending = checks.some((check) => check.status !== 'COMPLETED');
  return { state: pending ? 'pending' : 'passing', failing: [] };
}

/** Maps raw GraphQL data onto the data the sync engine persists. */
export function toSnapshotData(
  repo: string,
  node: GraphqlPrNode,
  etag: string,
): Result<GithubPrSnapshotData> {
  const state = oneOf<PrStateEnum>(PR_STATES, node.state, 'Pull request state');
  const mergeable = oneOf<PrMergeable>(PR_MERGEABLE, node.mergeable, 'Mergeable state');
  const mergeState = oneOf<PrMergeStateStatus>(
    PR_MERGE_STATE_STATUSES,
    node.mergeStateStatus,
    'Merge state status',
  );
  if (!state.ok) {
    return state;
  }
  if (!mergeable.ok) {
    return mergeable;
  }
  if (!mergeState.ok) {
    return mergeState;
  }
  let reviewDecision: PrReviewDecision | null = null;
  if (node.reviewDecision !== null) {
    const decision = oneOf<PrReviewDecision>(
      PR_REVIEW_DECISIONS,
      node.reviewDecision,
      'Review decision',
    );
    if (!decision.ok) {
      return decision;
    }
    reviewDecision = decision.value;
  }
  const checks = collectChecks(node);
  const ci = deriveCi(checks);
  const unresolvedThreads = node.reviewThreads.nodes.filter((thread) => !thread.isResolved).length;
  const ticketKeys = [
    ...new Set(`${node.title}\n${node.headRefName}\n${node.body}`.match(TICKET_KEY_PATTERN) ?? []),
  ];
  return ok({
    snapshot: {
      pr: {
        repo,
        number: node.number,
        title: node.title,
        createdAt: node.createdAt,
        authoredByAgent: false,
        state: state.value,
        draft: node.isDraft,
        mergeable: mergeable.value,
        mergeStateStatus: mergeState.value,
        reviewDecision,
        ci: { state: ci.state, failing: [...ci.failing] },
        unresolvedThreads,
        ticketKeys,
        workItemExternalKey: ticketKeys[0] ?? null,
      },
      dependencies: [],
      blockedBy: [],
    },
    headSha: node.headRefOid,
    baseRef: node.baseRefName,
    headRef: node.headRefName,
    mergedAt: node.mergedAt,
    closedAt: node.closedAt,
    body: node.body,
    etag,
    reviews: node.reviews.nodes.flatMap((review) =>
      review.databaseId === null
        ? []
        : [
            {
              githubReviewId: review.databaseId,
              state: review.state,
              body: review.body,
              commitId: review.commit?.oid ?? null,
              submittedAt: review.submittedAt,
            },
          ],
    ),
    threads: node.reviewThreads.nodes.map((thread) => ({
      threadId: thread.id,
      path: thread.path,
      line: thread.line,
      resolved: thread.isResolved,
      outdated: thread.isOutdated,
      comments: thread.comments.nodes,
    })),
    checks,
    labels: node.labels.nodes.map((label) => label.name),
    deploymentSignals: [],
  });
}

export class GhGitHubGateway implements GitHubPort {
  private readonly poster: GhReviewPoster;
  private readonly gh: GhCli;
  private readonly reader: GhPrReader;
  private readonly graphql: GhGraphqlClient;

  constructor(gh: GhCli, reader: GhPrReader, graphql: GhGraphqlClient) {
    this.gh = gh;
    this.reader = reader;
    this.graphql = graphql;
    this.poster = new GhReviewPoster(gh, reader);
  }

  async fetchSnapshotBatch(
    repo: string,
    requests: readonly SnapshotBatchRequest[],
  ): Promise<Result<readonly SnapshotBatchEntry[]>> {
    const etags = new Map<number, string>();
    const unchanged = new Set<number>();
    for (const request of requests) {
      const probed = await this.graphql.probe(repo, request.number, request.etag);
      if (!probed.ok) {
        return probed;
      }
      if (probed.value.kind === 'not_modified') {
        unchanged.add(request.number);
      } else {
        etags.set(request.number, probed.value.etag);
      }
    }
    const changedNumbers = requests
      .map((request) => request.number)
      .filter((number) => !unchanged.has(number));
    const nodes = await this.graphql.snapshot(repo, changedNumbers);
    if (!nodes.ok) {
      return nodes;
    }
    const byNumber = new Map(nodes.value.map((node) => [node.number, node] as const));
    const entries: SnapshotBatchEntry[] = [];
    for (const request of requests) {
      if (unchanged.has(request.number)) {
        entries.push({ kind: 'not_modified', number: request.number });
        continue;
      }
      const node = byNumber.get(request.number);
      const etag = etags.get(request.number);
      if (node === undefined || etag === undefined) {
        return err(appError('external_failed', 'Snapshot is missing a requested pull request'));
      }
      const data = toSnapshotData(repo, node, etag);
      if (!data.ok) {
        return data;
      }
      entries.push({ kind: 'modified', number: request.number, data: data.value });
    }
    return ok(entries);
  }

  async fetchPr(repo: string, number: number): Promise<Result<GithubPrSnapshotData>> {
    const batch = await this.fetchSnapshotBatch(repo, [{ number, etag: null }]);
    if (!batch.ok) {
      return batch;
    }
    const entry = batch.value[0];
    if (entry === undefined || entry.kind !== 'modified') {
      return err(appError('external_failed', 'Pull request snapshot was not returned'));
    }
    return ok(entry.data);
  }

  async listOpenPrs(repo: string): Promise<Result<readonly OpenPrListEntry[]>> {
    const listed = await this.reader.list(repo, { state: 'open' });
    if (!listed.ok) {
      return listed;
    }
    return ok(listed.value.map((entry) => ({ repo, number: entry.number })));
  }

  async findIssueCommentByMarker(
    ref: PrRef,
    marker: string,
  ): Promise<Result<IssueCommentLookup | null>> {
    const checked = checkRef(ref);
    if (!checked.ok) {
      return checked;
    }
    if (marker.length === 0) {
      return err(appError('validation_failed', 'Marker must not be empty'));
    }
    const out = await this.gh.exec([
      'api',
      '--method',
      'GET',
      '--paginate',
      '--slurp',
      `repos/${ref.repo}/issues/${ref.number}/comments`,
    ]);
    if (!out.ok) {
      return out;
    }
    const pages = parseJsonWith(CommentsPagesSchema, out.value.stdout, 'issue comments');
    if (!pages.ok) {
      return pages;
    }
    const found = pages.value.flat().find((comment) => comment.body.includes(marker));
    return ok(found === undefined ? null : { id: found.id, body: found.body });
  }

  async postIssueComment(
    ref: PrRef,
    body: string,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly commentId: number }>> {
    const checked = checkRef(ref);
    if (!checked.ok) {
      return checked;
    }
    const approved = requireReceipt(receipt);
    if (!approved.ok) {
      return approved;
    }
    const bound = requireHash(
      { destination: { repo: ref.repo, number: ref.number }, body },
      receipt,
      'Comment',
    );
    if (!bound.ok) {
      return bound;
    }
    const out = await this.gh.exec(
      [
        'api',
        '--method',
        'POST',
        '--input',
        '-',
        `repos/${ref.repo}/issues/${ref.number}/comments`,
      ],
      { stdin: JSON.stringify({ body }), action: 'github.comment.blockers' },
    );
    if (!out.ok) {
      return this.unknownIfSent(out.error);
    }
    const created = parseJsonWith(CreatedSchema, out.value.stdout, 'comment response');
    return created.ok ? ok({ commentId: created.value.id }) : created;
  }

  async addLabel(ref: PrRef, label: string, receipt: ApprovalReceipt): Promise<Result<void>> {
    const checked = checkRef(ref);
    if (!checked.ok) {
      return checked;
    }
    const approved = requireReceipt(receipt);
    if (!approved.ok) {
      return approved;
    }
    if (label.length === 0 || label.length > 50 || label.includes('\0')) {
      return err(appError('validation_failed', 'Label is invalid'));
    }
    const bound = requireHash(
      { destination: { repo: ref.repo, number: ref.number }, label },
      receipt,
      'Label',
    );
    if (!bound.ok) {
      return bound;
    }
    const out = await this.gh.exec(
      ['api', '--method', 'POST', '--input', '-', `repos/${ref.repo}/issues/${ref.number}/labels`],
      { stdin: JSON.stringify({ labels: [label] }), action: 'github.comment.blockers' },
    );
    return out.ok ? ok(undefined) : this.unknownIfSent(out.error);
  }

  createCommentReview(
    ref: PrRef,
    payload: PostedReviewPayload,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly reviewId: number }>> {
    return this.poster.createCommentReview(ref, payload, receipt);
  }

  private unknownIfSent(error: AppError): Result<never> {
    if (error.code === 'timeout') {
      return err(appError('unknown_outcome', 'Could not confirm whether the write was applied'));
    }
    return err(error);
  }
}

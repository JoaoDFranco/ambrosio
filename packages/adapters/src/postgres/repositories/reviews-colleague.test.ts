// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { StoredReviewCommentDraft } from '@ambrosio/app-reviews';
import type { ColleagueReviewBrief } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { rolledBackAs } from './repository-db-test.js';
import { PgColleagueReviewRepository } from './reviews-colleague.js';
import { PgReviewRepository } from './reviews-findings.js';
import { PgPrRepository } from './reviews-prs.js';
import { RepositoryFailure } from './repository-support.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];
const REPO = 'example-org/example-repo';
const NOW = new Date('2030-03-01T12:00:00.000Z');
const HEAD_ONE = '1'.repeat(40);
const HEAD_TWO = '2'.repeat(40);
const HASH = `sha256:${'a'.repeat(64)}`;
const BRIEF: ColleagueReviewBrief = {
  focus: ['correctness'],
  depth: 'standard',
  tone: 'direct',
  commentBudget: 5,
  execution: 'off',
};

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

async function failureOf(work: Promise<unknown>): Promise<RepositoryFailure | null> {
  try {
    await work;
    return null;
  } catch (error) {
    return error instanceof RepositoryFailure ? error : null;
  }
}

function draftFor(
  externalReviewId: string,
  findingId: string,
  overrides: Partial<StoredReviewCommentDraft> = {},
): Omit<StoredReviewCommentDraft, 'id'> {
  return {
    externalReviewId,
    findingId,
    path: 'src/a.ts',
    line: 10,
    side: 'RIGHT',
    body: 'consider a guard here',
    decision: 'post',
    payloadHash: null,
    approvalToken: null,
    githubCommentId: null,
    kind: 'comment',
    inReplyToCommentId: null,
    threadId: null,
    ...overrides,
  };
}

type Seed = {
  readonly prId: string;
  readonly reviewId: string;
  readonly findingId: string;
};

async function seedReview(
  tx: Tx,
  repository: PgColleagueReviewRepository,
  number: number,
  reviewNumber: number,
): Promise<Seed> {
  const pr = await new PgPrRepository().track(tx, {
    repo: REPO,
    number,
    reason: 'colleague_review',
    syncedAt: NOW,
    nextPollAt: null,
  });
  const reviewId = uuid(reviewNumber);
  await repository.insertReview(tx, {
    id: reviewId,
    prId: pr.id,
    repo: REPO,
    number,
    headSha: HEAD_ONE,
    brief: BRIEF,
    execution: 'off',
    status: 'draft',
    round: 1,
  });
  const findingId = uuid(reviewNumber + 5000);
  await repository.replaceFindings(tx, reviewId, [
    { id: findingId, severity: 'important', path: 'src/a.ts', line: 10, finding: null },
  ]);
  return { prId: pr.id, reviewId, findingId };
}

describe('PgColleagueReviewRepository without a database', () => {
  const repository = new PgColleagueReviewRepository();
  const tx: Tx = { __brand: 'Tx' };

  it.each(['APPROVE', 'REQUEST_CHANGES'])(
    'refuses to record a %s review before any SQL runs',
    async (event) => {
      const failure = await failureOf(
        repository.recordPosted(tx, uuid(1), { postedReviewId: 7, event }),
      );
      expect(failure?.failure.code).toBe('forbidden');
    },
  );

  it('refuses a draft whose start line comes after its line before any SQL runs', async () => {
    const failure = await failureOf(
      repository.insertDraft(tx, draftFor(uuid(1), '', { line: 3, startLine: 4 })),
    );
    expect(failure?.failure.code).toBe('validation_failed');
  });

  it('refuses a draft that is posted without an approval before any SQL runs', async () => {
    const failure = await failureOf(
      repository.insertDraft(tx, draftFor(uuid(1), '', { githubCommentId: 42 })),
    );
    expect(failure?.failure.code).toBe('approval_required');
  });
});

describe.skipIf(!databaseUrl)('PgColleagueReviewRepository', () => {
  const repository = new PgColleagueReviewRepository();

  it('stores a review with its brief, round, summary and in-flight status', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { reviewId } = await seedReview(tx, repository, 701, 1);
      await repository.updateReview(tx, reviewId, {
        status: 'posting',
        summaryBody: 'summary',
        round: 2,
      });
      return repository.findById(tx, reviewId);
    });
    expect(seen?.brief).toEqual(BRIEF);
    expect(seen?.status).toBe('posting');
    expect(seen?.summaryBody).toBe('summary');
    expect(seen?.round).toBe(2);
    expect(seen?.repo).toBe(REPO);
    expect(seen?.postedReviewId).toBeNull();
  });

  it('keeps triage findings between replacements and removes the ones that are gone', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 702, 2);
      const draft = await repository.insertDraft(tx, draftFor(reviewId, findingId));
      const extra = uuid(9001);
      await repository.replaceFindings(tx, reviewId, [
        {
          id: findingId,
          severity: 'nit',
          path: 'src/a.ts',
          line: 11,
          note: 'minor',
          finding: null,
        },
        { id: extra, severity: 'important', path: 'src/b.ts', line: 2, finding: null },
      ]);
      await repository.updateFinding(tx, reviewId, extra, { disposition: 'drop' });
      const both = await repository.listFindings(tx, reviewId);
      await repository.replaceFindings(tx, reviewId, [
        { id: extra, severity: 'important', path: 'src/b.ts', line: 2, finding: null },
      ]);
      return {
        both,
        remaining: await repository.listFindings(tx, reviewId),
        draft: await repository.findDraftById(tx, draft.id),
      };
    });
    expect(seen.both).toHaveLength(2);
    expect(seen.both.find((item) => item.note === 'minor')?.severity).toBe('nit');
    expect(seen.both.find((item) => item.path === 'src/b.ts')?.disposition).toBe('drop');
    expect(seen.remaining.map((item) => item.path)).toEqual(['src/b.ts']);
    expect(seen.draft?.findingId).toBe('');
  });

  it('does not count the backing review of a colleague review as an own review round', async () => {
    const rounds = await rolledBackAs('app', async (tx) => {
      const { prId } = await seedReview(tx, repository, 703, 3);
      return new PgReviewRepository().listRounds(tx, prId);
    });
    expect(rounds).toEqual([]);
  });

  it('stores notes against the colleague review', async () => {
    const notes = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 704, 4);
      await repository.insertNote(tx, {
        reviewId,
        findingId,
        path: 'src/a.ts',
        line: 10,
        body: 'intentional',
      });
      await repository.insertNote(tx, {
        reviewId,
        findingId: null,
        path: null,
        line: null,
        body: 'general',
      });
      return repository.listNotes(tx, reviewId);
    });
    expect([...notes.map((note) => note.body)].sort()).toEqual(['general', 'intentional']);
    expect(notes.every((note) => note.reviewId === uuid(4))).toBe(true);
  });

  it('refuses a draft start line after its line when inserting and editing', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 705, 5);
      const insertFailure = await failureOf(
        repository.insertDraft(tx, draftFor(reviewId, findingId, { line: 5, startLine: 9 })),
      );
      const draft = await repository.insertDraft(
        tx,
        draftFor(reviewId, findingId, { line: 9, startLine: 5 }),
      );
      const editFailure = await failureOf(repository.updateDraft(tx, draft.id, { line: 4 }));
      return { insertFailure, editFailure };
    });
    expect(seen.insertFailure?.failure.code).toBe('validation_failed');
    expect(seen.editFailure?.failure.code).toBe('validation_failed');
  });

  it('refuses to mark a draft posted without an approval and accepts it with one', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 706, 6);
      const draft = await repository.insertDraft(tx, draftFor(reviewId, findingId));
      const refused = await failureOf(repository.markPosted(tx, draft.id, 77));
      const bound = await repository.bindApproval(tx, [draft.id], HASH, uuid(321));
      await repository.markPosted(tx, draft.id, 77);
      return {
        refused,
        bound,
        posted: await repository.findDraftById(tx, draft.id),
        ids: await repository.listPostedGithubCommentIds(tx, reviewId),
      };
    });
    expect(seen.refused?.failure.code).toBe('approval_required');
    expect(seen.bound).toBe(1);
    expect(seen.posted?.githubCommentId).toBe(77);
    expect(seen.posted?.approvalToken).toBe(uuid(321));
    expect(seen.ids).toEqual([77]);
  });

  it('voids the approvals of unposted drafts when the head commit changes and keeps posted ones', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 707, 7);
      const posted = await repository.insertDraft(tx, draftFor(reviewId, findingId));
      const pending = await repository.insertDraft(tx, draftFor(reviewId, findingId, { line: 12 }));
      await repository.bindApproval(tx, [posted.id, pending.id], HASH, uuid(322));
      await repository.markPosted(tx, posted.id, 88);
      await repository.updateReview(tx, reviewId, { payloadHash: HASH });
      await repository.updateHead(tx, reviewId, HEAD_TWO);
      return {
        review: await repository.findById(tx, reviewId),
        posted: await repository.findDraftById(tx, posted.id),
        pending: await repository.findDraftById(tx, pending.id),
      };
    });
    expect(seen.review?.headSha).toBe(HEAD_TWO);
    expect(seen.review?.payloadHash).toBeNull();
    expect(seen.pending?.approvalToken).toBeNull();
    expect(seen.pending?.payloadHash).toBeNull();
    expect(seen.posted?.approvalToken).toBe(uuid(322));
    expect(seen.posted?.payloadHash).toBe(HASH);
  });

  it('voids the approval of a draft whose content is edited', async () => {
    const edited = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 708, 8);
      const draft = await repository.insertDraft(tx, draftFor(reviewId, findingId));
      await repository.bindApproval(tx, [draft.id], HASH, uuid(323));
      await repository.updateDraft(tx, draft.id, { body: 'a different comment' });
      return repository.findDraftById(tx, draft.id);
    });
    expect(edited?.body).toBe('a different comment');
    expect(edited?.approvalToken).toBeNull();
  });

  it('records a posted review as a COMMENT only when every draft selected for posting is approved', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { reviewId, findingId } = await seedReview(tx, repository, 709, 9);
      const draft = await repository.insertDraft(tx, draftFor(reviewId, findingId));
      await repository.updateReview(tx, reviewId, { payloadHash: HASH });
      const unbound = await failureOf(
        repository.recordPosted(tx, reviewId, { postedReviewId: 501, event: 'COMMENT' }),
      );
      await repository.bindApproval(tx, [draft.id], HASH, uuid(324));
      await repository.recordPosted(tx, reviewId, { postedReviewId: 501, event: 'COMMENT' });
      const event = await sql<{ posted_event: string | null }>`
        SELECT posted_event FROM public.external_review WHERE id = ${reviewId}::uuid
      `.execute(txOf(tx));
      return {
        unbound,
        review: await repository.findById(tx, reviewId),
        event: event.rows[0]?.posted_event,
      };
    });
    expect(seen.unbound?.failure.code).toBe('approval_required');
    expect(seen.review?.postedReviewId).toBe(501);
    expect(seen.review?.status).toBe('posted');
    expect(seen.event).toBe('COMMENT');
  });

  it('refuses to record a posted review without its payload hash', async () => {
    const failure = await rolledBackAs('app', async (tx) => {
      const { reviewId } = await seedReview(tx, repository, 710, 10);
      return failureOf(
        repository.recordPosted(tx, reviewId, { postedReviewId: 502, event: 'COMMENT' }),
      );
    });
    expect(failure?.failure.code).toBe('approval_required');
  });

  it('remembers a posted review once per head and payload and answers the lookup', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { prId } = await seedReview(tx, repository, 711, 11);
      const key = { prId, headSha: HEAD_ONE, payloadHash: HASH };
      const missing = await repository.findPostedReview(tx, key);
      await repository.recordPostedReview(tx, { ...key, githubReviewId: 600 });
      await repository.recordPostedReview(tx, { ...key, githubReviewId: 601 });
      return {
        missing,
        found: await repository.findPostedReview(tx, key),
        otherHead: await repository.findPostedReview(tx, { ...key, headSha: HEAD_TWO }),
      };
    });
    expect(seen.missing).toBeNull();
    expect(seen.found).toEqual({ githubReviewId: 600 });
    expect(seen.otherHead).toBeNull();
  });

  it('lists fingerprints of findings that were posted and replies that were posted', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { prId, reviewId, findingId } = await seedReview(tx, repository, 712, 12);
      const comment = await repository.insertDraft(tx, draftFor(reviewId, findingId));
      const reply = await repository.insertDraft(
        tx,
        draftFor(reviewId, '', {
          kind: 'reply',
          path: '',
          inReplyToCommentId: 55,
          threadId: 'thread-9',
          body: 'thanks',
        }),
      );
      const before = await repository.listPostedFindingFingerprints(tx, prId);
      await repository.bindApproval(tx, [comment.id], HASH, uuid(325));
      await repository.markPosted(tx, comment.id, 90);
      await repository.updateDraft(tx, reply.id, {
        payloadHash: HASH,
        approvalToken: uuid(326),
        githubCommentId: 91,
      });
      return {
        before,
        after: await repository.listPostedFindingFingerprints(tx, prId),
        replies: await repository.listFollowUpReplies(tx, reviewId),
        reviews: await repository.listReviewsByPrId(tx, prId),
      };
    });
    expect(seen.before).toEqual([]);
    expect(seen.after).toEqual([uuid(5012)]);
    expect(seen.replies).toHaveLength(1);
    expect(seen.replies[0]).toMatchObject({ threadId: 'thread-9', commentId: 91, body: 'thanks' });
    expect(seen.reviews).toHaveLength(1);
  });

  it('replaces learning candidates and reports no merge context before one is recorded', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const { prId } = await seedReview(tx, repository, 713, 13);
      const candidate = {
        kind: 'convention' as const,
        layer: 'team' as const,
        origin: 'machine' as const,
        repo: REPO,
        path: 'src/a.ts',
        mergeSha: HEAD_ONE,
        pullRequestRef: `${REPO}#713`,
        hunkId: 'hunk-1',
      };
      const empty = await repository.listLearningCandidates(tx, prId);
      await repository.replaceLearningCandidates(tx, prId, [
        candidate,
        { ...candidate, hunkId: 'hunk-2' },
      ]);
      await repository.replaceLearningCandidates(tx, prId, [candidate]);
      return {
        empty,
        stored: await repository.listLearningCandidates(tx, prId),
        context: await repository.getMergedPrContext(tx, prId),
      };
    });
    expect(seen.empty).toEqual([]);
    expect(seen.stored).toHaveLength(1);
    expect(seen.stored[0]?.hunkId).toBe('hunk-1');
    expect(seen.context).toBeNull();
  });

  it('reads the merge context of a merged pull request', async () => {
    const context = await rolledBackAs('app', async (tx) => {
      const { prId } = await seedReview(tx, repository, 714, 14);
      await sql`UPDATE public.pr SET merged_at = ${NOW}, state = 'MERGED' WHERE id = ${prId}::bigint`.execute(
        txOf(tx),
      );
      await sql`
        INSERT INTO public.pr_event (pr_id, kind, payload, at)
        VALUES (
          ${prId}::bigint, 'merge_context',
          ${JSON.stringify({ mergeSha: HEAD_TWO, reverted: false, writtenByMe: false, changedPaths: ['src/a.ts'], flaggedHunkIds: ['h1'] })}::jsonb,
          ${NOW}
        )
      `.execute(txOf(tx));
      return repository.getMergedPrContext(tx, prId);
    });
    expect(context?.mergeSha).toBe(HEAD_TWO);
    expect(context?.mergedAt).toBe(NOW.toISOString());
    expect([...(context?.flaggedHunkIds ?? [])]).toEqual(['h1']);
  });
});

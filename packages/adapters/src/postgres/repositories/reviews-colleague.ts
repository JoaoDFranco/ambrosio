// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository for reviews of colleagues' pull requests. A review is recorded as posted
 * only with the COMMENT event and only when every draft selected for posting carries an approval
 * bound to its payload hash; a new head commit voids the approvals of every unposted draft in the
 * same transaction. Nothing here groups, counts or scores by author or by person.
 *
 * The external review table has no columns for the round, the summary, the review payload hash,
 * the organisation flag or the in-flight statuses, so those live in the `brief` column next to
 * the brief itself. Triage findings are finding rows of a backing review whose round sits above
 * the own review rounds, because drafts and notes reference finding rows. Posted review markers,
 * learning candidates and merge context are append-only pull request events (newest wins).
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ColleagueReviewRepository,
  ExternalReviewStatus,
  FollowUpReply,
  MergedPrContext,
  StoredColleagueFinding,
  StoredExternalReview,
  StoredReviewCommentDraft,
  StoredReviewNote,
} from '@ambrosio/app-reviews';
import { ColleagueReviewBrief, ReviewFinding } from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { COLLEAGUE_BACKING_ROUND_FLOOR } from './reviews-findings.js';
import { isUuid } from './knowledge-rows.js';
import {
  decodeStored,
  isoOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

type DraftPatch = Parameters<ColleagueReviewRepository['updateDraft']>[2];
type LearningCandidate = Awaited<
  ReturnType<ColleagueReviewRepository['listLearningCandidates']>
>[number];
type TriageDecision = StoredReviewCommentDraft['decision'];

const POSTED_REVIEW_EVENT = 'colleague_review_posted';
const LEARNING_EVENT = 'colleague_learning_candidates';
const MERGE_CONTEXT_EVENT = 'merge_context';
const BACKING_POLICY_VERSION = 'colleague';
const BACKING_DIMENSION = 'colleague';
const ID_PATTERN = /^[0-9]+$/;

const EnvelopeSchema = Type.Object({
  brief: ColleagueReviewBrief,
  round: Type.Integer({ minimum: 0 }),
  summaryBody: Type.Union([Type.String(), Type.Null()]),
  payloadHash: Type.Union([Type.String(), Type.Null()]),
  isFromOrganization: Type.Boolean(),
  status: Type.Union([
    Type.Literal('draft'),
    Type.Literal('ready'),
    Type.Literal('posting'),
    Type.Literal('posted'),
    Type.Literal('unknown'),
    Type.Literal('abandoned'),
  ]),
});

const LearningCandidatesSchema = Type.Object({
  candidates: Type.Array(
    Type.Object({
      kind: Type.Union([
        Type.Literal('exemplar'),
        Type.Literal('convention'),
        Type.Literal('counter_example'),
      ]),
      layer: Type.Union([Type.Literal('team'), Type.Literal('personal')]),
      origin: Type.Union([Type.Literal('human'), Type.Literal('machine')]),
      repo: Type.String(),
      path: Type.String(),
      mergeSha: Type.String(),
      pullRequestRef: Type.String(),
      hunkId: Type.String(),
    }),
  ),
});

const MergeContextSchema = Type.Object({
  mergeSha: Type.String(),
  reverted: Type.Boolean(),
  writtenByMe: Type.Boolean(),
  changedPaths: Type.Array(Type.String()),
  flaggedHunkIds: Type.Array(Type.String()),
});

type Envelope = Static<typeof EnvelopeSchema>;

type ExternalRow = {
  id: string;
  pr_id: string;
  repo: string;
  number: number;
  review_id: string | null;
  head_sha: string;
  brief: unknown;
  execution: 'off' | 'sandboxed';
  posted_review_id: string | null;
};

type DraftRow = {
  id: string;
  external_review_id: string;
  finding_id: string | null;
  kind: 'comment' | 'reply';
  in_reply_to_comment_id: string | null;
  thread_id: string | null;
  path: string | null;
  line: number | null;
  side: 'LEFT' | 'RIGHT' | null;
  start_line: number | null;
  body: string | null;
  decision: TriageDecision | null;
  payload_hash: string | null;
  approval_token: string | null;
  github_comment_id: string | null;
  updated_at: Date;
};

type FindingRow = {
  id: string;
  severity: StoredColleagueFinding['severity'];
  path: string | null;
  line_range_start: number | null;
  evidence: {
    triage?: { disposition?: string | null; note?: string | null };
    finding?: unknown;
  } | null;
};

type NoteRow = {
  id: string;
  external_review_id: string;
  finding_id: string | null;
  path: string | null;
  line: number | null;
  body: string;
};

const EXTERNAL_SELECT = sql`
  SELECT e.id, e.pr_id, p.repo, p.number, e.review_id, e.head_sha, e.brief, e.execution,
         e.posted_review_id
  FROM public.external_review e
  JOIN public.pr p ON p.id = e.pr_id
`;

const DRAFT_COLUMNS = sql`
  d.id, d.external_review_id, d.finding_id, d.kind, d.in_reply_to_comment_id, d.thread_id, d.path,
  d.line, d.side, d.start_line, d.body, d.decision, d.payload_hash, d.approval_token,
  d.github_comment_id, d.updated_at
`;

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    return throwMapped(error);
  }
}

function columnStatus(status: ExternalReviewStatus): string {
  return status === 'posting' || status === 'unknown' ? 'ready' : status;
}

function externalFromRow(row: ExternalRow): StoredExternalReview {
  const envelope: Envelope = unwrapStored(
    decodeStored(EnvelopeSchema, row.brief, 'colleague review'),
  );
  return {
    id: row.id,
    prId: row.pr_id,
    repo: row.repo,
    number: row.number,
    headSha: row.head_sha,
    brief: envelope.brief,
    execution: row.execution,
    status: envelope.status,
    postedReviewId: row.posted_review_id === null ? null : Number(row.posted_review_id),
    summaryBody: envelope.summaryBody,
    round: envelope.round,
    payloadHash: envelope.payloadHash,
    isFromOrganization: envelope.isFromOrganization,
  };
}

function envelopeOf(review: StoredExternalReview): Envelope {
  return {
    brief: review.brief,
    round: review.round,
    summaryBody: review.summaryBody,
    payloadHash: review.payloadHash,
    isFromOrganization: review.isFromOrganization,
    status: review.status,
  };
}

function draftFromRow(row: DraftRow): StoredReviewCommentDraft {
  return {
    id: row.id,
    externalReviewId: row.external_review_id,
    findingId: row.finding_id ?? '',
    path: row.path ?? '',
    line: row.line ?? 1,
    side: row.side ?? 'RIGHT',
    ...(row.start_line === null ? {} : { startLine: row.start_line }),
    body: row.body ?? '',
    decision: row.decision ?? 'post',
    payloadHash: row.payload_hash,
    approvalToken: row.approval_token,
    githubCommentId: row.github_comment_id === null ? null : Number(row.github_comment_id),
    kind: row.kind,
    inReplyToCommentId:
      row.in_reply_to_comment_id === null ? null : Number(row.in_reply_to_comment_id),
    threadId: row.thread_id,
  };
}

function findingFromRow(row: FindingRow): StoredColleagueFinding {
  const evidence = row.evidence ?? {};
  const triage = evidence.triage ?? {};
  const raw = evidence.finding ?? null;
  const finding = raw === null ? null : unwrapStored(decodeStored(ReviewFinding, raw, 'finding'));
  return {
    id: row.id,
    severity: row.severity,
    path: row.path ?? '',
    line: row.line_range_start ?? 1,
    ...(triage.disposition === undefined || triage.disposition === null
      ? {}
      : { disposition: triage.disposition as NonNullable<StoredColleagueFinding['disposition']> }),
    ...(triage.note === undefined || triage.note === null ? {} : { note: triage.note }),
    finding,
  };
}

function validateDraftLines(line: number, startLine: number | undefined): void {
  if (startLine !== undefined && startLine > line) {
    throwFailure('validation_failed', 'a draft start line must not come after its line');
  }
}

function requireApproval(draft: {
  readonly approvalToken: string | null;
  readonly payloadHash: string | null;
}): void {
  if (draft.approvalToken === null || draft.payloadHash === null) {
    throwFailure(
      'approval_required',
      'a comment is posted only with an approval bound to its payload',
    );
  }
}

async function loadExternal(tx: Tx, id: string): Promise<ExternalRow | null> {
  if (!isUuid(id)) {
    return null;
  }
  const result = await sql<ExternalRow>`
    ${EXTERNAL_SELECT} WHERE e.id = ${id}::uuid
  `.execute(txOf(tx));
  return result.rows[0] ?? null;
}

async function backingReviewId(tx: Tx, externalReviewId: string): Promise<string> {
  const external = await loadExternal(tx, externalReviewId);
  if (external === null) {
    return throwFailure('not_found', 'colleague review does not exist');
  }
  if (external.review_id !== null) {
    return external.review_id;
  }
  const trx = txOf(tx);
  const inserted = await sql<{ id: string }>`
    INSERT INTO public.review (pr_id, round, head_sha, policy_version, status)
    SELECT ${external.pr_id}::bigint,
           COALESCE(MAX(r.round), ${COLLEAGUE_BACKING_ROUND_FLOOR - 1}) + 1,
           ${external.head_sha}, ${BACKING_POLICY_VERSION}, 'superseded'
    FROM public.review r
    WHERE r.pr_id = ${external.pr_id}::bigint AND r.round >= ${COLLEAGUE_BACKING_ROUND_FLOOR}
    RETURNING id
  `.execute(trx);
  const id = inserted.rows[0]?.id;
  if (id === undefined) {
    throw new Error('backing review missing after insert');
  }
  await sql`
    UPDATE public.external_review SET review_id = ${id}::uuid, updated_at = now()
    WHERE id = ${externalReviewId}::uuid
  `.execute(trx);
  return id;
}

async function assertPostable(tx: Tx, review: StoredExternalReview): Promise<void> {
  if (review.payloadHash === null) {
    throwFailure('approval_required', 'a review is recorded as posted only with its payload hash');
  }
  const unbound = await sql<{ id: string }>`
    SELECT id FROM public.review_comment_draft
    WHERE external_review_id = ${review.id}::uuid
      AND decision IN ('post', 'edit')
      AND (approval_token IS NULL OR payload_hash IS NULL)
    LIMIT 1
  `.execute(txOf(tx));
  if (unbound.rows.length > 0) {
    throwFailure('approval_required', 'every draft selected for posting needs a bound approval');
  }
}

async function writeExternal(tx: Tx, review: StoredExternalReview): Promise<void> {
  const envelope = JSON.stringify(envelopeOf(review));
  await sql`
    UPDATE public.external_review
    SET head_sha = ${review.headSha}, brief = ${envelope}::jsonb, execution = ${review.execution},
        status = ${columnStatus(review.status)},
        posted_review_id = ${review.postedReviewId === null ? null : String(review.postedReviewId)},
        posted_event = ${review.postedReviewId === null ? null : 'COMMENT'},
        updated_at = now()
    WHERE id = ${review.id}::uuid
  `.execute(txOf(tx));
}

async function insertDraftRow(
  tx: Tx,
  draft: Omit<StoredReviewCommentDraft, 'id'> & { readonly id?: string },
): Promise<StoredReviewCommentDraft> {
  validateDraftLines(draft.line, draft.startLine);
  if (draft.githubCommentId !== null) {
    requireApproval(draft);
  }
  const result = await sql<{ id: string }>`
    INSERT INTO public.review_comment_draft (
      id, external_review_id, finding_id, kind, in_reply_to_comment_id, thread_id, path, line, side,
      start_line, body, decision, payload_hash, approval_token, github_comment_id
    )
    VALUES (
      ${draft.id === undefined ? sql`gen_random_uuid()` : sql`${draft.id}::uuid`},
      ${draft.externalReviewId}::uuid,
      ${draft.findingId === '' ? null : draft.findingId}::uuid,
      ${draft.kind}, ${draft.inReplyToCommentId}::bigint, ${draft.threadId},
      ${draft.path === '' ? null : draft.path}, ${draft.line}, ${draft.side},
      ${draft.startLine ?? null}, ${draft.body}, ${draft.decision}, ${draft.payloadHash},
      ${draft.approvalToken}::uuid, ${draft.githubCommentId}::bigint
    )
    RETURNING id
  `.execute(txOf(tx));
  const id = result.rows[0]?.id;
  const stored = id === undefined ? null : await loadDraft(tx, id);
  if (stored === null) {
    throw new Error('draft row missing after insert');
  }
  return stored;
}

async function loadDraft(tx: Tx, draftId: string): Promise<StoredReviewCommentDraft | null> {
  if (!isUuid(draftId)) {
    return null;
  }
  const result = await sql<DraftRow>`
    SELECT ${DRAFT_COLUMNS} FROM public.review_comment_draft d WHERE d.id = ${draftId}::uuid
  `.execute(txOf(tx));
  const row = result.rows[0];
  return row === undefined ? null : draftFromRow(row);
}

function withoutStartLine(draft: StoredReviewCommentDraft): StoredReviewCommentDraft {
  const { startLine, ...rest } = draft;
  void startLine;
  return rest;
}

function contentChanged(
  current: StoredReviewCommentDraft,
  next: StoredReviewCommentDraft,
): boolean {
  return (
    current.body !== next.body ||
    current.path !== next.path ||
    current.line !== next.line ||
    current.side !== next.side ||
    current.startLine !== next.startLine ||
    current.decision !== next.decision
  );
}

export class PgColleagueReviewRepository implements ColleagueReviewRepository {
  async insertReview(
    tx: Tx,
    input: Parameters<ColleagueReviewRepository['insertReview']>[1],
  ): Promise<StoredExternalReview> {
    return guarded(async () => {
      const review: StoredExternalReview = {
        ...input,
        postedReviewId: input.postedReviewId ?? null,
        summaryBody: input.summaryBody ?? null,
        payloadHash: input.payloadHash ?? null,
        isFromOrganization: input.isFromOrganization ?? false,
      };
      if (review.postedReviewId !== null) {
        await assertPostable(tx, review);
      }
      await sql`
        INSERT INTO public.external_review (
          id, pr_id, head_sha, brief, execution, status, posted_review_id, posted_event
        )
        VALUES (
          ${review.id}::uuid, ${review.prId}::bigint, ${review.headSha},
          ${JSON.stringify(envelopeOf(review))}::jsonb, ${review.execution},
          ${columnStatus(review.status)},
          ${review.postedReviewId === null ? null : String(review.postedReviewId)},
          ${review.postedReviewId === null ? null : 'COMMENT'}
        )
      `.execute(txOf(tx));
      const stored = await loadExternal(tx, review.id);
      if (stored === null) {
        throw new Error('colleague review row missing after insert');
      }
      return externalFromRow(stored);
    });
  }

  async findById(tx: Tx, id: string): Promise<StoredExternalReview | null> {
    return guarded(async () => {
      const row = await loadExternal(tx, id);
      return row === null ? null : externalFromRow(row);
    });
  }

  async updateReview(
    tx: Tx,
    id: string,
    patch: Parameters<ColleagueReviewRepository['updateReview']>[2],
  ): Promise<void> {
    await guarded(async () => {
      const row = await loadExternal(tx, id);
      if (row === null) {
        return;
      }
      const current = externalFromRow(row);
      const headChanged = patch.headSha !== undefined && patch.headSha !== current.headSha;
      const next: StoredExternalReview = {
        ...current,
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.headSha === undefined ? {} : { headSha: patch.headSha }),
        ...(patch.postedReviewId === undefined ? {} : { postedReviewId: patch.postedReviewId }),
        ...(patch.summaryBody === undefined ? {} : { summaryBody: patch.summaryBody }),
        ...(patch.payloadHash === undefined
          ? headChanged
            ? { payloadHash: null }
            : {}
          : { payloadHash: patch.payloadHash }),
        ...(patch.round === undefined ? {} : { round: patch.round }),
      };
      if (patch.postedReviewId !== undefined && patch.postedReviewId !== null) {
        await assertPostable(tx, next);
      }
      await writeExternal(tx, next);
      if (headChanged) {
        await sql`
          UPDATE public.review_comment_draft
          SET approval_token = NULL, payload_hash = NULL, updated_at = now()
          WHERE external_review_id = ${id}::uuid AND github_comment_id IS NULL
        `.execute(txOf(tx));
      }
    });
  }

  /** Records the review as posted. Only the COMMENT event is ever recorded. */
  async recordPosted(
    tx: Tx,
    id: string,
    input: { readonly postedReviewId: number; readonly event: string },
  ): Promise<void> {
    if (input.event !== 'COMMENT') {
      throwFailure('forbidden', 'only COMMENT reviews are recorded');
    }
    await this.updateReview(tx, id, { postedReviewId: input.postedReviewId, status: 'posted' });
  }

  /** Voids the unposted draft approvals and moves the review to the new head commit. */
  async updateHead(tx: Tx, id: string, newHeadSha: string): Promise<void> {
    await this.updateReview(tx, id, { headSha: newHeadSha });
  }

  async listFindings(tx: Tx, reviewId: string): Promise<readonly StoredColleagueFinding[]> {
    return guarded(async () => {
      const external = await loadExternal(tx, reviewId);
      if (external === null || external.review_id === null) {
        return [];
      }
      const result = await sql<FindingRow>`
        SELECT f.id, f.severity, f.path, lower(f.line_range) AS line_range_start, f.evidence
        FROM public.finding f
        WHERE f.review_id = ${external.review_id}::uuid
        ORDER BY f.created_at, f.id
      `.execute(txOf(tx));
      return result.rows.map(findingFromRow);
    });
  }

  async replaceFindings(
    tx: Tx,
    reviewId: string,
    findings: readonly StoredColleagueFinding[],
  ): Promise<void> {
    await guarded(async () => {
      if (findings.some((item) => !isUuid(item.id))) {
        throwFailure('validation_failed', 'a finding id must be a uuid');
      }
      const external = await loadExternal(tx, reviewId);
      if (external === null) {
        throwFailure('not_found', 'colleague review does not exist');
      }
      const backing = await backingReviewId(tx, reviewId);
      const trx = txOf(tx);
      const ids = findings.map((item) => item.id);
      await sql`
        DELETE FROM public.finding
        WHERE review_id = ${backing}::uuid AND NOT (id = ANY(${ids}::uuid[]))
      `.execute(trx);
      for (const item of findings) {
        const evidence = JSON.stringify({
          triage: { disposition: item.disposition ?? null, note: item.note ?? null },
          finding: item.finding,
        });
        await sql`
          INSERT INTO public.finding (
            id, review_id, fingerprint, dimension, severity, path, line_range, body, evidence,
            status, head_sha, policy_version
          )
          VALUES (
            ${item.id}::uuid, ${backing}::uuid, ${item.id},
            ${item.finding?.dimension ?? BACKING_DIMENSION}, ${item.severity}, ${item.path},
            int4range(${item.line}, ${item.line}, '[]'), ${item.finding?.claim ?? null},
            ${evidence}::jsonb, 'open', ${external.head_sha}, ${BACKING_POLICY_VERSION}
          )
          ON CONFLICT (id) DO UPDATE
            SET severity = EXCLUDED.severity, path = EXCLUDED.path,
                line_range = EXCLUDED.line_range, body = EXCLUDED.body,
                evidence = EXCLUDED.evidence, dimension = EXCLUDED.dimension, updated_at = now()
            WHERE public.finding.review_id = EXCLUDED.review_id
        `.execute(trx);
      }
    });
  }

  async updateFinding(
    tx: Tx,
    reviewId: string,
    findingId: string,
    patch: Parameters<ColleagueReviewRepository['updateFinding']>[3],
  ): Promise<void> {
    await guarded(async () => {
      const findings = await this.listFindings(tx, reviewId);
      const current = findings.find((item) => item.id === findingId);
      if (current === undefined) {
        return;
      }
      const merged: StoredColleagueFinding = {
        ...current,
        ...(patch.severity === undefined ? {} : { severity: patch.severity }),
        ...(patch.path === undefined ? {} : { path: patch.path }),
        ...(patch.line === undefined ? {} : { line: patch.line }),
        ...(patch.disposition === undefined ? {} : { disposition: patch.disposition }),
        ...(patch.note === undefined ? {} : { note: patch.note }),
      };
      const evidence = JSON.stringify({
        triage: { disposition: merged.disposition ?? null, note: merged.note ?? null },
        finding: merged.finding,
      });
      await sql`
        UPDATE public.finding
        SET severity = ${merged.severity}, path = ${merged.path},
            line_range = int4range(${merged.line}, ${merged.line}, '[]'),
            evidence = ${evidence}::jsonb, updated_at = now()
        WHERE id = ${findingId}::uuid
      `.execute(txOf(tx));
    });
  }

  async insertNote(tx: Tx, note: Omit<StoredReviewNote, 'id'>): Promise<StoredReviewNote> {
    return guarded(async () => {
      const backing = await backingReviewId(tx, note.reviewId);
      const result = await sql<{ id: string }>`
        INSERT INTO public.review_note (review_id, finding_id, path, line, body)
        VALUES (
          ${backing}::uuid, ${note.findingId}::uuid, ${note.path}, ${note.line}, ${note.body}
        )
        RETURNING id
      `.execute(txOf(tx));
      const id = result.rows[0]?.id;
      if (id === undefined) {
        throw new Error('note row missing after insert');
      }
      return { ...note, id };
    });
  }

  async listNotes(tx: Tx, reviewId: string): Promise<readonly StoredReviewNote[]> {
    return guarded(async () => {
      if (!isUuid(reviewId)) {
        return [];
      }
      const result = await sql<NoteRow>`
        SELECT n.id, e.id AS external_review_id, n.finding_id, n.path, n.line, n.body
        FROM public.review_note n
        JOIN public.external_review e ON e.review_id = n.review_id
        WHERE e.id = ${reviewId}::uuid
        ORDER BY n.created_at, n.id
      `.execute(txOf(tx));
      return result.rows.map((row) => ({
        id: row.id,
        reviewId: row.external_review_id,
        findingId: row.finding_id,
        path: row.path,
        line: row.line,
        body: row.body,
      }));
    });
  }

  async listDrafts(tx: Tx, reviewId: string): Promise<readonly StoredReviewCommentDraft[]> {
    return guarded(async () => {
      if (!isUuid(reviewId)) {
        return [];
      }
      const result = await sql<DraftRow>`
        SELECT ${DRAFT_COLUMNS} FROM public.review_comment_draft d
        WHERE d.external_review_id = ${reviewId}::uuid
        ORDER BY d.created_at, d.id
      `.execute(txOf(tx));
      return result.rows.map(draftFromRow);
    });
  }

  async insertDraft(
    tx: Tx,
    draft: Omit<StoredReviewCommentDraft, 'id'> & { readonly id?: string },
  ): Promise<StoredReviewCommentDraft> {
    return guarded(() => insertDraftRow(tx, draft));
  }

  async updateDraft(tx: Tx, draftId: string, patch: DraftPatch): Promise<void> {
    await guarded(async () => {
      const current = await loadDraft(tx, draftId);
      if (current === null) {
        return;
      }
      const next: StoredReviewCommentDraft = {
        ...current,
        ...(patch.findingId === undefined ? {} : { findingId: patch.findingId }),
        ...(patch.path === undefined ? {} : { path: patch.path }),
        ...(patch.line === undefined ? {} : { line: patch.line }),
        ...(patch.side === undefined ? {} : { side: patch.side }),
        ...(patch.body === undefined ? {} : { body: patch.body }),
        ...(patch.decision === undefined ? {} : { decision: patch.decision }),
        ...(patch.payloadHash === undefined ? {} : { payloadHash: patch.payloadHash }),
        ...(patch.approvalToken === undefined ? {} : { approvalToken: patch.approvalToken }),
        ...(patch.githubCommentId === undefined ? {} : { githubCommentId: patch.githubCommentId }),
        ...(patch.threadId === undefined ? {} : { threadId: patch.threadId }),
      };
      const startLine = 'startLine' in patch ? patch.startLine : current.startLine;
      const merged: StoredReviewCommentDraft =
        startLine === undefined ? withoutStartLine(next) : { ...next, startLine };
      validateDraftLines(merged.line, merged.startLine);
      const approvalPatched = patch.approvalToken !== undefined || patch.payloadHash !== undefined;
      const voided =
        !approvalPatched && current.githubCommentId === null && contentChanged(current, merged);
      const final: StoredReviewCommentDraft = voided
        ? { ...merged, approvalToken: null, payloadHash: null }
        : merged;
      if (final.githubCommentId !== null) {
        requireApproval(final);
      }
      await sql`
        UPDATE public.review_comment_draft
        SET finding_id = ${final.findingId === '' ? null : final.findingId}::uuid,
            thread_id = ${final.threadId}, path = ${final.path === '' ? null : final.path},
            line = ${final.line}, side = ${final.side}, start_line = ${final.startLine ?? null},
            body = ${final.body}, decision = ${final.decision},
            payload_hash = ${final.payloadHash}, approval_token = ${final.approvalToken}::uuid,
            github_comment_id = ${final.githubCommentId}::bigint, updated_at = now()
        WHERE id = ${draftId}::uuid
      `.execute(txOf(tx));
    });
  }

  /** Binds one approval to the payload hash of every unposted draft in the list. */
  async bindApproval(
    tx: Tx,
    draftIds: readonly string[],
    payloadHash: string,
    token: string,
  ): Promise<number> {
    return guarded(async () => {
      const result = await sql`
        UPDATE public.review_comment_draft
        SET payload_hash = ${payloadHash}, approval_token = ${token}::uuid, updated_at = now()
        WHERE id = ANY(${[...draftIds]}::uuid[]) AND github_comment_id IS NULL
          AND decision IN ('post', 'edit')
      `.execute(txOf(tx));
      return Number(result.numAffectedRows ?? 0);
    });
  }

  /** Records the GitHub comment id of a posted draft; a draft without a bound approval is refused. */
  async markPosted(tx: Tx, draftId: string, githubCommentId: number): Promise<void> {
    await this.updateDraft(tx, draftId, { githubCommentId });
  }

  async findDraftById(tx: Tx, draftId: string): Promise<StoredReviewCommentDraft | null> {
    return guarded(() => loadDraft(tx, draftId));
  }

  async listPostedGithubCommentIds(tx: Tx, reviewId: string): Promise<readonly number[]> {
    return guarded(async () => {
      if (!isUuid(reviewId)) {
        return [];
      }
      const result = await sql<{ github_comment_id: string }>`
        SELECT github_comment_id FROM public.review_comment_draft
        WHERE external_review_id = ${reviewId}::uuid AND github_comment_id IS NOT NULL
        ORDER BY github_comment_id
      `.execute(txOf(tx));
      return result.rows.map((row) => Number(row.github_comment_id));
    });
  }

  async findPostedReview(
    tx: Tx,
    input: { readonly prId: string; readonly headSha: string; readonly payloadHash: string },
  ): Promise<{ readonly githubReviewId: number } | null> {
    if (!ID_PATTERN.test(input.prId)) {
      return null;
    }
    return guarded(async () => {
      const result = await sql<{ id: string }>`
        SELECT payload ->> 'githubReviewId' AS id
        FROM public.pr_event
        WHERE pr_id = ${input.prId}::bigint AND kind = ${POSTED_REVIEW_EVENT}
          AND payload ->> 'headSha' = ${input.headSha}
          AND payload ->> 'payloadHash' = ${input.payloadHash}
        ORDER BY id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const id = result.rows[0]?.id;
      return id === undefined ? null : { githubReviewId: Number(id) };
    });
  }

  async listReviewsByPrId(tx: Tx, prId: string): Promise<readonly StoredExternalReview[]> {
    if (!ID_PATTERN.test(prId)) {
      return [];
    }
    return guarded(async () => {
      const result = await sql<ExternalRow>`
        ${EXTERNAL_SELECT} WHERE e.pr_id = ${prId}::bigint ORDER BY e.created_at, e.id
      `.execute(txOf(tx));
      return result.rows.map(externalFromRow);
    });
  }

  async listPostedFindingFingerprints(tx: Tx, prId: string): Promise<readonly string[]> {
    if (!ID_PATTERN.test(prId)) {
      return [];
    }
    return guarded(async () => {
      const result = await sql<{ fingerprint: string }>`
        SELECT DISTINCT COALESCE(f.evidence -> 'finding' ->> 'fingerprint', f.fingerprint)
          AS fingerprint
        FROM public.review_comment_draft d
        JOIN public.external_review e ON e.id = d.external_review_id
        JOIN public.finding f ON f.id = d.finding_id
        WHERE e.pr_id = ${prId}::bigint AND d.kind = 'comment' AND d.github_comment_id IS NOT NULL
        ORDER BY 1
      `.execute(txOf(tx));
      return result.rows.map((row) => row.fingerprint);
    });
  }

  async recordPostedReview(
    tx: Tx,
    input: Parameters<ColleagueReviewRepository['recordPostedReview']>[1],
  ): Promise<void> {
    if (!ID_PATTERN.test(input.prId)) {
      return;
    }
    await guarded(async () => {
      const existing = await this.findPostedReview(tx, input);
      if (existing !== null) {
        return;
      }
      const payload = JSON.stringify({
        headSha: input.headSha,
        payloadHash: input.payloadHash,
        githubReviewId: input.githubReviewId,
      });
      await sql`
        INSERT INTO public.pr_event (pr_id, kind, payload, at)
        VALUES (${input.prId}::bigint, ${POSTED_REVIEW_EVENT}, ${payload}::jsonb, now())
      `.execute(txOf(tx));
    });
  }

  async listFollowUpReplies(tx: Tx, reviewId: string): Promise<readonly FollowUpReply[]> {
    return guarded(async () => {
      if (!isUuid(reviewId)) {
        return [];
      }
      const result = await sql<DraftRow>`
        SELECT ${DRAFT_COLUMNS} FROM public.review_comment_draft d
        WHERE d.external_review_id = ${reviewId}::uuid AND d.kind = 'reply'
          AND d.github_comment_id IS NOT NULL
        ORDER BY d.updated_at, d.id
      `.execute(txOf(tx));
      return result.rows.map((row) => ({
        threadId: row.thread_id ?? '',
        commentId: Number(row.github_comment_id),
        path: row.path,
        line: row.line,
        body: row.body ?? '',
        postedAt: isoOf(row.updated_at),
      }));
    });
  }

  async listLearningCandidates(tx: Tx, prId: string): Promise<readonly LearningCandidate[]> {
    if (!ID_PATTERN.test(prId)) {
      return [];
    }
    return guarded(async () => {
      const result = await sql<{ payload: unknown }>`
        SELECT payload FROM public.pr_event
        WHERE pr_id = ${prId}::bigint AND kind = ${LEARNING_EVENT}
        ORDER BY id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const payload = result.rows[0]?.payload;
      if (payload === undefined) {
        return [];
      }
      return unwrapStored(decodeStored(LearningCandidatesSchema, payload, 'learning candidates'))
        .candidates;
    });
  }

  async replaceLearningCandidates(
    tx: Tx,
    prId: string,
    candidates: readonly LearningCandidate[],
  ): Promise<void> {
    if (!ID_PATTERN.test(prId)) {
      return;
    }
    await guarded(async () => {
      await sql`
        INSERT INTO public.pr_event (pr_id, kind, payload, at)
        VALUES (
          ${prId}::bigint, ${LEARNING_EVENT}, ${JSON.stringify({ candidates })}::jsonb, now()
        )
      `.execute(txOf(tx));
    });
  }

  async getMergedPrContext(tx: Tx, prId: string): Promise<MergedPrContext | null> {
    if (!ID_PATTERN.test(prId)) {
      return null;
    }
    return guarded(async () => {
      const result = await sql<{
        repo: string;
        number: number;
        merged_at: Date;
        payload: unknown;
      }>`
        SELECT p.repo, p.number, p.merged_at, e.payload
        FROM public.pr p
        JOIN public.pr_event e ON e.pr_id = p.id AND e.kind = ${MERGE_CONTEXT_EVENT}
        WHERE p.id = ${prId}::bigint AND p.merged_at IS NOT NULL
        ORDER BY e.id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }
      const context = unwrapStored(decodeStored(MergeContextSchema, row.payload, 'merge context'));
      return {
        repo: row.repo,
        number: row.number,
        mergeSha: context.mergeSha,
        mergedAt: isoOf(row.merged_at),
        reverted: context.reverted,
        writtenByMe: context.writtenByMe,
        changedPaths: context.changedPaths,
        flaggedHunkIds: new Set(context.flaggedHunkIds),
      };
    });
  }
}

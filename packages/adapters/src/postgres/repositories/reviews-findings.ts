// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository for own-pull-request reviews: review rounds, findings that bind a head
 * commit and a policy version, human verdicts and fixer instructions. Nothing here groups, counts
 * or ranks by pull request author or by person.
 *
 * The review table has no column for the review mode, round cap, walkthrough or post state, and
 * its status check has no partial state. Those values are kept as append-only pull request events
 * (the newest event of a review wins). A finding keeps the full finding message in its evidence
 * column together with the posted flag, because verified is not a stored status.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ReviewRepository,
  StoredFinding,
  StoredReview,
  StoredReviewInstruction,
} from '@ambrosio/app-reviews';
import { ExplainerDocument, ReviewFinding } from '@ambrosio/schemas';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { decodeStored, throwMapped, unwrapStored } from './repository-support.js';

/** Review rows at or above this round back colleague reviews and are not own review rounds. */
export const COLLEAGUE_BACKING_ROUND_FLOOR = 1_000_000;

const META_EVENT_KIND = 'review_meta';
const DEFAULT_ROUND_CAP = 3;

type ReviewMeta = {
  readonly reviewId: string;
  readonly mode: 'standard' | 'preflight' | null;
  readonly status: StoredReview['status'];
  readonly roundCap: number;
  readonly walkthrough: StoredReview['walkthrough'];
  readonly githubPostState: StoredReview['githubPostState'];
};

type ReviewRow = {
  id: string;
  pr_id: string;
  round: number;
  head_sha: string;
  policy_version: string;
  risk_tier: string | null;
  status: string | null;
  created_at: Date;
  meta: Partial<ReviewMeta> | null;
};

type FindingRow = {
  id: string;
  review_id: string;
  evidence: { finding?: unknown; posted?: unknown } | null;
  status: string;
  human_verdict: StoredFinding['humanVerdict'];
  verdict_reason: string | null;
};

type InstructionRow = {
  id: string;
  review_id: string;
  body: string;
  classification: StoredReviewInstruction['classification'] | null;
  fixer_step_id: string | null;
  created_at: Date;
};

const REVIEW_SELECT = sql`
  SELECT r.id, r.pr_id, r.round, r.head_sha, r.policy_version, r.risk_tier, r.status, r.created_at,
    (
      SELECT e.payload
      FROM public.pr_event e
      WHERE e.pr_id = r.pr_id AND e.kind = ${META_EVENT_KIND} AND e.payload ->> 'reviewId' = r.id::text
      ORDER BY e.id DESC
      LIMIT 1
    ) AS meta
  FROM public.review r
`;

const FINDING_COLUMNS = sql`
  f.id, f.review_id, f.evidence, f.status, f.human_verdict, f.verdict_reason
`;

function storedStatus(status: StoredReview['status']): string {
  return status === 'partial' ? 'complete' : status;
}

function reviewFromRow(row: ReviewRow): StoredReview {
  const meta = row.meta ?? {};
  const status =
    meta.status ?? (row.status === 'complete' || row.status === 'failed' ? row.status : 'running');
  const walkthrough =
    meta.walkthrough === undefined || meta.walkthrough === null
      ? null
      : unwrapStored(decodeStored(ExplainerDocument, meta.walkthrough, 'review walkthrough'));
  return {
    id: row.id,
    prId: row.pr_id,
    round: row.round,
    headSha: row.head_sha,
    policyVersion: row.policy_version,
    riskTier: row.risk_tier ?? '',
    ...(meta.mode === undefined || meta.mode === null ? {} : { mode: meta.mode }),
    status,
    roundCap: meta.roundCap ?? DEFAULT_ROUND_CAP,
    walkthrough,
    githubPostState: meta.githubPostState ?? null,
    createdAt: row.created_at,
  };
}

function findingFromRow(row: FindingRow): StoredFinding {
  const evidence = row.evidence ?? {};
  const finding = unwrapStored(decodeStored(ReviewFinding, evidence.finding, 'finding'));
  return {
    id: row.id,
    reviewId: row.review_id,
    finding,
    humanVerdict: row.human_verdict,
    verdictReason: row.verdict_reason,
    posted: evidence.posted === true,
  };
}

function findingStatusColumn(finding: ReviewFinding): string {
  return finding.status === 'verified' ? 'open' : finding.status;
}

function instructionFromRow(row: InstructionRow): StoredReviewInstruction {
  return {
    id: row.id,
    reviewId: row.review_id,
    body: row.body,
    classification: row.classification as StoredReviewInstruction['classification'],
    fixerStepId: row.fixer_step_id,
    createdAt: row.created_at,
  };
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    return throwMapped(error);
  }
}

async function appendMeta(tx: Tx, prId: string, meta: ReviewMeta): Promise<void> {
  await sql`
    INSERT INTO public.pr_event (pr_id, kind, payload, at)
    VALUES (${prId}::bigint, ${META_EVENT_KIND}, ${JSON.stringify(meta)}::jsonb, now())
  `.execute(txOf(tx));
}

async function loadReview(tx: Tx, reviewId: string): Promise<StoredReview | null> {
  const result = await sql<ReviewRow>`
    ${REVIEW_SELECT} WHERE r.id = ${reviewId}::uuid
  `.execute(txOf(tx));
  const row = result.rows[0];
  return row === undefined ? null : reviewFromRow(row);
}

function metaOf(review: StoredReview): ReviewMeta {
  return {
    reviewId: review.id,
    mode: review.mode ?? null,
    status: review.status,
    roundCap: review.roundCap,
    walkthrough: review.walkthrough,
    githubPostState: review.githubPostState,
  };
}

/**
 * Marks every open finding of the pull request's own review rounds whose head commit differs from
 * the new head as stale, and returns how many findings changed.
 */
export async function markStaleForHead(tx: Tx, prId: string, newHeadSha: string): Promise<number> {
  return guarded(async () => {
    const result = await sql`
      UPDATE public.finding f
      SET status = 'stale',
          evidence = CASE
            WHEN jsonb_typeof(f.evidence -> 'finding') = 'object'
              THEN jsonb_set(f.evidence, '{finding,status}', '"stale"')
            ELSE f.evidence
          END,
          updated_at = now()
      FROM public.review r
      WHERE r.id = f.review_id
        AND r.pr_id = ${prId}::bigint
        AND r.round < ${COLLEAGUE_BACKING_ROUND_FLOOR}
        AND f.status = 'open'
        AND f.head_sha <> ${newHeadSha}
    `.execute(txOf(tx));
    return Number(result.numAffectedRows ?? 0);
  });
}

export class PgReviewRepository implements ReviewRepository {
  async insertReview(
    tx: Tx,
    review: Omit<StoredReview, 'id' | 'createdAt'>,
  ): Promise<StoredReview> {
    return guarded(async () => {
      const inserted = await sql<{ id: string }>`
        INSERT INTO public.review (pr_id, round, head_sha, policy_version, risk_tier, status)
        VALUES (
          ${review.prId}::bigint, ${review.round}, ${review.headSha}, ${review.policyVersion},
          ${review.riskTier}, ${storedStatus(review.status)}
        )
        RETURNING id
      `.execute(txOf(tx));
      const id = inserted.rows[0]?.id;
      if (id === undefined) {
        throw new Error('review row missing after insert');
      }
      await appendMeta(tx, review.prId, metaOf({ ...review, id, createdAt: new Date(0) }));
      const stored = await loadReview(tx, id);
      if (stored === null) {
        throw new Error('review row missing after insert');
      }
      return stored;
    });
  }

  async updateReview(
    tx: Tx,
    reviewId: string,
    patch: Parameters<ReviewRepository['updateReview']>[2],
  ): Promise<void> {
    await guarded(async () => {
      const current = await loadReview(tx, reviewId);
      if (current === null) {
        return;
      }
      const next: StoredReview = {
        ...current,
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.walkthrough === undefined ? {} : { walkthrough: patch.walkthrough }),
        ...(patch.githubPostState === undefined ? {} : { githubPostState: patch.githubPostState }),
        ...(patch.headSha === undefined ? {} : { headSha: patch.headSha }),
        ...(patch.round === undefined ? {} : { round: patch.round }),
      };
      await sql`
        UPDATE public.review
        SET head_sha = ${next.headSha}, round = ${next.round},
            status = ${storedStatus(next.status)}, updated_at = now()
        WHERE id = ${reviewId}::uuid
      `.execute(txOf(tx));
      if (
        patch.status !== undefined ||
        patch.walkthrough !== undefined ||
        patch.githubPostState !== undefined
      ) {
        await appendMeta(tx, current.prId, metaOf(next));
      }
    });
  }

  async findReview(tx: Tx, reviewId: string): Promise<StoredReview | null> {
    return guarded(() => loadReview(tx, reviewId));
  }

  async listRounds(tx: Tx, prId: string): Promise<readonly StoredReview[]> {
    return guarded(async () => {
      const result = await sql<ReviewRow>`
        ${REVIEW_SELECT}
        WHERE r.pr_id = ${prId}::bigint AND r.round < ${COLLEAGUE_BACKING_ROUND_FLOOR}
        ORDER BY r.round
      `.execute(txOf(tx));
      return result.rows.map(reviewFromRow);
    });
  }

  async insertFinding(tx: Tx, finding: Omit<StoredFinding, 'id'>): Promise<StoredFinding> {
    return guarded(async () => {
      const trx = txOf(tx);
      const value = finding.finding;
      const evidence = JSON.stringify({ finding: value, posted: finding.posted });
      const inserted = await sql<{ id: string }>`
        INSERT INTO public.finding (
          review_id, fingerprint, dimension, severity, path, line_range, body, evidence, status,
          human_verdict, verdict_reason, head_sha, policy_version
        )
        VALUES (
          ${finding.reviewId}::uuid, ${value.fingerprint}, ${value.dimension}, ${value.severity},
          ${value.location.path},
          int4range(${value.location.startLine}, ${value.location.endLine}, '[]'),
          ${value.claim}, ${evidence}::jsonb, ${findingStatusColumn(value)},
          ${finding.humanVerdict}, ${finding.verdictReason}, ${value.headSha},
          ${value.policyVersion}
        )
        ON CONFLICT (review_id, fingerprint) DO NOTHING
        RETURNING id
      `.execute(trx);
      const insertedId = inserted.rows[0]?.id;
      const result =
        insertedId !== undefined
          ? await sql<FindingRow>`
              SELECT ${FINDING_COLUMNS} FROM public.finding f WHERE f.id = ${insertedId}::uuid
            `.execute(trx)
          : await sql<FindingRow>`
              SELECT ${FINDING_COLUMNS} FROM public.finding f
              WHERE f.review_id = ${finding.reviewId}::uuid AND f.fingerprint = ${value.fingerprint}
            `.execute(trx);
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error('finding row missing after insert');
      }
      return findingFromRow(row);
    });
  }

  async updateFinding(
    tx: Tx,
    findingId: string,
    patch: Parameters<ReviewRepository['updateFinding']>[2],
  ): Promise<void> {
    await guarded(async () => {
      const current = await this.findFinding(tx, findingId);
      if (current === null) {
        return;
      }
      const next: StoredFinding = {
        ...current,
        ...(patch.finding === undefined ? {} : { finding: patch.finding }),
        ...(patch.humanVerdict === undefined ? {} : { humanVerdict: patch.humanVerdict }),
        ...(patch.verdictReason === undefined ? {} : { verdictReason: patch.verdictReason }),
        ...(patch.posted === undefined ? {} : { posted: patch.posted }),
      };
      const evidence = JSON.stringify({ finding: next.finding, posted: next.posted });
      await sql`
        UPDATE public.finding
        SET evidence = ${evidence}::jsonb, status = ${findingStatusColumn(next.finding)},
            severity = ${next.finding.severity}, body = ${next.finding.claim},
            human_verdict = ${next.humanVerdict}, verdict_reason = ${next.verdictReason},
            updated_at = now()
        WHERE id = ${findingId}::uuid
      `.execute(txOf(tx));
    });
  }

  async findFinding(tx: Tx, findingId: string): Promise<StoredFinding | null> {
    return guarded(async () => {
      const result = await sql<FindingRow>`
        SELECT ${FINDING_COLUMNS} FROM public.finding f WHERE f.id = ${findingId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? null : findingFromRow(row);
    });
  }

  async listFindings(tx: Tx, reviewId: string): Promise<readonly StoredFinding[]> {
    return guarded(async () => {
      const result = await sql<FindingRow>`
        SELECT ${FINDING_COLUMNS} FROM public.finding f
        WHERE f.review_id = ${reviewId}::uuid
        ORDER BY f.created_at, f.id
      `.execute(txOf(tx));
      return result.rows.map(findingFromRow);
    });
  }

  async insertInstruction(
    tx: Tx,
    instruction: Omit<StoredReviewInstruction, 'id' | 'createdAt'>,
  ): Promise<StoredReviewInstruction> {
    return guarded(async () => {
      const result = await sql<InstructionRow>`
        INSERT INTO public.review_instruction (review_id, body, classification, fixer_step_id)
        VALUES (
          ${instruction.reviewId}::uuid, ${instruction.body}, ${instruction.classification},
          ${instruction.fixerStepId}::uuid
        )
        RETURNING id, review_id, body, classification, fixer_step_id, created_at
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error('instruction row missing after insert');
      }
      return instructionFromRow(row);
    });
  }

  async listInstructions(tx: Tx, reviewId: string): Promise<readonly StoredReviewInstruction[]> {
    return guarded(async () => {
      const result = await sql<InstructionRow>`
        SELECT id, review_id, body, classification, fixer_step_id, created_at
        FROM public.review_instruction
        WHERE review_id = ${reviewId}::uuid
        ORDER BY created_at, id
      `.execute(txOf(tx));
      return result.rows.map(instructionFromRow);
    });
  }

  async updateInstruction(
    tx: Tx,
    instructionId: string,
    patch: Parameters<ReviewRepository['updateInstruction']>[2],
  ): Promise<void> {
    if (patch.fixerStepId === undefined) {
      return;
    }
    await guarded(async () => {
      await sql`
        UPDATE public.review_instruction
        SET fixer_step_id = ${patch.fixerStepId}::uuid, updated_at = now()
        WHERE id = ${instructionId}::uuid
      `.execute(txOf(tx));
    });
  }

  markStaleForHead(tx: Tx, prId: string, newHeadSha: string): Promise<number> {
    return markStaleForHead(tx, prId, newHeadSha);
  }
}

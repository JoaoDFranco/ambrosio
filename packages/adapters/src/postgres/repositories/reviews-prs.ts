// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL pull request repository on the app pool: snapshots, checks, review threads, the
 * dependency graph and the polling schedule.
 *
 * The pull request table has no column for the tracking reason, the stored snapshot envelope or the
 * unknown blocker comments, so the repository keeps them next to the row: the tracking reason and
 * blocker comment markers are append-only pull request events (the newest event wins) and the last
 * snapshot is kept inside the unused `files` column. A dependency edge whose target pull request is
 * not stored yet keeps its reference inside the `gate` column behind a reserved prefix.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  PersistSyncDependency,
  PersistSyncInput,
  PrRepository,
  StoredPr,
  StoredPrDependency,
  TrackReason,
} from '@ambrosio/app-reviews';
import { PrSnapshot, type PrDependencyKind } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { throwMapped } from './repository-support.js';

/** Stable 32-bit key of the advisory lock that serialises dependency graph changes. */
export const PR_GRAPH_LOCK_KEY = 0x50524752;

const MERGED_FOLLOW_UP_DAYS = 7;
const UNRESOLVED_REF_PREFIX = 'unresolved-ref:';
const GATE_SEPARATOR = '\u001f';
const TRACK_EVENT_KIND = 'track_reason';
const BLOCKER_EVENT_KIND = 'blocker_comment_unknown';
const ID_PATTERN = /^[0-9]+$/;
const REF_PATTERN = /^([^/\s]+\/[^#\s]+)#([1-9][0-9]*)$/;

const PR_COLUMNS = sql`
  p.id, p.repo, p.number, p.etag, p.next_poll_at, p.synced_at, p.files, p.head_sha, p.base_ref,
  p.head_ref, p.merged_at, p.closed_at, p.body, p.ci_state, p.is_tracked,
  (
    SELECT e.payload ->> 'reason'
    FROM public.pr_event e
    WHERE e.pr_id = p.id AND e.kind = ${TRACK_EVENT_KIND}
    ORDER BY e.id DESC
    LIMIT 1
  ) AS tracking_reason
`;

type PrRow = {
  id: string;
  repo: string;
  number: number;
  etag: string | null;
  next_poll_at: Date | null;
  synced_at: Date;
  files: unknown;
  head_sha: string | null;
  base_ref: string | null;
  head_ref: string | null;
  merged_at: Date | null;
  closed_at: Date | null;
  body: string | null;
  ci_state: StoredPr['ciState'];
  is_tracked: boolean;
  tracking_reason: string | null;
};

type DependencyRow = {
  id: string;
  from_pr: string;
  to_pr: string | null;
  to_repo: string | null;
  to_number: number | null;
  gate: string | null;
  kind: PrDependencyKind;
  environment: string | null;
  source: StoredPrDependency['source'];
  status: StoredPrDependency['status'];
};

const DEPENDENCY_SELECT = sql`
  SELECT d.id, d.from_pr, d.to_pr, t.repo AS to_repo, t.number AS to_number, d.gate, d.kind,
         d.environment, d.source, d.status
  FROM public.pr_dependency d
  LEFT JOIN public.pr t ON t.id = d.to_pr
`;

const TRACK_REASONS: readonly TrackReason[] = [
  'mine',
  'agent',
  'review_requested',
  'watching',
  'manual',
  'colleague_review',
];
const TRACK_REASON_SET: ReadonlySet<string> = new Set(TRACK_REASONS);

function isTrackReason(value: string | null): value is TrackReason {
  return value !== null && TRACK_REASON_SET.has(value);
}

function snapshotOf(files: unknown): StoredPr['snapshot'] {
  if (typeof files !== 'object' || files === null || Array.isArray(files)) {
    return null;
  }
  const candidate = (files as { snapshot?: unknown }).snapshot;
  return Value.Check(PrSnapshot, candidate) ? candidate : null;
}

function prFromRow(row: PrRow): StoredPr {
  const snapshot = snapshotOf(row.files);
  return {
    id: row.id,
    repo: row.repo,
    number: row.number,
    trackReason: isTrackReason(row.tracking_reason) ? row.tracking_reason : null,
    isTracked: row.is_tracked,
    etag: row.etag,
    nextPollAt: row.next_poll_at,
    syncedAt: row.synced_at,
    snapshot,
    headSha: row.head_sha,
    baseRef: row.base_ref,
    headRef: row.head_ref,
    mergedAt: row.merged_at,
    closedAt: row.closed_at,
    body: row.body,
    ciState: row.ci_state,
    unresolvedThreads: snapshot?.pr.unresolvedThreads ?? 0,
  };
}

function encodeGate(gate: string | null, unresolvedRef: string | null): string | null {
  if (unresolvedRef === null) {
    return gate;
  }
  const reference = `${UNRESOLVED_REF_PREFIX}${unresolvedRef}`;
  return gate === null ? reference : `${reference}${GATE_SEPARATOR}${gate}`;
}

function decodeGate(stored: string | null): {
  readonly gate: string | null;
  readonly unresolvedRef: string | null;
} {
  if (stored === null || !stored.startsWith(UNRESOLVED_REF_PREFIX)) {
    return { gate: stored, unresolvedRef: null };
  }
  const body = stored.slice(UNRESOLVED_REF_PREFIX.length);
  const split = body.indexOf(GATE_SEPARATOR);
  return split < 0
    ? { gate: null, unresolvedRef: body }
    : { gate: body.slice(split + 1), unresolvedRef: body.slice(0, split) };
}

function dependencyFromRow(row: DependencyRow): StoredPrDependency {
  const decoded = decodeGate(row.gate);
  const stored =
    row.to_repo !== null && row.to_number !== null ? `${row.to_repo}#${row.to_number}` : null;
  return {
    id: row.id,
    fromPrId: row.from_pr,
    toPrId: row.to_pr,
    toRef: stored ?? decoded.unresolvedRef,
    gate: decoded.gate,
    kind: row.kind,
    environment: row.environment,
    source: row.source,
    status: row.status,
  };
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    return throwMapped(error);
  }
}

/**
 * Takes the transaction-scoped lock that serialises dependency graph changes. A service takes it
 * before it reads the edges for a cycle check, so a concurrent change waits and then sees them.
 */
export async function lockGraph(tx: Tx): Promise<void> {
  await guarded(async () => {
    await sql`SELECT pg_advisory_xact_lock(${PR_GRAPH_LOCK_KEY})`.execute(txOf(tx));
  });
}

type ResolvedTarget = {
  readonly toPrId: string | null;
  readonly gate: string | null;
};

async function resolveTarget(
  tx: Tx,
  input: {
    readonly toPrId: string | null;
    readonly toRef: string | null;
    readonly gate: string | null;
  },
): Promise<ResolvedTarget> {
  let toPrId = input.toPrId;
  let unresolvedRef: string | null = null;
  if (toPrId === null && input.toRef !== null) {
    toPrId = await resolveRef(tx, input.toRef);
    unresolvedRef = toPrId === null ? input.toRef : null;
  }
  return { toPrId, gate: encodeGate(input.gate, unresolvedRef) };
}

async function resolveRef(tx: Tx, ref: string): Promise<string | null> {
  const match = REF_PATTERN.exec(ref.trim());
  if (match === null) {
    return null;
  }
  const result = await sql<{ id: string }>`
    SELECT id FROM public.pr WHERE repo = ${match[1] ?? ''} AND number = ${Number(match[2])}
  `.execute(txOf(tx));
  return result.rows[0]?.id ?? null;
}

async function insertDependencyRow(
  tx: Tx,
  input: Omit<StoredPrDependency, 'id'> & { readonly id?: string },
): Promise<StoredPrDependency> {
  const target = await resolveTarget(tx, input);
  const trx = txOf(tx);
  const explicitId = input.id === undefined ? sql`DEFAULT` : sql`${input.id}::bigint`;
  const inserted = await sql<{ id: string }>`
    INSERT INTO public.pr_dependency (id, from_pr, to_pr, gate, kind, environment, source, status)
    VALUES (
      ${explicitId}, ${input.fromPrId}::bigint, ${target.toPrId}::bigint, ${target.gate},
      ${input.kind}, ${input.environment}, ${input.source}, ${input.status}
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `.execute(trx);
  const insertedId = inserted.rows[0]?.id;
  const found =
    insertedId !== undefined
      ? await sql<DependencyRow>`${DEPENDENCY_SELECT} WHERE d.id = ${insertedId}::bigint`.execute(
          trx,
        )
      : await sql<DependencyRow>`
          ${DEPENDENCY_SELECT}
          WHERE d.from_pr = ${input.fromPrId}::bigint
            AND COALESCE(d.to_pr, 0::bigint) = COALESCE(${target.toPrId}::bigint, 0::bigint)
            AND COALESCE(d.gate, '') = COALESCE(${target.gate}::text, '')
            AND d.kind = ${input.kind}
            AND COALESCE(d.environment, '') = COALESCE(${input.environment}::text, '')
        `.execute(trx);
  const row = found.rows[0];
  if (row === undefined) {
    throw new Error('dependency row missing after insert');
  }
  return dependencyFromRow(row);
}

export class PgPrRepository implements PrRepository {
  async findById(tx: Tx, id: string): Promise<StoredPr | null> {
    if (!ID_PATTERN.test(id)) {
      return null;
    }
    return guarded(async () => {
      const result = await sql<PrRow>`
        SELECT ${PR_COLUMNS} FROM public.pr p WHERE p.id = ${id}::bigint
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? null : prFromRow(row);
    });
  }

  async findByRepoNumber(tx: Tx, repo: string, number: number): Promise<StoredPr | null> {
    return guarded(async () => {
      const result = await sql<PrRow>`
        SELECT ${PR_COLUMNS} FROM public.pr p WHERE p.repo = ${repo} AND p.number = ${number}
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? null : prFromRow(row);
    });
  }

  async listDueForPoll(tx: Tx, now: Date): Promise<readonly StoredPr[]> {
    const cutoff = new Date(now.getTime() - MERGED_FOLLOW_UP_DAYS * 24 * 60 * 60 * 1000);
    return guarded(async () => {
      const result = await sql<PrRow>`
        SELECT ${PR_COLUMNS}
        FROM public.pr p
        WHERE p.is_tracked
          AND p.next_poll_at IS NOT NULL
          AND p.next_poll_at <= ${now}
          AND (p.merged_at IS NULL OR p.merged_at > ${cutoff})
        ORDER BY p.next_poll_at, p.id
      `.execute(txOf(tx));
      return result.rows.map(prFromRow);
    });
  }

  async listTracked(tx: Tx): Promise<readonly StoredPr[]> {
    return guarded(async () => {
      const result = await sql<PrRow>`
        SELECT ${PR_COLUMNS} FROM public.pr p WHERE p.is_tracked ORDER BY p.repo, p.number
      `.execute(txOf(tx));
      return result.rows.map(prFromRow);
    });
  }

  async listBranchSnapshots(tx: Tx): ReturnType<PrRepository['listBranchSnapshots']> {
    return guarded(async () => {
      const result = await sql<{
        repo: string;
        number: number;
        state: 'OPEN' | 'CLOSED' | 'MERGED';
        base_ref: string;
        head_ref: string;
      }>`
        SELECT repo, number, state, base_ref, head_ref
        FROM public.pr
        WHERE base_ref IS NOT NULL AND head_ref IS NOT NULL AND head_sha IS NOT NULL
        ORDER BY repo, number
      `.execute(txOf(tx));
      return result.rows.map((row) => ({
        ref: `${row.repo}#${row.number}`,
        repo: row.repo,
        number: row.number,
        state: row.state,
        baseRef: row.base_ref,
        headRef: row.head_ref,
      }));
    });
  }

  async track(tx: Tx, input: Parameters<PrRepository['track']>[1]): Promise<StoredPr> {
    return guarded(async () => {
      const trx = txOf(tx);
      const written = await sql<{ id: string }>`
        INSERT INTO public.pr (repo, number, title, author, state, synced_at, next_poll_at, is_tracked)
        VALUES (
          ${input.repo}, ${input.number}, '', '', 'OPEN', ${input.syncedAt}, ${input.nextPollAt},
          true
        )
        ON CONFLICT (repo, number) DO UPDATE
          SET is_tracked = true, next_poll_at = EXCLUDED.next_poll_at, updated_at = now()
          WHERE NOT public.pr.is_tracked
        RETURNING id
      `.execute(trx);
      const writtenId = written.rows[0]?.id;
      if (writtenId !== undefined) {
        await sql`
          INSERT INTO public.pr_event (pr_id, kind, payload, at)
          VALUES (
            ${writtenId}::bigint, ${TRACK_EVENT_KIND},
            ${JSON.stringify({ reason: input.reason })}::jsonb, ${input.syncedAt}
          )
        `.execute(trx);
      }
      const result = await sql<PrRow>`
        SELECT ${PR_COLUMNS} FROM public.pr p
        WHERE p.repo = ${input.repo} AND p.number = ${input.number}
      `.execute(trx);
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error('pull request row missing after track');
      }
      return prFromRow(row);
    });
  }

  async updatePollOnly(
    tx: Tx,
    prId: string,
    input: Parameters<PrRepository['updatePollOnly']>[2],
  ): Promise<void> {
    if (!ID_PATTERN.test(prId)) {
      return;
    }
    await guarded(async () => {
      await sql`
        UPDATE public.pr
        SET next_poll_at = ${input.nextPollAt},
            synced_at = COALESCE(${input.syncedAt ?? null}::timestamptz, synced_at),
            etag = COALESCE(${input.etag ?? null}::text, etag),
            is_tracked = COALESCE(${input.isTracked ?? null}::boolean, is_tracked),
            updated_at = now()
        WHERE id = ${prId}::bigint
      `.execute(txOf(tx));
    });
  }

  async persistSync(tx: Tx, input: PersistSyncInput): Promise<void> {
    if (!ID_PATTERN.test(input.prId)) {
      return;
    }
    await guarded(async () => {
      const trx = txOf(tx);
      const pr = input.snapshot.pr;
      const envelope = JSON.stringify({ snapshot: input.snapshot });
      const updated = await sql`
        UPDATE public.pr
        SET state = ${pr.state}, is_draft = ${pr.draft}, mergeable = ${pr.mergeable},
            merge_state = ${pr.mergeStateStatus}, review_decision = ${pr.reviewDecision},
            ci_state = ${input.ciState}, ticket_keys = ${[...pr.ticketKeys]}::text[],
            head_sha = ${input.headSha}, base_ref = ${input.baseRef}, head_ref = ${input.headRef},
            body = ${input.body}, etag = ${input.etag}, merged_at = ${input.mergedAt},
            closed_at = ${input.closedAt}, synced_at = ${input.syncedAt},
            next_poll_at = ${input.nextPollAt}, is_tracked = ${input.isTracked},
            files = ${envelope}::jsonb, updated_at = now()
        WHERE id = ${input.prId}::bigint
      `.execute(trx);
      if (Number(updated.numAffectedRows ?? 0) === 0) {
        return;
      }
      for (const check of input.checks) {
        await sql`
          INSERT INTO public.pr_check (pr_id, sha, name, status, conclusion, required, url)
          VALUES (
            ${input.prId}::bigint, ${check.sha}, ${check.name}, ${check.status},
            ${check.conclusion}, ${check.required}, ${check.url}
          )
          ON CONFLICT (pr_id, sha, name) DO UPDATE
            SET status = EXCLUDED.status, conclusion = EXCLUDED.conclusion,
                required = EXCLUDED.required, url = EXCLUDED.url, updated_at = now()
        `.execute(trx);
      }
      for (const review of input.reviews) {
        await sql`
          INSERT INTO public.pr_review (pr_id, github_review_id, state, body, commit_id, submitted_at)
          VALUES (
            ${input.prId}::bigint, ${review.githubReviewId}, ${review.state}, ${review.body},
            ${review.commitId}, ${review.submittedAt}::timestamptz
          )
          ON CONFLICT (pr_id, github_review_id) DO UPDATE
            SET state = EXCLUDED.state, body = EXCLUDED.body, commit_id = EXCLUDED.commit_id,
                submitted_at = EXCLUDED.submitted_at, updated_at = now()
        `.execute(trx);
      }
      for (const thread of input.threads) {
        await sql`
          INSERT INTO public.pr_thread (pr_id, thread_id, path, line, resolved, outdated, comments)
          VALUES (
            ${input.prId}::bigint, ${thread.threadId}, ${thread.path}, ${thread.line},
            ${thread.resolved}, ${thread.outdated}, ${JSON.stringify(thread.comments)}::jsonb
          )
          ON CONFLICT (pr_id, thread_id) DO UPDATE
            SET path = EXCLUDED.path, line = EXCLUDED.line, resolved = EXCLUDED.resolved,
                outdated = EXCLUDED.outdated, comments = EXCLUDED.comments, updated_at = now()
        `.execute(trx);
      }
      for (const event of input.events) {
        await sql`
          INSERT INTO public.pr_event (pr_id, kind, payload, at)
          VALUES (
            ${input.prId}::bigint, ${event.kind}, ${JSON.stringify(event.payload ?? {})}::jsonb,
            ${event.at}
          )
        `.execute(trx);
      }
      await sql`DELETE FROM public.pr_dependency WHERE from_pr = ${input.prId}::bigint`.execute(
        trx,
      );
      for (const dependency of input.dependencies) {
        await insertDependencyRow(tx, withFromPr(dependency, input.prId));
      }
    });
  }

  async listDependenciesForPr(tx: Tx, fromPrId: string): Promise<readonly StoredPrDependency[]> {
    if (!ID_PATTERN.test(fromPrId)) {
      return [];
    }
    return guarded(async () => {
      const result = await sql<DependencyRow>`
        ${DEPENDENCY_SELECT} WHERE d.from_pr = ${fromPrId}::bigint ORDER BY d.id
      `.execute(txOf(tx));
      return result.rows.map(dependencyFromRow);
    });
  }

  async listAllDependencies(tx: Tx): Promise<readonly StoredPrDependency[]> {
    return guarded(async () => {
      const result = await sql<DependencyRow>`${DEPENDENCY_SELECT} ORDER BY d.id`.execute(txOf(tx));
      return result.rows.map(dependencyFromRow);
    });
  }

  async findDependencyById(tx: Tx, id: string): Promise<StoredPrDependency | null> {
    if (!ID_PATTERN.test(id)) {
      return null;
    }
    return guarded(async () => {
      const result = await sql<DependencyRow>`
        ${DEPENDENCY_SELECT} WHERE d.id = ${id}::bigint
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? null : dependencyFromRow(row);
    });
  }

  async insertDependency(
    tx: Tx,
    input: Omit<StoredPrDependency, 'id'>,
  ): Promise<StoredPrDependency> {
    return guarded(() => insertDependencyRow(tx, input));
  }

  async updateDependency(
    tx: Tx,
    id: string,
    patch: Partial<Pick<StoredPrDependency, 'status' | 'toPrId' | 'toRef'>>,
  ): Promise<void> {
    const current = await this.findDependencyById(tx, id);
    if (current === null) {
      return;
    }
    await guarded(async () => {
      const toPrId = patch.toPrId === undefined ? current.toPrId : patch.toPrId;
      const toRef = patch.toRef === undefined ? current.toRef : patch.toRef;
      const target = await resolveTarget(tx, { toPrId, toRef, gate: current.gate });
      await sql`
        UPDATE public.pr_dependency
        SET status = ${patch.status ?? current.status}, to_pr = ${target.toPrId}::bigint,
            gate = ${target.gate}, updated_at = now()
        WHERE id = ${id}::bigint
      `.execute(txOf(tx));
    });
  }

  async resolvePrIdByRef(tx: Tx, ref: string): Promise<string | null> {
    return guarded(() => resolveRef(tx, ref));
  }

  async recordBlockerCommentUnknown(
    tx: Tx,
    input: Parameters<PrRepository['recordBlockerCommentUnknown']>[1],
  ): Promise<void> {
    if (!ID_PATTERN.test(input.prId)) {
      return;
    }
    await guarded(async () => {
      await sql`
        INSERT INTO public.pr_event (pr_id, kind, payload, at)
        VALUES (
          ${input.prId}::bigint, ${BLOCKER_EVENT_KIND},
          ${JSON.stringify({ payloadHash: input.payloadHash, approvalId: input.approvalId })}::jsonb,
          ${input.recordedAt}
        )
      `.execute(txOf(tx));
    });
  }
}

function withFromPr(
  dependency: PersistSyncDependency,
  prId: string,
): Omit<StoredPrDependency, 'id'> & { readonly id?: string } {
  return { ...dependency, fromPrId: prId };
}

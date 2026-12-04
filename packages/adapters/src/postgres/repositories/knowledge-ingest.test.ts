// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { SourceSnapshotV2 } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import {
  PgIngestProposalReader,
  PgIngestSourceRepository,
  PgSourceConsolidation,
  PgSourceRepository,
} from './knowledge-ingest.js';
import { resetRole, seedSource, seedWorkspace } from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { txOf } from '../unit-of-work.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;
const AT = '2026-06-01T10:00:00.000Z';

let counter = 0;

function nextId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0x1a9000 + counter).toString(16).padStart(12, '0')}`;
}

function hashOf(): string {
  counter += 1;
  return `sha256:${counter.toString(16).padStart(64, '0')}`;
}

function snapshotOf(
  workspaceId: string,
  overrides: Partial<SourceSnapshotV2> = {},
): SourceSnapshotV2 {
  return {
    id: nextId(),
    workspaceId,
    kind: 'note',
    uri: null,
    title: 'Refund policy',
    contentHash: hashOf(),
    origin: 'human',
    classification: 'internal',
    capturedAt: AT,
    capturedBy: 'tester',
    originKey: 'note:refund-policy',
    authorityClass: 'document',
    ingestKind: 'note',
    ...overrides,
  };
}

const BYTES = new TextEncoder().encode('body');

async function failureCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
}

describe('PgSourceRepository argument checks', () => {
  it('refuses to store a restricted source before it reaches the database', async () => {
    const result = await new PgSourceRepository().put(
      NO_TX,
      snapshotOf(nextId(), { classification: 'restricted' }),
      BYTES,
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgSourceRepository', () => {
  const sources = new PgSourceRepository();

  it('returns the first source id for a second put of the same bytes and records both captures', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      await setLocalRole(tx, 'ingest');
      const first = snapshotOf(workspaceId);
      const second = snapshotOf(workspaceId, {
        contentHash: first.contentHash,
        originKey: 'note:other-origin',
      });
      const stored = await sources.put(tx, first, BYTES);
      const again = await sources.put(tx, second, BYTES);
      await resetRole(tx);
      const captures = await sql<{ origin_key: string }>`
        SELECT origin_key FROM work.source_capture WHERE workspace_id = ${workspaceId}::uuid
        ORDER BY origin_key
      `.execute(txOf(tx));
      const sourceRows = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM work.source WHERE workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      return { first, stored, again, captures: captures.rows, sourceRows: sourceRows.rows[0] };
    });
    expect(seen.stored.ok && seen.stored.value).toEqual({
      sourceId: seen.first.id,
      existing: false,
    });
    expect(seen.again.ok && seen.again.value).toEqual({ sourceId: seen.first.id, existing: true });
    expect(seen.captures.map((row) => row.origin_key)).toEqual([
      'note:other-origin',
      'note:refund-policy',
    ]);
    expect(seen.sourceRows?.count).toBe(1);
  });

  it('reads back the snapshot it stored', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      await setLocalRole(tx, 'ingest');
      const snapshot = snapshotOf(workspaceId, {
        authorityClass: 'meeting',
        ingestKind: 'meeting_note',
      });
      await sources.put(tx, snapshot, BYTES);
      return {
        snapshot,
        read: await sources.get(tx, snapshot.id),
        missing: await sources.get(tx, nextId()),
      };
    });
    expect(seen.read.ok && seen.read.value).toEqual(seen.snapshot);
    expect(seen.missing.ok && seen.missing.value).toBeNull();
  });

  it('keeps the source body columns out of reach of the ingest role', async () => {
    const code = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'ingest');
      return failureCode(() =>
        sql`UPDATE work.source SET title = 'rewritten' WHERE id = ${source.id}::uuid`.execute(
          txOf(tx),
        ),
      );
    });
    expect(code).toBe('42501');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgIngestSourceRepository', () => {
  const checkpoints = new PgIngestSourceRepository();

  it('keeps one checkpoint per blob, never clears converted markdown and only tightens classification', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      await setLocalRole(tx, 'ingest');
      const blobHash = hashOf();
      const base = { workspaceId, kind: 'note', blobHash };
      const first = await checkpoints.upsertCheckpoint(tx, {
        ...base,
        classification: 'internal',
        convertedMdHash: null,
      });
      const converted = await checkpoints.upsertCheckpoint(tx, {
        ...base,
        classification: 'confidential',
        convertedMdHash: hashOf(),
      });
      const relaxed = await checkpoints.upsertCheckpoint(tx, {
        ...base,
        classification: 'public',
        convertedMdHash: null,
      });
      const stored = await sql<{ classification: string; count: number }>`
        SELECT classification, count(*) OVER ()::int AS count
        FROM public.ingest_source WHERE workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      return { first, converted, relaxed, stored: stored.rows };
    });
    const first = seen.first.ok ? seen.first.value : null;
    expect(first?.convertedMdHash).toBeNull();
    expect(seen.converted.ok && seen.converted.value.id).toBe(first?.id);
    expect(seen.converted.ok && seen.converted.value.convertedMdHash).not.toBeNull();
    expect(seen.relaxed.ok && seen.relaxed.value.convertedMdHash).toBe(
      seen.converted.ok ? seen.converted.value.convertedMdHash : 'missing',
    );
    expect(seen.stored).toEqual([{ classification: 'confidential', count: 1 }]);
  });

  it('lists only unfinished checkpoints that have converted markdown, oldest first, and stops listing a finished one', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const olderSource = await seedSource(tx, workspaceId, 'internal', {
        capturedAt: '2026-05-01T00:00:00Z',
      });
      const newerSource = await seedSource(tx, workspaceId, 'internal', {
        capturedAt: '2026-05-02T00:00:00Z',
      });
      const bareSource = await seedSource(tx, workspaceId, 'internal', {
        capturedAt: '2026-05-03T00:00:00Z',
      });
      await setLocalRole(tx, 'ingest');
      const hashes = await sql<{ id: string; content_hash: string }>`
        SELECT id, content_hash FROM work.source WHERE workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      const hashOfSource = (id: string): string =>
        hashes.rows.find((row) => row.id === id)?.content_hash ?? 'missing';
      const checkpointFor = async (sourceId: string, converted: string | null) => {
        const result = await checkpoints.upsertCheckpoint(tx, {
          workspaceId,
          kind: 'note',
          blobHash: hashOfSource(sourceId),
          classification: 'internal',
          convertedMdHash: converted,
        });
        return result.ok ? result.value.id : 'missing';
      };
      const newerId = await checkpointFor(newerSource.id, hashOf());
      const olderId = await checkpointFor(olderSource.id, hashOf());
      await checkpointFor(bareSource.id, null);
      const before = await checkpoints.listUnfinished(tx, 10);
      const done = await checkpoints.markExtractionDone(tx, olderId, AT);
      const doneAgain = await checkpoints.markExtractionDone(
        tx,
        olderId,
        '2026-06-02T00:00:00.000Z',
      );
      const after = await checkpoints.listUnfinished(tx, 10);
      const missing = await checkpoints.markExtractionDone(tx, nextId(), AT);
      return {
        before,
        done,
        doneAgain,
        after,
        missing,
        olderId,
        newerId,
        olderSource,
        newerSource,
      };
    });
    expect(seen.before.ok && seen.before.value.map((row) => row.ingestId)).toEqual([
      seen.olderId,
      seen.newerId,
    ]);
    expect(seen.before.ok && seen.before.value.map((row) => row.sourceId)).toEqual([
      seen.olderSource.id,
      seen.newerSource.id,
    ]);
    expect(seen.done.ok && seen.doneAgain.ok).toBe(true);
    expect(seen.after.ok && seen.after.value.map((row) => row.ingestId)).toEqual([seen.newerId]);
    expect(!seen.missing.ok && seen.missing.error.code).toBe('not_found');
  });

  it('finds the latest other source of the same origin key that has converted markdown', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const originKey = 'doc:handbook';
      const one = await seedSource(tx, workspaceId, 'internal', {
        originKey,
        kind: 'document',
        capturedAt: '2026-05-01T00:00:00Z',
      });
      const two = await seedSource(tx, workspaceId, 'internal', {
        originKey,
        kind: 'document',
        capturedAt: '2026-05-02T00:00:00Z',
      });
      const three = await seedSource(tx, workspaceId, 'internal', {
        originKey,
        kind: 'document',
        capturedAt: '2026-05-03T00:00:00Z',
      });
      await setLocalRole(tx, 'ingest');
      const contentHashes = await sql<{ id: string; content_hash: string }>`
        SELECT id, content_hash FROM work.source WHERE workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      const convertedHash = hashOf();
      for (const [source, converted] of [
        [one, convertedHash],
        [two, null],
      ] as const) {
        await checkpoints.upsertCheckpoint(tx, {
          workspaceId,
          kind: 'document',
          blobHash: contentHashes.rows.find((row) => row.id === source.id)?.content_hash ?? '',
          classification: 'internal',
          convertedMdHash: converted,
        });
      }
      const prior = await checkpoints.priorSnapshotFor(tx, {
        workspaceId,
        kind: 'document',
        originKey,
        excludeSourceId: three.id,
      });
      const excludingOnly = await checkpoints.priorSnapshotFor(tx, {
        workspaceId,
        kind: 'document',
        originKey,
        excludeSourceId: one.id,
      });
      return { prior, excludingOnly, one, convertedHash };
    });
    expect(seen.prior.ok && seen.prior.value).toEqual({
      sourceId: seen.one.id,
      convertedMdHash: seen.convertedHash,
    });
    expect(seen.excludingOnly.ok && seen.excludingOnly.value).toBeNull();
  });
});

describe.skipIf(!databaseTestsConfigured())('PgIngestProposalReader', () => {
  const reader = new PgIngestProposalReader();

  it('pages the proposals that cite a source in creation order and flags source probes', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      const other = await seedSource(tx, workspaceId);
      const ids: string[] = [];
      for (const [offset, payload, cited] of [
        [1, { statement: 'first', segmentSeq: 2 }, source.id],
        [
          2,
          { statement: 'probe?', probeOfSource: source.id, expectedUnitRefs: ['a@r1'] },
          source.id,
        ],
        [3, { statement: 'third' }, source.id],
        [4, { statement: 'unrelated' }, other.id],
      ] as const) {
        const result = await sql<{ id: string }>`
          INSERT INTO work.proposal (workspace_id, kind, target_ref, payload, rationale, evidence, produced_by, op, payload_hash, created_at)
          VALUES (
            ${workspaceId}::uuid, 'ku_create', 'unit/key', ${JSON.stringify(payload)}::jsonb, 'why',
            ${JSON.stringify([{ sourceId: cited }])}::jsonb, 'tester', 'ADD', ${`sha256:${'1'.repeat(64)}`},
            now() + ${offset} * interval '1 second'
          )
          RETURNING id
        `.execute(txOf(tx));
        ids.push(result.rows[0]?.id ?? '');
      }
      await setLocalRole(tx, 'ingest');
      const firstPage = await reader.listBySource(tx, source.id, { limit: 2 });
      const cursor = firstPage.ok ? firstPage.value.nextCursor : null;
      const secondPage = await reader.listBySource(
        tx,
        source.id,
        cursor === null ? { limit: 2 } : { limit: 2, cursor },
      );
      return { ids, firstPage, secondPage };
    });
    expect(seen.firstPage.ok && seen.firstPage.value.items.map((item) => item.proposalId)).toEqual(
      seen.ids.slice(0, 2),
    );
    expect(
      seen.firstPage.ok && seen.firstPage.value.items.map((item) => item.probeOfSource),
    ).toEqual([false, true]);
    expect(seen.firstPage.ok && seen.firstPage.value.items[0]?.segmentSeq).toBe(2);
    expect(seen.firstPage.ok && seen.firstPage.value.items[1]?.expectedUnitRefs).toEqual(['a@r1']);
    expect(
      seen.secondPage.ok && seen.secondPage.value.items.map((item) => item.proposalId),
    ).toEqual([seen.ids[2]]);
    expect(seen.secondPage.ok && seen.secondPage.value.nextCursor).toBeNull();
  });
});

describe.skipIf(!databaseTestsConfigured())('PgSourceConsolidation', () => {
  const consolidation = new PgSourceConsolidation();

  it('marks sources consolidated on the Dream pool and skips held-out ones', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const marked = await seedSource(tx, workspaceId);
      const heldOut = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'dream');
      const runId = nextId();
      const result = await consolidation.markConsolidated(tx, {
        sourceIds: [marked.id, heldOut.id],
        runId,
        at: AT,
        heldOut: [heldOut.id],
      });
      const rows = await sql<{ id: string; consolidation_run: string | null }>`
        SELECT id, consolidation_run FROM work.source WHERE workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      return { result, rows: rows.rows, marked, heldOut, runId };
    });
    expect(seen.result.ok).toBe(true);
    expect(seen.rows.find((row) => row.id === seen.marked.id)?.consolidation_run).toBe(seen.runId);
    expect(seen.rows.find((row) => row.id === seen.heldOut.id)?.consolidation_run).toBeNull();
  });
});

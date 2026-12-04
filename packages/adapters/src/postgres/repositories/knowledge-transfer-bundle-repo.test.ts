// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { TransferBundleRow } from '@ambrosio/app-knowledge';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { PgTransferBundleRepository } from './knowledge-transfer-bundle-repo.js';
import { seedWorkspace } from './knowledge-db-test.js';
import { PgBrainMountRepository } from './project-brain-bindings-repo.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const REVIEWED = 'c'.repeat(64);
const EDITED = 'd'.repeat(64);

async function seedBrainsAndBook(tx: Tx): Promise<string> {
  const workspaceId = await seedWorkspace(tx, 'transfer');
  const mounts = new PgBrainMountRepository();
  for (const brainId of ['personal', 'team:payments']) {
    await mounts.insert(tx, {
      brainId,
      accessMode: 'read_write',
      classificationCeiling: 'internal',
      mountedAt: '2026-06-01T10:00:00.000Z',
    });
  }
  const bookId = randomUUID();
  await sql`
    INSERT INTO brain.library_book (id, workspace_id, slug, title, book_kind, shelf, ast_json, ast_sha256)
    VALUES (${bookId}::uuid, ${workspaceId}::uuid, ${`transfer-${bookId.slice(0, 8)}`}, 'Transfer',
            'transfer-book', 'Study & Mastery', '{}'::jsonb, ${'e'.repeat(64)})
  `.execute(txOf(tx));
  return bookId;
}

function bundle(bookId: string, overrides: Partial<TransferBundleRow> = {}): TransferBundleRow {
  return {
    transferId: randomUUID(),
    sourceBrainId: 'team:payments',
    targetBrainId: 'personal',
    transferMode: 'team_to_personal_onboarding',
    topicQuery: 'refund limits',
    bookId,
    bookSlug: 'ignored-on-write',
    draftBookAstSha256: 'f'.repeat(64),
    reviewedBookAstSha256: null,
    chapters: ['Overview'],
    citedUnitRevs: ['team:payments:billing/refunds@r2'],
    units: [
      {
        unitRef: 'team:payments:billing/refunds@r2',
        originBrainId: 'team:payments',
        unitKey: 'billing/refunds',
        rev: 2,
        statement: 'Refunds above the limit need review.',
        statementHash: `sha256:${'1'.repeat(64)}`,
        originKeys: ['doc:refunds'],
      },
    ],
    selections: [],
    targetBaseRevisions: {},
    generateOnboardingFsrsCards: true,
    status: 'draft',
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgTransferBundleRepository', () => {
  const bundles = new PgTransferBundleRepository();

  it('stores a draft bundle and reads it back with its book slug', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const bookId = await seedBrainsAndBook(tx);
      await setLocalRole(tx, 'review');
      const draft = bundle(bookId);
      const inserted = await bundles.insert(tx, draft);
      const stored = await bundles.get(tx, draft.transferId);
      const missing = await bundles.get(tx, randomUUID());
      return { draft, inserted, stored, missing };
    });
    expect(outcome.inserted.ok).toBe(true);
    const stored = outcome.stored.ok ? outcome.stored.value : null;
    expect(stored?.bookSlug.startsWith('transfer-')).toBe(true);
    expect(stored).toEqual({ ...outcome.draft, bookSlug: stored?.bookSlug });
    expect(outcome.missing.ok && outcome.missing.value).toBeNull();
  });

  it('records the review with selections and target revisions', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const bookId = await seedBrainsAndBook(tx);
      await setLocalRole(tx, 'review');
      const draft = bundle(bookId);
      await bundles.insert(tx, draft);
      const reviewed: TransferBundleRow = {
        ...draft,
        status: 'reviewed',
        reviewedBookAstSha256: REVIEWED,
        selections: [
          {
            unitRef: 'team:payments:billing/refunds@r2',
            decision: 'adapt',
            adaptedStatement: 'Refunds need review.',
          },
        ],
        targetBaseRevisions: { 'team:payments:billing/refunds@r2': null },
      };
      const updated = await bundles.update(tx, reviewed);
      const stored = await bundles.get(tx, draft.transferId);
      return { reviewed, updated, stored };
    });
    expect(outcome.updated.ok).toBe(true);
    expect(outcome.stored.ok && outcome.stored.value).toMatchObject({
      status: 'reviewed',
      reviewedBookAstSha256: REVIEWED,
      selections: outcome.reviewed.selections,
      targetBaseRevisions: { 'team:payments:billing/refunds@r2': null },
    });
  });

  it('injects only while the stored reviewed hash is the one the caller reviewed', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const bookId = await seedBrainsAndBook(tx);
      await setLocalRole(tx, 'review');
      const draft = bundle(bookId);
      await bundles.insert(tx, draft);
      const reviewed: TransferBundleRow = {
        ...draft,
        status: 'reviewed',
        reviewedBookAstSha256: REVIEWED,
      };
      await bundles.update(tx, reviewed);
      const reReviewed = await bundles.update(tx, { ...reviewed, reviewedBookAstSha256: EDITED });
      const stale = await bundles.update(tx, { ...reviewed, status: 'injected' });
      const current = await bundles.update(tx, {
        ...reviewed,
        reviewedBookAstSha256: EDITED,
        status: 'injected',
      });
      const closed = await bundles.update(tx, {
        ...reviewed,
        reviewedBookAstSha256: EDITED,
        status: 'reviewed',
      });
      const stored = await bundles.get(tx, draft.transferId);
      return { reReviewed, stale, current, closed, stored };
    });
    expect(outcome.reReviewed.ok).toBe(true);
    expect(!outcome.stale.ok && outcome.stale.error.details?.['reason']).toBe(
      'payload_hash_mismatch',
    );
    expect(outcome.current.ok).toBe(true);
    expect(!outcome.closed.ok && outcome.closed.error.details?.['reason']).toBe('bundle_closed');
    expect(outcome.stored.ok && outcome.stored.value?.status).toBe('injected');
  });

  it('refuses to inject a draft that was never reviewed', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const bookId = await seedBrainsAndBook(tx);
      await setLocalRole(tx, 'review');
      const draft = bundle(bookId);
      await bundles.insert(tx, draft);
      return bundles.update(tx, { ...draft, status: 'injected', reviewedBookAstSha256: REVIEWED });
    });
    expect(!outcome.ok && outcome.error.code).toBe('conflict');
  });

  it('refuses an update for an unknown bundle and a reviewed bundle without a hash', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const bookId = await seedBrainsAndBook(tx);
      await setLocalRole(tx, 'review');
      const unknown = await bundles.update(
        tx,
        bundle(bookId, { status: 'reviewed', reviewedBookAstSha256: REVIEWED }),
      );
      const noHash = await bundles.update(tx, bundle(bookId, { status: 'reviewed' }));
      const notDraft = await bundles.insert(
        tx,
        bundle(bookId, { status: 'reviewed', reviewedBookAstSha256: REVIEWED }),
      );
      return { unknown, noHash, notDraft };
    });
    expect(!outcome.unknown.ok && outcome.unknown.error.code).toBe('not_found');
    expect(!outcome.noHash.ok && outcome.noHash.error.code).toBe('validation_failed');
    expect(!outcome.notDraft.ok && outcome.notDraft.error.code).toBe('validation_failed');
  });

  it('is readable only by the review pool', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const bookId = await seedBrainsAndBook(tx);
      const draft = bundle(bookId);
      await bundles.insert(tx, draft);
      await setLocalRole(tx, 'read');
      return bundles.get(tx, draft.transferId);
    });
    expect(!outcome.ok && outcome.error.code).toBe('forbidden');
  });
});

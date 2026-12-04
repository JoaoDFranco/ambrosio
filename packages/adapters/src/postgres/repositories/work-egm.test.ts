// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { EgmSessionRow } from '@ambrosio/app-work';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import { rolledBackAs } from './repository-db-test.js';
import { PgEgmSessionRepository } from './work-egm.js';

const configured = process.env['AMBROSIO_TEST_DATABASE_URL'] !== undefined;
const SPEC_SHA = 'a'.repeat(64);

function session(workspaceId: string, overrides: Partial<EgmSessionRow> = {}): EgmSessionRow {
  return {
    id: randomUUID(),
    workspaceId,
    workItemId: randomUUID(),
    repoSlug: 'payments',
    shadowPath: '/shadow/payments',
    state: {
      workflowId: 'egm-1',
      phase: 'draft',
      specSha256: SPEC_SHA,
      completedReviewStages: [],
      findings: [],
    },
    engine: {
      workflowId: 'egm-1',
      currentStageId: 'draft',
      startInputSha256: SPEC_SHA,
      receipts: [],
      attempts: {},
      halted: false,
    },
    specMarkdown: '# Spec\n\nRefunds are reversible.',
    brainstormNotes: ['consider partial refunds'],
    banners: ['single model family in use'],
    turnRuns: [{ stage: 'draft', runId: randomUUID() }],
    lockedBy: null,
    clauses: [{ clauseId: 'c1', expectedSymbols: ['refund'] }],
    driftReport: null,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

describe.skipIf(!configured)('PgEgmSessionRepository', () => {
  const sessions = new PgEgmSessionRepository();

  it('stores a session and reads it back unchanged', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = session(workspace);
      const inserted = await sessions.insert(tx, row);
      return { row, inserted, found: await sessions.get(tx, row.id) };
    });
    expect(outcome.inserted.ok).toBe(true);
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.row);
  });

  it('keeps a drift report and a lock holder across an update', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = session(workspace);
      await sessions.insert(tx, row);
      const next: EgmSessionRow = {
        ...row,
        state: { ...row.state, phase: 'drift_report' },
        driftReport: {
          entries: [{ kind: 'unimplemented', clauseId: 'c1', missingSymbols: ['refund'] }],
        },
        lockedBy: 'person.owner',
        version: 2,
        updatedAt: '2026-06-01T11:00:00.000Z',
      };
      const updated = await sessions.update(tx, next, 1);
      return { next, updated, found: await sessions.get(tx, row.id) };
    });
    expect(outcome.updated.ok).toBe(true);
    expect(outcome.found.ok && outcome.found.value).toEqual(outcome.next);
  });

  it('refuses an update from a stale version', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = session(workspace);
      await sessions.insert(tx, row);
      await sessions.update(tx, { ...row, version: 2 }, 1);
      const stale = await sessions.update(tx, { ...row, version: 3, specMarkdown: 'lost' }, 1);
      return { stale, found: await sessions.get(tx, row.id) };
    });
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('conflict');
    expect(outcome.found.ok && outcome.found.value?.version).toBe(2);
    expect(outcome.found.ok && outcome.found.value?.specMarkdown).not.toBe('lost');
  });

  it('reports a session that does not exist when updating', async () => {
    const outcome = await rolledBackAs('app', (tx) =>
      sessions.update(tx, session(randomUUID(), { version: 2 }), 1),
    );
    expect(!outcome.ok && outcome.error.code).toBe('not_found');
  });

  it('never returns or updates a session through another workspace', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = session(workspace);
      await sessions.insert(tx, row);
      return {
        own: await sessions.getInWorkspace(tx, workspace, row.id),
        foreign: await sessions.getInWorkspace(tx, randomUUID(), row.id),
        foreignUpdate: await sessions.update(
          tx,
          { ...row, workspaceId: randomUUID(), version: 2 },
          1,
        ),
      };
    });
    expect(outcome.own.ok && outcome.own.value?.workspaceId).toBe(workspace);
    expect(outcome.foreign.ok && outcome.foreign.value).toBeNull();
    expect(!outcome.foreignUpdate.ok && outcome.foreignUpdate.error.code).toBe('not_found');
  });

  it('refuses an invalid phase through the table check', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = session(randomUUID());
      return sessions.insert(tx, {
        ...row,
        state: { ...row.state, phase: 'nonsense' as unknown as EgmSessionRow['state']['phase'] },
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('reports a stored session document of the wrong shape as a schema mismatch', async () => {
    const workspace = randomUUID();
    const outcome = await rolledBackAs('app', async (tx) => {
      const row = session(workspace);
      await sessions.insert(tx, row);
      await sql`
        UPDATE work.egm_session SET decisions = '{"unexpected":true}'::jsonb WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return sessions.get(tx, row.id);
    });
    expect(!outcome.ok && outcome.error.code).toBe('schema_mismatch');
  });
});

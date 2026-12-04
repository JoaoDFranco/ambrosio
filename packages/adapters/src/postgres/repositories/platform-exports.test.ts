// SPDX-License-Identifier: Apache-2.0
import type { ExportRecordRow } from '@ambrosio/app-platform';
import type { Page, Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { ExportRecordTable } from '../db-types.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { CONFIDENTIAL_CHECK, PgExportRecordRepository } from './platform-exports.js';
import { ownerTestDatabaseUrl } from './repository-db-test.js';
import { RepositoryFailure, errOf, jsonbOf } from './repository-support.js';

const databaseUrl = ownerTestDatabaseUrl() ?? process.env['AMBROSIO_TEST_DATABASE_URL'];

function record(overrides: Partial<ExportRecordRow> = {}): Omit<ExportRecordRow, 'createdAt'> {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    kind: 'knowledge',
    format: 'jsonl',
    path: 'exports/knowledge.jsonl',
    contentHash: `sha256:${'d'.repeat(64)}`,
    maxClassification: 'internal',
    redactionReport: { redacted: 0 },
    approvalId: null,
    ...overrides,
  };
}

async function failureOf(row: Omit<ExportRecordRow, 'createdAt'>): Promise<RepositoryFailure> {
  const failure = await new PgExportRecordRepository()
    .insert({ __brand: 'Tx' }, row)
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(RepositoryFailure);
  return failure as RepositoryFailure;
}

describe('PgExportRecordRepository without a database', () => {
  it('refuses a restricted export before any SQL runs', async () => {
    const failure = await failureOf(
      record({ maxClassification: 'restricted' as ExportRecordRow['maxClassification'] }),
    );
    expect(failure.failure.code).toBe('validation_failed');
  });

  it('requires an approval for a confidential export', async () => {
    const failure = await failureOf(record({ maxClassification: 'confidential' }));
    expect(failure.failure.code).toBe('approval_required');
  });

  it('rejects a list cursor that is not an export cursor', async () => {
    const result = await new PgExportRecordRepository().list(
      { __brand: 'Tx' },
      '00000000-0000-4000-8000-000000000002',
      10,
      'bm90LWpzb24',
    );
    expect(result.ok).toBe(false);
  });
});

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe.skipIf(!databaseUrl)('PgExportRecordRepository', () => {
  it('lists newest records first with a continuation cursor', async () => {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    const repository = new PgExportRecordRepository();
    try {
      const outcome = await new PgUnitOfWork(handle.db)
        .run(async (tx) => {
          const trx = txOf(tx);
          const workspace = await trx
            .insertInto('brain.workspace')
            .values({ slug: 'export-repository-test', name: 'Export repository test' })
            .returning('id')
            .executeTakeFirstOrThrow();
          for (const n of [1, 2, 3]) {
            await repository.insert(
              tx,
              record({
                id: `00000000-0000-4000-8000-00000000010${n}`,
                workspaceId: workspace.id,
                path: `exports/${n}.jsonl`,
                createdAt: `2030-01-0${n}T00:00:00.000Z`,
              }),
            );
          }
          const first = await repository.list(tx, workspace.id, 2, null);
          const second = first.ok
            ? await repository.list(tx, workspace.id, 2, first.value.nextCursor)
            : first;
          throw new Rollback({ first, second });
        })
        .catch((error: unknown) => {
          if (error instanceof Rollback) {
            return error.outcome as {
              first: Result<Page<ExportRecordRow>>;
              second: Result<Page<ExportRecordRow>>;
            };
          }
          throw error;
        });
      expect(outcome.first.ok && outcome.first.value.items.map((row) => row.path)).toEqual([
        'exports/3.jsonl',
        'exports/2.jsonl',
      ]);
      expect(outcome.second.ok && outcome.second.value.items.map((row) => row.path)).toEqual([
        'exports/1.jsonl',
      ]);
    } finally {
      await handle.close();
    }
  });

  it('maps the confidential-needs-approval CHECK of the table to approval_required', async () => {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      const outcome = await new PgUnitOfWork(handle.db)
        .run(async (tx) => {
          const report = jsonbOf<ExportRecordTable['redaction_report']>({ redacted: 0 });
          if (!report.ok) {
            throw new Error('fixture JSON must be canonical');
          }
          try {
            await txOf(tx)
              .insertInto('public.export_record')
              .values({
                id: record().id,
                workspace_id: record().workspaceId,
                kind: 'knowledge',
                format: 'jsonl',
                path: 'exports/check.jsonl',
                content_hash: record().contentHash,
                max_classification: 'confidential',
                redaction_report: report.value,
                approval_id: null,
              })
              .execute();
            throw new Rollback(null);
          } catch (error) {
            const mapped = errOf(error, CONFIDENTIAL_CHECK);
            throw new Rollback(mapped.ok ? null : mapped.error.code);
          }
        })
        .catch((error: unknown) => {
          if (error instanceof Rollback) {
            return error.outcome as string | null;
          }
          throw error;
        });
      expect(outcome).toBe('approval_required');
    } finally {
      await handle.close();
    }
  });
});

// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { EcosystemItemRow } from '@ambrosio/app-platform';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork } from '../unit-of-work.js';
import { PgEcosystemRepository } from './platform-ecosystem.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function item(
  n: number,
  scanId: string,
  overrides: Partial<EcosystemItemRow> = {},
): EcosystemItemRow {
  return {
    id: uuid(n),
    scanId,
    path: `~/.cursor/skills/skill-${n}/SKILL.md`,
    kind: 'skill',
    tool: 'cursor',
    scope: 'global',
    owner: 'me',
    bytes: 120,
    alwaysOnTokens: 10,
    onDemandTokens: 20,
    contentHash: `sha256:${'f'.repeat(64)}`,
    duplicateGroup: null,
    mcpWriteTools: null,
    lastModified: '2030-01-01T00:00:00.000Z',
    decision: null,
    mergeInto: null,
    moveDestinationJson: null,
    ...overrides,
  };
}

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe.skipIf(!databaseUrl)('PgEcosystemRepository', () => {
  async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (error) {
      if (error instanceof Rollback) {
        return error.outcome as T;
      }
      throw error;
    } finally {
      await handle.close();
    }
    throw new Error('transaction did not roll back');
  }

  const scan = {
    id: uuid(1),
    status: 'running' as const,
    startedAt: '2030-01-01T00:00:00.000Z',
    finishedAt: null,
    manifestHash: null,
    report: null,
  };

  it('inserts items once per path and round-trips decisions and backup data', async () => {
    const repository = new PgEcosystemRepository();
    const outcome = await rolledBack(async (tx) => {
      await repository.insertScan(tx, scan);
      await repository.insertItems(tx, [item(2, scan.id), item(2, scan.id, { id: uuid(3) })]);
      const first = (await repository.loadItemsForScan(tx, scan.id))[0];
      await repository.updateItemDecision(tx, scan.id, first?.path ?? '', {
        decision: 'move',
        mergeInto: null,
        moveDestinationJson: JSON.stringify({ kind: 'archive' }),
      });
      await repository.recordBackup(tx, scan.id, 'archive-1', `sha256:${'1'.repeat(64)}`);
      await repository.storeVerifyResults(tx, scan.id, 'before', [
        { taskId: 'ticket_lookup', ok: true, durationMs: 5, detail: 'ok' },
      ]);
      return {
        items: await repository.loadItemsForScan(tx, scan.id),
        backup: await repository.getBackupManifest(tx, scan.id),
        verify: await repository.loadVerifyResults(tx, scan.id, 'before'),
        missing: await repository.loadVerifyResults(tx, scan.id, 'after'),
      };
    });
    expect(outcome.items).toHaveLength(1);
    expect(outcome.items[0]?.decision).toBe('move');
    expect(outcome.backup?.archiveId).toBe('archive-1');
    expect(outcome.verify).toHaveLength(1);
    expect(outcome.missing).toBeNull();
  });

  it('records archived items for a date and clears them when restored', async () => {
    const repository = new PgEcosystemRepository();
    const date = new Date().toISOString().slice(0, 10);
    const outcome = await rolledBack(async (tx) => {
      await repository.insertScan(tx, scan);
      await repository.insertItems(tx, [item(4, scan.id, { decision: 'archive' })]);
      const path = item(4, scan.id).path;
      await repository.recordApplyResult(tx, scan.id, [path], null);
      const archived = await repository.archivedItemsForDate(tx, date);
      await repository.markRestored(tx, [path]);
      return { archived, after: await repository.archivedItemsForDate(tx, date) };
    });
    expect(outcome.archived.map((operation) => operation.originalPath)).toEqual([
      item(4, scan.id).path,
    ]);
    expect(outcome.archived[0]?.archivePath).toContain(`/archive/${date}/`);
    expect(outcome.after).toEqual([]);
  });
});

describe('PgEcosystemRepository module', () => {
  it('constructs without a connection', () => {
    expect(new PgEcosystemRepository()).toBeInstanceOf(PgEcosystemRepository);
  });
});

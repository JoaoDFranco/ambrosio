// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL ecosystem audit repository. Runs on the app pool inside the caller's transaction.
 * Rows hold paths, hashes and counts only, never file contents. The scan row's `report` column
 * carries a versioned envelope: the report itself plus the backup reference, smoke verification
 * results and the per-path merge or move decision details that have no column of their own.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  EcosystemItemRow,
  EcosystemRepository,
  EcosystemScanRow,
  RestoreOperation,
  SmokeTaskResultRow,
} from '@ambrosio/app-platform';
import {
  ECOSYSTEM_DECISIONS,
  ECOSYSTEM_ITEM_KINDS,
  ECOSYSTEM_OWNERS,
  ECOSYSTEM_SCOPES,
  ECOSYSTEM_TOOLS,
} from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';
import { sql, type Insertable, type Selectable, type Transaction } from 'kysely';

import type { Database, EcosystemItemTable, EcosystemScanTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  decodeStored,
  isoOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

const ARCHIVE_ROOT = '~/.ambrosio/archive';
const INSERT_BATCH_SIZE = 200;

const SmokeResultSchema = Type.Object({
  taskId: Type.Union([
    Type.Literal('read_only_code_question'),
    Type.Literal('small_edit_in_test_repo'),
    Type.Literal('ticket_lookup'),
    Type.Literal('glean_search'),
    Type.Literal('skill_invocation'),
  ]),
  ok: Type.Boolean(),
  durationMs: Type.Number(),
  detail: Type.String(),
});

const EnvelopeSchema = Type.Object({
  v: Type.Literal(1),
  report: Type.Unknown(),
  backup: Type.Union([
    Type.Object({ archiveId: Type.String(), manifestSha256: Type.String() }),
    Type.Null(),
  ]),
  verify: Type.Object({
    before: Type.Optional(Type.Array(SmokeResultSchema)),
    after: Type.Optional(Type.Array(SmokeResultSchema)),
  }),
  decisions: Type.Record(
    Type.String(),
    Type.Object({
      mergeInto: Type.Union([Type.String(), Type.Null()]),
      moveDestinationJson: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
});

type Envelope = Static<typeof EnvelopeSchema>;

const StringListSchema = Type.Array(Type.String());

function emptyEnvelope(report: unknown): Envelope {
  return { v: 1, report, backup: null, verify: {}, decisions: {} };
}

function oneOf<T extends string>(values: readonly T[], value: string, what: string): T {
  const match = values.find((candidate) => candidate === value);
  if (match === undefined) {
    return throwFailure('schema_mismatch', `stored ecosystem ${what} is not recognised`);
  }
  return match;
}

function optionalOf<T extends string>(
  values: readonly T[],
  value: string | null,
  what: string,
): T | null {
  return value === null ? null : oneOf(values, value, what);
}

function envelopeOf(row: Pick<Selectable<EcosystemScanTable>, 'report'>): Envelope {
  if (row.report === null) {
    return emptyEnvelope(null);
  }
  return unwrapStored(decodeStored(EnvelopeSchema, row.report, 'ecosystem scan envelope'));
}

function scanOf(row: Selectable<EcosystemScanTable>): EcosystemScanRow {
  return {
    id: row.id,
    status: row.status,
    startedAt: isoOf(row.started_at),
    finishedAt: row.finished_at === null ? null : isoOf(row.finished_at),
    manifestHash: row.manifest_hash,
    report: envelopeOf(row).report,
  };
}

function itemOf(row: Selectable<EcosystemItemTable>, envelope: Envelope): EcosystemItemRow {
  const writeTools =
    row.mcp_write_tools === null
      ? null
      : unwrapStored(decodeStored(StringListSchema, row.mcp_write_tools, 'MCP write tools'));
  const decision = envelope.decisions[row.path];
  return {
    id: row.id,
    scanId: row.scan_id,
    path: row.path,
    kind: oneOf(ECOSYSTEM_ITEM_KINDS, row.kind, 'item kind'),
    tool: optionalOf(ECOSYSTEM_TOOLS, row.tool, 'tool'),
    scope: optionalOf(ECOSYSTEM_SCOPES, row.scope, 'scope'),
    owner: optionalOf(ECOSYSTEM_OWNERS, row.owner, 'owner'),
    bytes: row.bytes === null ? null : Number(row.bytes),
    alwaysOnTokens: row.always_on_tokens,
    onDemandTokens: row.on_demand_tokens,
    contentHash: row.content_hash,
    duplicateGroup: row.duplicate_group,
    mcpWriteTools: writeTools,
    lastModified: row.last_modified === null ? null : isoOf(row.last_modified),
    decision: optionalOf(ECOSYSTEM_DECISIONS, row.decision, 'decision'),
    mergeInto: decision?.mergeInto ?? null,
    moveDestinationJson: decision?.moveDestinationJson ?? null,
  };
}

function itemColumns(item: EcosystemItemRow): Insertable<EcosystemItemTable> {
  const writeTools =
    item.mcpWriteTools === null
      ? null
      : jsonbOf<NonNullable<EcosystemItemTable['mcp_write_tools']>>(item.mcpWriteTools);
  if (writeTools !== null && !writeTools.ok) {
    return throwFailure('validation_failed', 'MCP write tools are not canonical JSON');
  }
  return {
    id: item.id,
    scan_id: item.scanId,
    path: item.path,
    kind: item.kind,
    tool: item.tool,
    scope: item.scope,
    owner: item.owner,
    bytes: item.bytes,
    always_on_tokens: item.alwaysOnTokens,
    on_demand_tokens: item.onDemandTokens,
    content_hash: item.contentHash,
    duplicate_group: item.duplicateGroup,
    mcp_write_tools: writeTools === null ? null : writeTools.value,
    last_modified: item.lastModified,
    decision: item.decision,
  };
}

async function lockEnvelope(trx: Transaction<Database>, scanId: string): Promise<Envelope | null> {
  const row = await trx
    .selectFrom('public.ecosystem_scan')
    .select('report')
    .where('id', '=', scanId)
    .forUpdate()
    .executeTakeFirst();
  return row === undefined ? null : envelopeOf(row);
}

async function saveEnvelope(
  trx: Transaction<Database>,
  scanId: string,
  envelope: Envelope,
): Promise<void> {
  const column = jsonbOf<NonNullable<EcosystemScanTable['report']>>(envelope);
  if (!column.ok) {
    throwFailure('validation_failed', 'ecosystem scan data is not canonical JSON');
  }
  await trx
    .updateTable('public.ecosystem_scan')
    .set({ report: column.value, updated_at: new Date() })
    .where('id', '=', scanId)
    .execute();
}

function archivedPathFor(path: string, date: string): string {
  const relative = path.startsWith('~/') ? path.slice(2) : path;
  return `${ARCHIVE_ROOT}/${date}/${relative}`;
}

function movesToArchive(decision: string | null, moveDestinationJson: string | null): boolean {
  if (decision === 'archive') {
    return true;
  }
  if (decision !== 'move' || moveDestinationJson === null) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(moveDestinationJson);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { kind?: unknown }).kind === 'archive'
    );
  } catch {
    return false;
  }
}

/** Kysely implementation of {@link EcosystemRepository}; wire it with the app pool. */
export class PgEcosystemRepository implements EcosystemRepository {
  async insertScan(tx: Tx, row: EcosystemScanRow): Promise<void> {
    const report = jsonbOf<NonNullable<EcosystemScanTable['report']>>(emptyEnvelope(row.report));
    if (!report.ok) {
      throwFailure('validation_failed', 'ecosystem report is not canonical JSON');
    }
    try {
      await txOf(tx)
        .insertInto('public.ecosystem_scan')
        .values({
          id: row.id,
          status: row.status,
          started_at: row.startedAt,
          finished_at: row.finishedAt,
          manifest_hash: row.manifestHash,
          report: report.value,
        })
        .execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async updateScan(
    tx: Tx,
    scanId: string,
    patch: Partial<Pick<EcosystemScanRow, 'status' | 'finishedAt' | 'manifestHash' | 'report'>>,
  ): Promise<void> {
    try {
      const trx = txOf(tx);
      const envelope = await lockEnvelope(trx, scanId);
      if (envelope === null) {
        return;
      }
      if (patch.report !== undefined) {
        await saveEnvelope(trx, scanId, { ...envelope, report: patch.report });
      }
      await trx
        .updateTable('public.ecosystem_scan')
        .set({
          ...(patch.status === undefined ? {} : { status: patch.status }),
          ...(patch.finishedAt === undefined ? {} : { finished_at: patch.finishedAt }),
          ...(patch.manifestHash === undefined ? {} : { manifest_hash: patch.manifestHash }),
          updated_at: new Date(),
        })
        .where('id', '=', scanId)
        .execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async insertItems(tx: Tx, items: readonly EcosystemItemRow[]): Promise<void> {
    try {
      const trx = txOf(tx);
      for (let start = 0; start < items.length; start += INSERT_BATCH_SIZE) {
        const batch = items.slice(start, start + INSERT_BATCH_SIZE);
        await trx
          .insertInto('public.ecosystem_item')
          .values(batch.map(itemColumns))
          .onConflict((conflict) => conflict.columns(['scan_id', 'path']).doNothing())
          .execute();
      }
      const withDetails = items.filter(
        (item) => item.mergeInto !== null || item.moveDestinationJson !== null,
      );
      for (const scanId of new Set(withDetails.map((item) => item.scanId))) {
        const envelope = await lockEnvelope(trx, scanId);
        if (envelope === null) {
          continue;
        }
        const decisions = { ...envelope.decisions };
        for (const item of withDetails.filter((entry) => entry.scanId === scanId)) {
          decisions[item.path] = {
            mergeInto: item.mergeInto,
            moveDestinationJson: item.moveDestinationJson,
          };
        }
        await saveEnvelope(trx, scanId, { ...envelope, decisions });
      }
    } catch (error) {
      throwMapped(error);
    }
  }

  async findLatestScan(tx: Tx): Promise<EcosystemScanRow | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.ecosystem_scan')
        .selectAll()
        .orderBy('started_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined ? null : scanOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async findScanById(tx: Tx, scanId: string): Promise<EcosystemScanRow | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.ecosystem_scan')
        .selectAll()
        .where('id', '=', scanId)
        .executeTakeFirst();
      return row === undefined ? null : scanOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async listRecentCompletedScans(tx: Tx, limit: number): Promise<readonly EcosystemScanRow[]> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.ecosystem_scan')
        .selectAll()
        .where('status', '=', 'completed')
        .orderBy('started_at', 'desc')
        .orderBy('id', 'desc')
        .limit(Math.max(0, Math.floor(limit)))
        .execute();
      return rows.map(scanOf);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async loadItemsForScan(tx: Tx, scanId: string): Promise<readonly EcosystemItemRow[]> {
    try {
      const trx = txOf(tx);
      const scan = await trx
        .selectFrom('public.ecosystem_scan')
        .select('report')
        .where('id', '=', scanId)
        .executeTakeFirst();
      const envelope = scan === undefined ? emptyEnvelope(null) : envelopeOf(scan);
      const rows = await trx
        .selectFrom('public.ecosystem_item')
        .selectAll()
        .where('scan_id', '=', scanId)
        .orderBy('path', 'asc')
        .execute();
      return rows.map((row) => itemOf(row, envelope));
    } catch (error) {
      return throwMapped(error);
    }
  }

  async updateItemDecision(
    tx: Tx,
    scanId: string,
    path: string,
    patch: {
      readonly decision: EcosystemItemRow['decision'];
      readonly mergeInto: string | null;
      readonly moveDestinationJson: string | null;
    },
  ): Promise<void> {
    try {
      const trx = txOf(tx);
      await trx
        .updateTable('public.ecosystem_item')
        .set({ decision: patch.decision, updated_at: new Date() })
        .where('scan_id', '=', scanId)
        .where('path', '=', path)
        .execute();
      const envelope = await lockEnvelope(trx, scanId);
      if (envelope === null) {
        return;
      }
      const decisions = { ...envelope.decisions };
      if (patch.mergeInto === null && patch.moveDestinationJson === null) {
        delete decisions[path];
      } else {
        decisions[path] = {
          mergeInto: patch.mergeInto,
          moveDestinationJson: patch.moveDestinationJson,
        };
      }
      await saveEnvelope(trx, scanId, { ...envelope, decisions });
    } catch (error) {
      throwMapped(error);
    }
  }

  async recordBackup(
    tx: Tx,
    scanId: string,
    archiveId: string,
    manifestSha256: string,
  ): Promise<void> {
    try {
      const trx = txOf(tx);
      const envelope = await lockEnvelope(trx, scanId);
      if (envelope === null) {
        throwFailure('not_found', 'ecosystem scan not found');
      }
      await saveEnvelope(trx, scanId, { ...envelope, backup: { archiveId, manifestSha256 } });
    } catch (error) {
      throwMapped(error);
    }
  }

  async getBackupManifest(
    tx: Tx,
    scanId: string,
  ): Promise<{ readonly archiveId: string; readonly manifestSha256: string } | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.ecosystem_scan')
        .select('report')
        .where('id', '=', scanId)
        .executeTakeFirst();
      return row === undefined ? null : envelopeOf(row).backup;
    } catch (error) {
      return throwMapped(error);
    }
  }

  /** Stamps each moved path as applied and records the archive path of archived items. */
  async recordApplyResult(
    tx: Tx,
    scanId: string,
    appliedPaths: readonly string[],
    failedPath: string | null,
  ): Promise<void> {
    void failedPath;
    if (appliedPaths.length === 0) {
      return;
    }
    try {
      const trx = txOf(tx);
      const appliedAt = new Date();
      const date = appliedAt.toISOString().slice(0, 10);
      const envelope = await lockEnvelope(trx, scanId);
      const rows = await trx
        .selectFrom('public.ecosystem_item')
        .select(['path', 'decision'])
        .where('scan_id', '=', scanId)
        .where('path', 'in', [...appliedPaths])
        .execute();
      for (const row of rows) {
        const detail = envelope?.decisions[row.path];
        const archived = movesToArchive(row.decision, detail?.moveDestinationJson ?? null);
        await trx
          .updateTable('public.ecosystem_item')
          .set({
            applied_at: appliedAt,
            updated_at: appliedAt,
            ...(archived ? { archived_path: archivedPathFor(row.path, date) } : {}),
          })
          .where('scan_id', '=', scanId)
          .where('path', '=', row.path)
          .execute();
      }
    } catch (error) {
      throwMapped(error);
    }
  }

  async archivedItemsForDate(tx: Tx, date: string): Promise<readonly RestoreOperation[]> {
    const prefix = `${ARCHIVE_ROOT}/${date}/`;
    try {
      const rows = await txOf(tx)
        .selectFrom('public.ecosystem_item')
        .select(['path', 'archived_path', 'content_hash'])
        .where(sql<boolean>`starts_with(archived_path, ${prefix})`)
        .orderBy('applied_at', 'asc')
        .orderBy('path', 'asc')
        .execute();
      const operations: RestoreOperation[] = [];
      for (const row of rows) {
        if (row.archived_path !== null) {
          operations.push({
            archivePath: row.archived_path,
            originalPath: row.path,
            expectedSha256: row.content_hash ?? '',
          });
        }
      }
      return operations;
    } catch (error) {
      return throwMapped(error);
    }
  }

  async markRestored(tx: Tx, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    try {
      await txOf(tx)
        .updateTable('public.ecosystem_item')
        .set({ decision: 'keep', archived_path: null, updated_at: new Date() })
        .where('path', 'in', [...paths])
        .where('archived_path', 'is not', null)
        .execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async loadVerifyResults(
    tx: Tx,
    scanId: string,
    phase: 'before' | 'after',
  ): Promise<readonly SmokeTaskResultRow[] | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.ecosystem_scan')
        .select('report')
        .where('id', '=', scanId)
        .executeTakeFirst();
      return row === undefined ? null : (envelopeOf(row).verify[phase] ?? null);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async storeVerifyResults(
    tx: Tx,
    scanId: string,
    phase: 'before' | 'after',
    results: readonly SmokeTaskResultRow[],
  ): Promise<void> {
    try {
      const trx = txOf(tx);
      const envelope = await lockEnvelope(trx, scanId);
      if (envelope === null) {
        throwFailure('not_found', 'ecosystem scan not found');
      }
      await saveEnvelope(trx, scanId, {
        ...envelope,
        verify: { ...envelope.verify, [phase]: results.map((entry) => ({ ...entry })) },
      });
    } catch (error) {
      throwMapped(error);
    }
  }
}

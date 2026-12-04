// SPDX-License-Identifier: Apache-2.0
// Ecosystem audit orchestration: scan, decide, backup, apply, restore, baseline, drift, verify.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  buildLockfile,
  buildScanReport,
  compareMeasures,
  computeDrift,
  duplicateGroupByPath,
  estimateItemTokens,
  findDuplicateGroups,
  planApply,
  serialiseScanReport,
  validateDecision,
  type ApplyPlan,
  type DecisionInput,
  type EcosystemDrift,
  type EcosystemLock,
  type EcosystemLockEntry,
  type EcosystemMoveDestination,
  type EcosystemScanItem,
  type EcosystemScanReport,
  type MeasureDeltas,
  type ValidateDecisionContext,
} from '@ambrosio/domain-platform';
import {
  appError,
  createEvent,
  hashPayload,
  type Iso8601,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { EcosystemManifestEntry } from '@ambrosio/schemas';

import { restoreEcosystemArchive, type RestoreOutcome } from './ecosystem-restore-v2';
import type {
  EcosystemItemRow,
  EcosystemPorts,
  EcosystemScanRow,
  SmokeTaskId,
  SmokeTaskResultRow,
} from './ports/ecosystem';

/** Fixed smoke tasks for verify before/after a purge (identifiers only; adapters run the probes). */
export const SMOKE_TASKS: readonly SmokeTaskId[] = [
  'read_only_code_question',
  'small_edit_in_test_repo',
  'ticket_lookup',
  'glean_search',
  'skill_invocation',
] as const;

export type ScanPhase = 'before' | 'after';

export class EcosystemService {
  private readonly deps: AppDeps;
  private readonly ports: EcosystemPorts;

  constructor(deps: AppDeps, ports: EcosystemPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async scan(ctx: UseCaseContext): Promise<Result<{ readonly scanId: string }>> {
    if (!this.deps.toggles.isOn('ecosystem.scan')) {
      return err(appError('toggle_off', 'ecosystem scan is disabled'));
    }
    const scanned = await this.ports.scanner.scan(ctx);
    if (!scanned.ok) {
      return scanned;
    }
    const unusedDays = this.deps.settings.get('ecosystem.unusedDays');
    const report = buildScanReport(scanned.value, this.deps.clock.now(), unusedDays);
    const duplicateGroups = findDuplicateGroups(scanned.value);
    const groupByPath = duplicateGroupByPath(duplicateGroups);
    const manifestDigest = hashPayload(
      scanned.value.map((item) => ({
        path: item.entry.path,
        contentHash: item.contentHash,
      })),
    );

    const scanId = this.deps.ids.next();
    const startedAt = this.deps.clock.now().toISOString();

    const itemRows: EcosystemItemRow[] = scanned.value.map((item) =>
      toItemRow(
        scanId,
        item,
        this.deps.ids,
        groupByPath.get(item.entry.path) ?? item.entry.duplicateGroup,
      ),
    );

    await this.deps.uow.run(async (tx) => {
      const scanRow: EcosystemScanRow = {
        id: scanId,
        status: 'completed',
        startedAt,
        finishedAt: startedAt,
        manifestHash: manifestDigest,
        report: JSON.parse(serialiseScanReport(report)) as Record<string, unknown>,
      };
      await this.ports.ecosystem.insertScan(tx, scanRow);
      await this.ports.ecosystem.insertItems(tx, itemRows);
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'ecosystem.scanned',
            aggregate: 'ecosystem_scan',
            aggregateId: scanId,
            actor: ctx.actor,
            payload: {
              scanId,
              itemCount: itemRows.length,
              manifestHash: manifestDigest,
            },
          },
          this.deps.clock,
        ),
      ]);
    });

    return ok({ scanId });
  }

  async decide(
    ctx: UseCaseContext,
    scanId: string,
    decisions: ReadonlyMap<string, DecisionInput>,
  ): Promise<Result<void>> {
    void ctx;
    const latest = await this.deps.uow.read(async (tx) => this.ports.ecosystem.findLatestScan(tx));
    if (latest === null || latest.id !== scanId) {
      return err(appError('stale', 'decisions must target the latest scan'));
    }
    const rows = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.loadItemsForScan(tx, scanId),
    );
    const items = rows.map(rowToScanItem);
    const duplicateGroups = findDuplicateGroups(items);
    const groupByPath = duplicateGroupByPath(duplicateGroups);
    const knownPaths = new Set(items.map((item) => item.entry.path));
    const context: ValidateDecisionContext = {
      duplicateGroups: groupByPath,
      knownPaths,
      decisions,
    };

    const invalid: { readonly path: string; readonly message: string }[] = [];
    for (const [path, input] of decisions) {
      const item = items.find((i) => i.entry.path === path);
      if (item === undefined) {
        invalid.push({ path, message: 'unknown path' });
        continue;
      }
      const validated = validateDecision(item, input, context);
      if (!validated.ok) {
        invalid.push({ path, message: validated.error.message });
      }
    }

    if (invalid.length > 0) {
      return err(
        appError('validation_failed', 'one or more decisions are invalid', {
          invalid,
        }),
      );
    }

    await this.deps.uow.run(async (tx) => {
      for (const [path, input] of decisions) {
        await this.ports.ecosystem.updateItemDecision(
          tx,
          scanId,
          path,
          decisionPatchFromInput(input),
        );
      }
    });
    return ok(undefined);
  }

  async backup(
    ctx: UseCaseContext,
    scanId: string,
  ): Promise<Result<{ readonly archiveId: string; readonly manifestSha256: string }>> {
    const rows = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.loadItemsForScan(tx, scanId),
    );
    const items = rows.map(rowToScanItem);
    const created = await this.ports.backup.create(ctx, scanId, items);
    if (!created.ok) {
      return created;
    }
    await this.deps.uow.run(async (tx) => {
      await this.ports.ecosystem.recordBackup(
        tx,
        scanId,
        created.value.archiveId,
        created.value.manifestSha256,
      );
    });
    return ok(created.value);
  }

  async apply(
    ctx: UseCaseContext,
    scanId: string,
    approvalId: string | undefined,
  ): Promise<
    Result<{
      readonly moved: readonly string[];
      readonly drafts: ApplyPlan['operations'];
      readonly failure: { readonly path: string; readonly message: string } | null;
    }>
  > {
    void ctx;
    if (!this.deps.toggles.isOn('ecosystem.apply')) {
      return err(appError('toggle_off', 'ecosystem apply is disabled'));
    }

    const backupMeta = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.getBackupManifest(tx, scanId),
    );
    if (backupMeta === null) {
      return err(appError('precondition_failed', 'backup is required before apply'));
    }

    const rows = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.loadItemsForScan(tx, scanId),
    );
    const items = rows.map(rowToScanItem);
    const archiveDate = this.deps.clock.now().toISOString().slice(0, 10);
    const decisions = decisionsFromRows(rows);
    const planned = planApply(items, decisions, archiveDate);
    if (!planned.ok) {
      return planned;
    }

    const consume = await this.deps.uow.run(async (tx) =>
      this.ports.approvals.consume(tx, {
        approvalId,
        action: 'ecosystem.apply',
        payload: planned.value,
      }),
    );
    if (!consume.ok) {
      return consume;
    }

    const moved: string[] = [];
    const drafts: ApplyPlan['operations'][number][] = [];
    let failure: { readonly path: string; readonly message: string } | null = null;

    for (const op of planned.value.operations) {
      if (op.kind === 'draft_repo_pr') {
        drafts.push(op);
        continue;
      }
      if (op.kind !== 'move') {
        continue;
      }
      const result = await this.ports.mover.move(op.from, op.to);
      if (!result.ok) {
        failure = { path: op.from, message: result.errorMessage ?? 'move failed' };
        break;
      }
      moved.push(op.from);
    }

    await this.deps.uow.run(async (tx) => {
      await this.ports.ecosystem.recordApplyResult(tx, scanId, moved, failure?.path ?? null);
    });

    return ok({ moved, drafts, failure });
  }

  async restore(ctx: UseCaseContext, date: string): Promise<Result<RestoreOutcome>> {
    return restoreEcosystemArchive(this.deps, this.ports, ctx, date);
  }

  async baseline(ctx: UseCaseContext, scanId: string): Promise<Result<void>> {
    const rows = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.loadItemsForScan(tx, scanId),
    );
    const items = rows.map(rowToScanItem);
    const lock = buildLockfile(items);
    if (!lock.ok) {
      return lock;
    }
    const yaml = lockfileToYaml(lock.value);
    return this.ports.lockfile.writeLockfile(ctx, yaml);
  }

  async drift(ctx: UseCaseContext): Promise<Result<EcosystemDrift>> {
    const lockText = await this.ports.lockfile.readLockfile(ctx);
    if (!lockText.ok) {
      return lockText;
    }
    const parsed = parseLockfileYaml(lockText.value);
    if (!parsed.ok) {
      return parsed;
    }
    const fresh = await this.ports.scanner.scan(ctx);
    if (!fresh.ok) {
      return fresh;
    }
    const currentLock = buildLockfile(fresh.value);
    if (!currentLock.ok) {
      return currentLock;
    }
    return ok(computeDrift(parsed.value, currentLock.value));
  }

  async verify(
    ctx: UseCaseContext,
    scanId: string,
    phase: ScanPhase,
  ): Promise<
    Result<{
      readonly results: readonly SmokeTaskResultRow[];
      readonly measureComparison?: MeasureDeltas;
      readonly taskDeltas?: readonly {
        readonly taskId: SmokeTaskId;
        readonly durationDeltaMs: number;
        readonly okDelta: number;
      }[];
    }>
  > {
    const results: SmokeTaskResultRow[] = [];
    for (const taskId of SMOKE_TASKS) {
      const run = await this.ports.smoke.run(ctx, { taskId });
      results.push({
        taskId: run.taskId,
        ok: run.ok,
        durationMs: run.durationMs,
        detail: run.detail,
      });
    }

    await this.deps.uow.run(async (tx) => {
      await this.ports.ecosystem.storeVerifyResults(tx, scanId, phase, results);
    });

    const beforeSmoke = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.loadVerifyResults(tx, scanId, 'before'),
    );
    const afterSmoke =
      phase === 'after'
        ? results
        : await this.deps.uow.read(async (tx) =>
            this.ports.ecosystem.loadVerifyResults(tx, scanId, 'after'),
          );

    if (beforeSmoke === null || afterSmoke === null) {
      return ok({ results });
    }

    const scanRow = await this.deps.uow.read(async (tx) =>
      this.ports.ecosystem.findScanById(tx, scanId),
    );
    if (scanRow === null || scanRow.report === null) {
      return ok({ results });
    }
    const beforeReport = scanRow.report as unknown as EcosystemScanReport;
    const fresh = await this.ports.scanner.scan(ctx);
    if (!fresh.ok) {
      return fresh;
    }
    const unusedDays = this.deps.settings.get('ecosystem.unusedDays');
    const afterReport = buildScanReport(fresh.value, this.deps.clock.now(), unusedDays);

    const taskDeltas = SMOKE_TASKS.map((taskId) => {
      const b = beforeSmoke.find((r) => r.taskId === taskId);
      const a = afterSmoke.find((r) => r.taskId === taskId);
      const durationDeltaMs = (a?.durationMs ?? 0) - (b?.durationMs ?? 0);
      const okDelta = Number(a?.ok ?? false) - Number(b?.ok ?? false);
      return { taskId, durationDeltaMs, okDelta };
    });

    return ok({
      results,
      measureComparison: compareMeasures(beforeReport.measures, afterReport.measures),
      taskDeltas,
    });
  }
}

function toItemRow(
  scanId: string,
  item: EcosystemScanItem,
  ids: AppDeps['ids'],
  duplicateGroupOverride?: string | null,
): EcosystemItemRow {
  const tokens = estimateItemTokens(item);
  const duplicateGroup = duplicateGroupOverride ?? item.entry.duplicateGroup;
  return {
    id: ids.next(),
    scanId,
    path: item.entry.path,
    kind: item.entry.kind,
    tool: item.entry.tool,
    scope: item.entry.scope,
    owner: item.entry.owner,
    bytes: item.entry.bytes,
    alwaysOnTokens: tokens.alwaysOnTokens,
    onDemandTokens: tokens.onDemandTokens,
    contentHash: item.contentHash,
    duplicateGroup,
    mcpWriteTools: item.entry.mcpWriteTools === null ? null : [...item.entry.mcpWriteTools],
    lastModified: isoDateToTimestamp(item.entry.lastModified),
    decision: item.entry.decision,
    mergeInto: null,
    moveDestinationJson: null,
  };
}

function isoDateToTimestamp(date: string): Iso8601 {
  return `${date}T00:00:00.000Z`;
}

function rowToScanItem(row: EcosystemItemRow): EcosystemScanItem {
  const mcpWrite = row.mcpWriteTools === null ? null : [...row.mcpWriteTools];
  const entry = {
    path: row.path,
    kind: row.kind,
    tool: row.tool ?? 'other',
    scope: row.scope ?? 'global',
    owner: row.owner ?? 'me',
    bytes: row.bytes ?? 0,
    alwaysOnTokens: row.alwaysOnTokens ?? 0,
    onDemandTokens: row.onDemandTokens ?? 0,
    duplicateGroup: row.duplicateGroup,
    mcpWriteTools: mcpWrite,
    lastModified: timestampToIsoDate(row.lastModified),
    decision: row.decision,
  } satisfies EcosystemManifestEntry;
  return {
    entry,
    contentHash: row.contentHash ?? '',
    trackedInGit: row.owner === 'repo',
    lastUsedAt: null,
    mcpTools: undefined,
    alwaysApply: undefined,
    content: undefined,
  } as EcosystemScanItem;
}

function timestampToIsoDate(iso: Iso8601 | null): string {
  if (iso === null) {
    return '1970-01-01';
  }
  return iso.slice(0, 10);
}

function decisionsFromRows(rows: readonly EcosystemItemRow[]): Map<string, DecisionInput> {
  const map = new Map<string, DecisionInput>();
  for (const row of rows) {
    const input = decisionInputFromRow(row);
    if (input !== null) {
      map.set(row.path, input);
    }
  }
  return map;
}

function decisionPatchFromInput(input: DecisionInput): {
  readonly decision: EcosystemItemRow['decision'];
  readonly mergeInto: string | null;
  readonly moveDestinationJson: string | null;
} {
  return {
    decision: input.decision,
    mergeInto: input.mergeInto ?? null,
    moveDestinationJson: input.destination !== undefined ? JSON.stringify(input.destination) : null,
  };
}

function decisionInputFromRow(row: EcosystemItemRow): DecisionInput | null {
  if (row.decision === null) {
    return null;
  }
  const base: DecisionInput = { decision: row.decision };
  if (row.decision === 'merge') {
    if (row.mergeInto === null || row.mergeInto.length === 0) {
      return base;
    }
    return { ...base, mergeInto: row.mergeInto };
  }
  if (row.decision === 'move') {
    const destination = parseMoveDestinationJson(row.moveDestinationJson);
    if (destination === null) {
      return base;
    }
    return { ...base, destination };
  }
  return base;
}

function parseMoveDestinationJson(json: string | null): EcosystemMoveDestination | null {
  if (json === null || json.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object' || !('kind' in parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const kind = record.kind;
    if (kind === 'archive') {
      return { kind: 'archive' };
    }
    if (
      kind === 'repo' &&
      typeof record.repositoryId === 'string' &&
      typeof record.path === 'string'
    ) {
      return {
        kind: 'repo',
        repositoryId: record.repositoryId,
        path: record.path,
      };
    }
    if (
      kind === 'pack' &&
      typeof record.packRoot === 'string' &&
      typeof record.relativePath === 'string'
    ) {
      return { kind: 'pack', packRoot: record.packRoot, relativePath: record.relativePath };
    }
  } catch {
    return null;
  }
  return null;
}

function lockfileToYaml(lock: EcosystemLock): string {
  return `${JSON.stringify({ version: 1, entries: lock.entries }, null, 2)}\n`;
}

function parseLockfileYaml(text: string): Result<EcosystemLock> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object') {
      return err(appError('validation_failed', 'lockfile must be a JSON object'));
    }
    const record = parsed as Record<string, unknown>;
    const entries = record.entries;
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
      return err(appError('validation_failed', 'lockfile entries missing'));
    }
    const normalised: EcosystemLock['entries'] = {};
    for (const [key, value] of Object.entries(entries)) {
      const row = value as Record<string, unknown>;
      const entry: EcosystemLockEntry = {
        path: String(row.path),
        kind: row.kind as EcosystemLockEntry['kind'],
        tool: row.tool as EcosystemLockEntry['tool'],
        scope: row.scope as EcosystemLockEntry['scope'],
        contentHash: String(row.contentHash),
        alwaysOnTokens: Number(row.alwaysOnTokens),
        onDemandTokens: Number(row.onDemandTokens),
      };
      normalised[key] = entry;
    }
    return ok({ entries: normalised });
  } catch {
    return err(appError('validation_failed', 'lockfile is not valid JSON'));
  }
}

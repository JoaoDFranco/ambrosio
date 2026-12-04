// SPDX-License-Identifier: Apache-2.0
// Ungated, audited restore of archived ecosystem items to the paths an approved apply recorded.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, createEvent, parseIso, type Result, err, ok } from '@ambrosio/kernel';

import type { EcosystemPorts, RestoreOperation } from './ports/ecosystem';

export type RestoreOutcome = {
  readonly date: string;
  readonly archivePath: string;
  readonly restored: readonly string[];
  readonly mismatches: readonly { path: string; detail: string }[];
  readonly outcome: 'restored' | 'partial' | 'failed';
};

const ISO_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ABSOLUTE_PATH_PATTERN = /^(\/|[A-Za-z]:[\\/])/;

function validateDate(date: string): Result<void> {
  if (!ISO_DATE_ONLY_PATTERN.test(date)) {
    return err(appError('validation_failed', 'date must be YYYY-MM-DD'));
  }
  const parsedDate = parseIso(`${date}T00:00:00.000Z`);
  if (!parsedDate.ok || parsedDate.value.toISOString().slice(0, 10) !== date) {
    return err(appError('validation_failed', 'date is not a valid calendar day'));
  }
  return ok(undefined);
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).includes('..');
}

function checkPlanPaths(operations: readonly RestoreOperation[], date: string): Result<void> {
  const archiveSegment = `/archive/${date}/`;
  for (const op of operations) {
    const archive = op.archivePath.replaceAll('\\', '/');
    const archiveOk = archive.includes(archiveSegment) && !hasParentSegment(archive);
    const originalOk =
      ABSOLUTE_PATH_PATTERN.test(op.originalPath) && !hasParentSegment(op.originalPath);
    if (!archiveOk || !originalOk) {
      return err(
        appError('validation_failed', 'restore path is outside the archive for the date', {
          reason: 'restore_path_outside_archive',
          archivePath: op.archivePath,
          originalPath: op.originalPath,
        }),
      );
    }
  }
  return ok(undefined);
}

function archiveRootOf(operations: readonly RestoreOperation[], date: string): string {
  const first = operations[0];
  if (first === undefined) {
    return '';
  }
  const archive = first.archivePath.replaceAll('\\', '/');
  const marker = `/archive/${date}/`;
  return archive.slice(0, archive.indexOf(marker) + marker.length - 1);
}

export async function restoreEcosystemArchive(
  deps: Pick<AppDeps, 'uow' | 'events' | 'clock' | 'ids' | 'logger'>,
  ports: Pick<EcosystemPorts, 'backup' | 'mover' | 'ecosystem'>,
  ctx: UseCaseContext,
  date: string,
): Promise<Result<RestoreOutcome>> {
  const validDate = validateDate(date);
  if (!validDate.ok) {
    return validDate;
  }
  const operations = await deps.uow.run((tx) => ports.ecosystem.archivedItemsForDate(tx, date));
  if (operations.length === 0) {
    return err(appError('not_found', 'no archived items are recorded for that date', { date }));
  }
  const checked = checkPlanPaths(operations, date);
  if (!checked.ok) {
    return checked;
  }

  const restored: string[] = [];
  const mismatches: { path: string; detail: string }[] = [];
  let failure: { path: string; message: string } | null = null;
  for (const op of operations) {
    const archived = await ports.backup.verifyRestoredDigest(op.archivePath, op.expectedSha256);
    if (!archived.ok) {
      mismatches.push({ path: op.archivePath, detail: archived.error.message });
      continue;
    }
    const moved = await ports.mover.restore(op.archivePath, op.originalPath);
    if (!moved.ok) {
      failure = { path: op.originalPath, message: moved.errorMessage ?? 'restore move failed' };
      break;
    }
    restored.push(op.originalPath);
    const verified = await ports.backup.verifyRestoredDigest(op.originalPath, op.expectedSha256);
    if (!verified.ok) {
      mismatches.push({ path: op.originalPath, detail: verified.error.message });
    }
  }

  let outcome: RestoreOutcome['outcome'] = 'restored';
  if (failure !== null) {
    outcome = 'failed';
  } else if (mismatches.length > 0) {
    outcome = 'partial';
  }
  const result: RestoreOutcome = {
    date,
    archivePath: archiveRootOf(operations, date),
    restored,
    mismatches,
    outcome,
  };

  await deps.uow.run(async (tx) => {
    await deps.events.append(tx, [
      createEvent(
        {
          type: 'ecosystem.restored',
          aggregate: 'ecosystem_restore',
          aggregateId: date,
          actor: ctx.actor,
          payload: {
            workspaceId: ctx.workspaceId,
            date,
            archivePath: result.archivePath,
            items: restored,
            mismatches,
            outcome,
            actor: ctx.actor,
          },
        },
        deps.clock,
      ),
    ]);
    await ports.ecosystem.markRestored(tx, restored);
  });

  if (failure !== null) {
    deps.logger.warn('ecosystem restore stopped after a move failure', {
      date,
      path: failure.path,
    });
    return err(
      appError('external_failed', failure.message, {
        path: failure.path,
        restoredPaths: restored,
      }),
    );
  }
  if (outcome === 'partial') {
    return err(
      appError('invariant_violated', 'restored file digests do not match manifest', {
        mismatches,
      }),
    );
  }
  return ok(result);
}

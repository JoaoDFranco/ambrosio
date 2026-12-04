// SPDX-License-Identifier: Apache-2.0
// Purge decisions, validation, and reversible apply plans.

import { appError, parseIso, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import type { EcosystemDecision } from '@ambrosio/schemas';

import { duplicateGroupByPath, findDuplicateGroups } from './duplicates';
import type { EcosystemScanItem } from './scan-model';

export type { EcosystemDecision };

export type EcosystemMoveDestination =
  | { readonly kind: 'archive' }
  | { readonly kind: 'repo'; readonly repositoryId: string; readonly path: string }
  | { readonly kind: 'pack'; readonly packRoot: string; readonly relativePath: string };

export interface ValidateDecisionContext {
  readonly duplicateGroups: ReadonlyMap<string, string>;
  readonly knownPaths: ReadonlySet<string>;
  readonly decisions: ReadonlyMap<string, DecisionInput>;
}

export interface DecisionInput {
  readonly decision: EcosystemDecision;
  readonly mergeInto?: string;
  readonly destination?: EcosystemMoveDestination;
}

export interface MoveOperation {
  readonly kind: 'move';
  readonly from: string;
  readonly to: string;
  readonly inverse: {
    readonly kind: 'move';
    readonly from: string;
    readonly to: string;
  };
}

export interface DraftRepoPrOperation {
  readonly kind: 'draft_repo_pr';
  readonly path: string;
  readonly decision: EcosystemDecision;
  readonly mergeInto?: string;
  readonly destination?: EcosystemMoveDestination;
  readonly inverse: {
    readonly kind: 'noop';
    readonly path: string;
  };
}

export type ApplyOperation = MoveOperation | DraftRepoPrOperation;

export interface ApplyPlan {
  readonly operations: readonly ApplyOperation[];
}

const ARCHIVE_HOME = '~/.ambrosio/archive';

const ARCHIVE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function validateArchiveDate(archiveDate: string): Result<string, AppError> {
  if (!ARCHIVE_DATE_PATTERN.test(archiveDate)) {
    return err(appError('validation_failed', 'archive date must be YYYY-MM-DD'));
  }
  const parsed = parseIso(`${archiveDate}T00:00:00.000Z`);
  if (!parsed.ok) {
    return err(appError('validation_failed', 'archive date is not a valid calendar day'));
  }
  const normalised = parsed.value.toISOString().slice(0, 10);
  if (normalised !== archiveDate) {
    return err(appError('validation_failed', 'archive date is not a valid calendar day'));
  }
  return ok(archiveDate);
}

function hasParentSegment(path: string): boolean {
  return path.split('/').some((segment) => segment === '..');
}

function normaliseRelativePath(
  path: string,
  options?: { readonly preserveHomePrefix?: boolean },
): Result<string, AppError> {
  if (hasParentSegment(path)) {
    return err(appError('validation_failed', 'path contains parent segments'));
  }
  let trimmed = path;
  if (trimmed.startsWith('~/')) {
    if (options?.preserveHomePrefix) {
      const afterHome = trimmed.slice(2);
      const homeSegments = afterHome.split('/');
      if (homeSegments.some((segment) => segment.length === 0)) {
        return err(appError('validation_failed', 'path contains empty segments'));
      }
      return ok(trimmed);
    }
    trimmed = trimmed.slice(2);
  } else if (trimmed.startsWith('/')) {
    return err(appError('validation_failed', 'absolute paths are not supported'));
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return err(appError('validation_failed', 'path contains empty segments'));
  }
  return ok(trimmed);
}

function isPathUnderRoot(resolvedPath: string, root: string): boolean {
  if (resolvedPath === root) {
    return true;
  }
  return resolvedPath.startsWith(`${root}/`);
}

function validateRepoMoveDestination(
  destination: Extract<EcosystemMoveDestination, { kind: 'repo' }>,
): Result<Extract<EcosystemMoveDestination, { kind: 'repo' }>, AppError> {
  if (destination.repositoryId.length === 0) {
    return err(appError('validation_failed', 'repository move requires repositoryId'));
  }
  const pathResult = normaliseRelativePath(destination.path);
  if (!pathResult.ok) {
    return pathResult;
  }
  return ok(destination);
}

function resolvePackMovePath(
  destination: Extract<EcosystemMoveDestination, { kind: 'pack' }>,
): Result<string, AppError> {
  const rootResult = normaliseRelativePath(destination.packRoot, { preserveHomePrefix: true });
  if (!rootResult.ok) {
    return rootResult;
  }
  const relativeResult = normaliseRelativePath(destination.relativePath);
  if (!relativeResult.ok) {
    return relativeResult;
  }
  const root = rootResult.value;
  const resolved = `${root}/${relativeResult.value}`;
  if (!isPathUnderRoot(resolved, root)) {
    return err(appError('validation_failed', 'pack destination escapes pack root'));
  }
  return ok(resolved);
}

function validateMoveDestination(
  item: EcosystemScanItem,
  destination: EcosystemMoveDestination,
): Result<EcosystemMoveDestination, AppError> {
  void item;
  if (destination.kind === 'archive') {
    return ok(destination);
  }
  if (destination.kind === 'repo') {
    return validateRepoMoveDestination(destination);
  }
  const resolved = resolvePackMovePath(destination);
  if (!resolved.ok) {
    return err(resolved.error);
  }
  return ok(destination);
}

function mirrorUnderArchive(sourcePath: string, archiveDate: string): Result<string, AppError> {
  const validatedDate = validateArchiveDate(archiveDate);
  if (!validatedDate.ok) {
    return validatedDate;
  }
  const relative = normaliseRelativePath(sourcePath);
  if (!relative.ok) {
    return relative;
  }
  const destination = `${ARCHIVE_HOME}/${validatedDate.value}/${relative.value}`;
  return ok(destination);
}

export function isRepositoryOwned(item: EcosystemScanItem): boolean {
  return item.entry.owner === 'repo' || item.trackedInGit;
}

export function defaultDecision(item: EcosystemScanItem): EcosystemDecision {
  void item;
  return 'keep';
}

export function validateDecision(
  item: EcosystemScanItem,
  input: DecisionInput,
  context: ValidateDecisionContext,
): Result<DecisionInput, AppError> {
  const { duplicateGroups, knownPaths, decisions } = context;
  if (hasParentSegment(item.entry.path)) {
    return err(appError('validation_failed', 'path contains parent segments'));
  }

  if (input.decision === 'merge') {
    const target = input.mergeInto;
    if (target === undefined || target.length === 0) {
      return err(appError('validation_failed', 'merge requires mergeInto'));
    }
    if (!knownPaths.has(target)) {
      return err(appError('validation_failed', 'merge target path is unknown'));
    }
    const itemGroup = duplicateGroups.get(item.entry.path);
    const targetGroup = duplicateGroups.get(target);
    if (itemGroup === undefined || targetGroup === undefined || itemGroup !== targetGroup) {
      return err(appError('validation_failed', 'merge target must share duplicate group'));
    }
    if (target === item.entry.path) {
      return err(appError('validation_failed', 'merge target must differ from source'));
    }
    const targetDecision = decisions.get(target)?.decision ?? 'keep';
    if (targetDecision !== 'keep') {
      return err(appError('validation_failed', 'merge target must be kept'));
    }
    return ok(input);
  }

  if (input.decision === 'move') {
    const destination = input.destination;
    if (destination === undefined) {
      return err(appError('validation_failed', 'move requires destination'));
    }
    const validatedDestination = validateMoveDestination(item, destination);
    if (!validatedDestination.ok) {
      return validatedDestination;
    }
    return ok(input);
  }

  return ok(input);
}

function plannedMove(from: string, to: string): MoveOperation {
  return {
    kind: 'move',
    from,
    to,
    inverse: {
      kind: 'move',
      from: to,
      to: from,
    },
  };
}

function archiveMove(sourcePath: string, archiveDate: string): Result<MoveOperation, AppError> {
  const destinationResult = mirrorUnderArchive(sourcePath, archiveDate);
  if (!destinationResult.ok) {
    return destinationResult;
  }
  return ok(plannedMove(sourcePath, destinationResult.value));
}

export function planApply(
  items: readonly EcosystemScanItem[],
  decisions: ReadonlyMap<string, DecisionInput>,
  archiveDate: string,
): Result<ApplyPlan, AppError> {
  const archiveDateResult = validateArchiveDate(archiveDate);
  if (!archiveDateResult.ok) {
    return archiveDateResult;
  }
  const groups = findDuplicateGroups(items);
  const groupByPath = duplicateGroupByPath(groups);
  const knownPaths = new Set(items.map((item) => item.entry.path));
  const operations: ApplyOperation[] = [];
  const moveDestinations = new Set<string>();

  for (const decisionPath of decisions.keys()) {
    if (!knownPaths.has(decisionPath)) {
      return err(appError('validation_failed', 'decision path is unknown'));
    }
  }

  for (const item of items) {
    const input = decisions.get(item.entry.path) ?? { decision: defaultDecision(item) };
    const validated = validateDecision(item, input, {
      duplicateGroups: groupByPath,
      knownPaths,
      decisions,
    });
    if (!validated.ok) {
      return validated;
    }
    const decision = validated.value;
    if (decision.decision === 'keep') {
      continue;
    }

    if (isRepositoryOwned(item)) {
      operations.push({
        kind: 'draft_repo_pr',
        path: item.entry.path,
        decision: decision.decision,
        mergeInto: decision.mergeInto,
        destination: decision.destination,
        inverse: { kind: 'noop', path: item.entry.path },
      });
      continue;
    }

    if (decision.decision === 'move') {
      const moveDestination = decision.destination;
      if (moveDestination === undefined) {
        return err(appError('validation_failed', 'move requires destination'));
      }
      if (moveDestination.kind === 'repo') {
        operations.push({
          kind: 'draft_repo_pr',
          path: item.entry.path,
          decision: decision.decision,
          mergeInto: decision.mergeInto,
          destination: decision.destination,
          inverse: { kind: 'noop', path: item.entry.path },
        });
        continue;
      }
      const toResult =
        moveDestination.kind === 'archive'
          ? mirrorUnderArchive(item.entry.path, archiveDate)
          : resolvePackMovePath(moveDestination);
      if (!toResult.ok) {
        return toResult;
      }
      const to = toResult.value;
      if (moveDestinations.has(to)) {
        return err(appError('validation_failed', 'duplicate move destination'));
      }
      moveDestinations.add(to);
      operations.push(plannedMove(item.entry.path, to));
      continue;
    }

    if (decision.decision === 'merge') {
      const keepPath = decision.mergeInto;
      if (keepPath === undefined || keepPath.length === 0) {
        return err(appError('validation_failed', 'merge requires mergeInto'));
      }
      if (item.entry.path === keepPath) {
        continue;
      }
      const moveResult = archiveMove(item.entry.path, archiveDate);
      if (!moveResult.ok) {
        return moveResult;
      }
      if (moveDestinations.has(moveResult.value.to)) {
        return err(appError('validation_failed', 'duplicate archive destination'));
      }
      moveDestinations.add(moveResult.value.to);
      operations.push(moveResult.value);
      continue;
    }

    if (decision.decision === 'archive' || decision.decision === 'remove') {
      const moveResult = archiveMove(item.entry.path, archiveDate);
      if (!moveResult.ok) {
        return moveResult;
      }
      if (moveDestinations.has(moveResult.value.to)) {
        return err(appError('validation_failed', 'duplicate archive destination'));
      }
      moveDestinations.add(moveResult.value.to);
      operations.push(moveResult.value);
    }
  }

  return ok({ operations });
}

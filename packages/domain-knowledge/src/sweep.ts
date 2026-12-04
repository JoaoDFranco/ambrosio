// SPDX-License-Identifier: Apache-2.0
// Name-status diff parsing, glob matching, and sweep hit detection.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { AnchorResolution, CodeAnchor } from './anchors';

export type NameStatusChange =
  | {
      readonly status: 'A' | 'M' | 'D' | 'T';
      readonly path: string;
    }
  | {
      readonly status: 'R' | 'C';
      readonly score: number;
      readonly oldPath: string;
      readonly newPath: string;
    };

export type SweepHit = {
  readonly anchor: CodeAnchor;
  readonly change: NameStatusChange;
  readonly resolutionKind: AnchorResolution['kind'] | 'pending';
};

export type SweepSummary = {
  readonly repo: string;
  readonly fromSha: string;
  readonly toSha: string;
  readonly hitCounts: Readonly<Record<AnchorResolution['kind'] | 'pending', number>>;
};

function parseRenameOrCopy(
  statusToken: string,
  parts: readonly string[],
): Result<NameStatusChange, AppError> {
  const match = /^([RC])(\d+)$/.exec(statusToken);
  if (!match || parts.length !== 2) {
    return err(appError('validation_failed', 'malformed rename or copy line'));
  }
  const score = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isFinite(score) || score > 100) {
    return err(appError('validation_failed', 'malformed rename or copy score'));
  }
  const oldPath = parts[0];
  const newPath = parts[1];
  if (!oldPath || !newPath) {
    return err(appError('validation_failed', 'malformed rename or copy paths'));
  }
  return ok({
    status: match[1] === 'R' ? 'R' : 'C',
    score,
    oldPath,
    newPath,
  });
}

/** Parses `git diff --name-status --find-renames` text; fail closed on any bad line. */
export function parseNameStatus(output: string): Result<readonly NameStatusChange[], AppError> {
  const lines = output
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line.length > 0);
  const changes: NameStatusChange[] = [];
  for (const line of lines) {
    const parts = line.split('\t');
    const statusToken = parts[0];
    if (!statusToken) {
      return err(appError('validation_failed', 'missing status token'));
    }
    if (/^[RC]/.test(statusToken)) {
      const parsed = parseRenameOrCopy(statusToken, parts.slice(1));
      if (!parsed.ok) {
        return parsed;
      }
      changes.push(parsed.value);
      continue;
    }
    if (!/^[AMDT]$/.test(statusToken)) {
      return err(appError('validation_failed', 'unknown name-status token'));
    }
    const path = parts[1];
    if (parts.length !== 2 || !path) {
      return err(appError('validation_failed', 'missing path'));
    }
    changes.push({
      status: statusToken as 'A' | 'M' | 'D' | 'T',
      path,
    });
  }
  return ok(changes);
}

/**
 * Matches one path segment where each `*` stands for any run of characters. The literal pieces
 * between stars must appear in order without overlapping, anchored at both ends.
 */
function matchGlobSegment(pattern: string, text: string): boolean {
  if (pattern === '**') {
    return true;
  }
  if (pattern === '*') {
    return text.length > 0 && !text.includes('/');
  }
  if (!pattern.includes('*')) {
    return pattern === text;
  }
  const pieces = pattern.split('*');
  const first = pieces[0] ?? '';
  const last = pieces[pieces.length - 1] ?? '';
  if (text.length < first.length + last.length) {
    return false;
  }
  if (!text.startsWith(first) || !text.endsWith(last)) {
    return false;
  }
  const limit = text.length - last.length;
  let cursor = first.length;
  for (const piece of pieces.slice(1, -1)) {
    if (piece.length === 0) {
      continue;
    }
    const found = text.indexOf(piece, cursor);
    if (found === -1 || found + piece.length > limit) {
      return false;
    }
    cursor = found + piece.length;
  }
  return true;
}

/** Pure glob matcher supporting `*` and `**` path segments. */
export function matchGlob(pattern: string, path: string): boolean {
  const normalized = path.replace(/^\.\//, '');
  const patternParts = pattern.replace(/^\.\//, '').split('/');
  const pathParts = normalized.split('/');
  return matchGlobParts(patternParts, pathParts);
}

function matchGlobParts(patternParts: readonly string[], pathParts: readonly string[]): boolean {
  if (patternParts.length === 0) {
    return pathParts.length === 0;
  }
  const [head, ...patternRest] = patternParts;
  if (head === '**') {
    if (matchGlobParts(patternRest, pathParts)) {
      return true;
    }
    if (pathParts.length === 0) {
      return false;
    }
    const [, ...pathRest] = pathParts;
    return matchGlobParts(patternParts, pathRest);
  }
  if (pathParts.length === 0) {
    return false;
  }
  const [pathHead, ...pathRest] = pathParts;
  if (!matchGlobSegment(head ?? '', pathHead ?? '')) {
    return false;
  }
  return matchGlobParts(patternRest, pathRest);
}

function pathsForChange(change: NameStatusChange): readonly string[] {
  switch (change.status) {
    case 'R':
    case 'C':
      return [change.oldPath, change.newPath];
    case 'A':
    case 'M':
    case 'D':
    case 'T':
      return [change.path];
    default:
      return [];
  }
}

function anchorMatchesChange(anchor: CodeAnchor, change: NameStatusChange): boolean {
  const paths = pathsForChange(change);
  if (paths.some((path) => path === anchor.path)) {
    return true;
  }
  return anchor.watchGlobs.some((glob) => paths.some((path) => matchGlob(glob, path)));
}

/** Intersects changed paths (including rename sides) with anchors and watch globs. */
export function detectSweepHits(
  changes: readonly NameStatusChange[],
  anchors: readonly CodeAnchor[],
): readonly SweepHit[] {
  const hits: SweepHit[] = [];
  for (const anchor of anchors) {
    for (const change of changes) {
      if (!anchorMatchesChange(anchor, change)) {
        continue;
      }
      hits.push({ anchor, change, resolutionKind: 'pending' });
      break;
    }
  }
  return hits;
}

export function buildSweepSummary(input: {
  readonly repo: string;
  readonly fromSha: string;
  readonly toSha: string;
  readonly hits: readonly SweepHit[];
}): SweepSummary {
  const hitCounts: Record<AnchorResolution['kind'] | 'pending', number> = {
    unchanged: 0,
    moved: 0,
    changed: 0,
    deleted: 0,
    pending: 0,
  };
  for (const hit of input.hits) {
    hitCounts[hit.resolutionKind] += 1;
  }
  return {
    repo: input.repo,
    fromSha: input.fromSha,
    toSha: input.toSha,
    hitCounts,
  };
}

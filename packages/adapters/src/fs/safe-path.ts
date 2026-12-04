// SPDX-License-Identifier: Apache-2.0
// Path containment under an Ambrosio home root: segment validation and symlink-safe resolution.

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

/** Default chosen: caps a single path segment so names stay within common filesystem limits. */
export const MAX_SEGMENT_LENGTH = 255;

/** Rejects empty, traversal, separators, NUL bytes and over-long single path segments. */
export function safeSegment(name: string): Result<string> {
  if (name.length === 0) {
    return err(appError('validation_failed', 'Path segment must not be empty'));
  }
  if (name === '.' || name === '..') {
    return err(appError('validation_failed', 'Path segment must not be . or ..'));
  }
  if (name.includes('/') || name.includes('\\')) {
    return err(appError('validation_failed', 'Path segment must not contain path separators'));
  }
  if (name.includes('\0')) {
    return err(appError('validation_failed', 'Path segment must not contain NUL bytes'));
  }
  if (name.length > MAX_SEGMENT_LENGTH) {
    return err(appError('validation_failed', 'Path segment exceeds maximum length'));
  }
  return ok(name);
}

/** Lexical containment check; sibling paths that share a prefix are not considered inside. */
export function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  if (normalizedCandidate === normalizedRoot) {
    return true;
  }
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedCandidate.startsWith(prefix);
}

function rejectTraversal(root: string, relativePath: string): Result<string> {
  if (path.isAbsolute(relativePath)) {
    return err(appError('validation_failed', 'Relative path must not be absolute'));
  }
  if (relativePath.includes('\0')) {
    return err(appError('validation_failed', 'Relative path must not contain NUL bytes'));
  }
  const joined = path.join(root, relativePath);
  const normalized = path.normalize(joined);
  if (!isInside(root, normalized)) {
    return err(appError('forbidden', 'Relative path escapes the root directory'));
  }
  return ok(normalized);
}

async function realpathSafe(target: string): Promise<Result<string>> {
  try {
    return ok(await realpath(target));
  } catch (cause) {
    return err(appError('unavailable', 'Could not resolve path on disk', undefined, cause));
  }
}

/** Resolves a relative path under root, rejecting traversal and symlink escapes. */
export async function resolveInside(root: string, relativePath: string): Promise<Result<string>> {
  const lexical = rejectTraversal(root, relativePath);
  if (!lexical.ok) {
    return lexical;
  }
  const target = lexical.value;

  const rootReal = await realpathSafe(root);
  if (!rootReal.ok) {
    return rootReal;
  }

  let ancestor = target;
  while (true) {
    try {
      await lstat(ancestor);
      break;
    } catch (cause) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return err(appError('unavailable', 'Could not locate path under root', undefined, cause));
      }
      ancestor = parent;
      if (!isInside(root, ancestor)) {
        return err(appError('forbidden', 'Relative path escapes the root directory'));
      }
    }
  }

  const ancestorReal = await realpathSafe(ancestor);
  if (!ancestorReal.ok) {
    return ancestorReal;
  }
  if (!isInside(rootReal.value, ancestorReal.value)) {
    return err(appError('forbidden', 'Path resolves outside the root directory'));
  }

  const suffix = path.relative(ancestor, target);
  const resolved = suffix === '' ? ancestorReal.value : path.join(ancestorReal.value, suffix);
  if (!isInside(rootReal.value, resolved)) {
    return err(appError('forbidden', 'Path resolves outside the root directory'));
  }
  return ok(path.resolve(resolved));
}

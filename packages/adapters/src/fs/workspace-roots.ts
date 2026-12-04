// SPDX-License-Identifier: Apache-2.0
// Workspace root directories and the containment guard for paths a workspace may touch.

import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { validateWorkspaceSlug, workspaceRootPath } from '@ambrosio/domain-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { WORKSPACES_DIR, type WorkspaceSlug } from '@ambrosio/schemas';

import { isInside, safeSegment } from './safe-path.js';

/** Owner-only access: a workspace root holds one workspace's notes, runs and checkouts. */
const WORKSPACE_ROOT_MODE = 0o700;

const ESCAPE_MESSAGE = 'path escapes workspace';

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isMissingEntry(cause: unknown): boolean {
  const code = errorCode(cause);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function entryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (cause) {
    if (isMissingEntry(cause)) {
      return false;
    }
    throw cause;
  }
}

/**
 * Creates `<home>/workspaces/<slug>` with owner-only access and returns its resolved path. The
 * directory and the `workspaces` directory above it must be real directories; a symbolic link in
 * either place, or any resolution outside `<home>/workspaces`, fails with `forbidden` before a
 * permission change can touch the link target.
 */
export async function ensureWorkspaceRoot(
  home: string,
  slug: WorkspaceSlug,
): Promise<Result<string>> {
  if (home.length === 0 || home.includes('\0') || !path.isAbsolute(home)) {
    return err(appError('validation_failed', 'Ambrosio home must be an absolute path'));
  }
  const validSlug = validateWorkspaceSlug(slug);
  if (!validSlug.ok) {
    return validSlug;
  }
  const root = workspaceRootPath(home, slug);
  const workspacesDir = path.dirname(root);
  try {
    await mkdir(workspacesDir, { recursive: true, mode: WORKSPACE_ROOT_MODE });
    const workspaces = await lstat(workspacesDir);
    if (workspaces.isSymbolicLink() || !workspaces.isDirectory()) {
      return err(appError('forbidden', 'workspaces directory must be a real directory'));
    }
    if (!(await entryExists(root))) {
      try {
        await mkdir(root, { mode: WORKSPACE_ROOT_MODE });
      } catch (cause) {
        if (errorCode(cause) !== 'EEXIST') {
          throw cause;
        }
      }
    }
    const created = await lstat(root);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      return err(appError('forbidden', 'workspace root must be a real directory'));
    }
    const realHome = await realpath(home);
    const realRoot = await realpath(root);
    const allowedParent = path.join(realHome, WORKSPACES_DIR);
    if (realRoot === allowedParent || !isInside(allowedParent, realRoot)) {
      return err(appError('forbidden', 'workspace root resolves outside the workspaces directory'));
    }
    await chmod(root, WORKSPACE_ROOT_MODE);
    return ok(realRoot);
  } catch (cause) {
    return err(appError('unavailable', 'Could not prepare the workspace root', undefined, cause));
  }
}

type NearestAncestor = { readonly real: string; readonly ancestor: string };

async function resolveNearestAncestor(lexical: string): Promise<Result<NearestAncestor>> {
  let ancestor = lexical;
  for (;;) {
    try {
      await lstat(ancestor);
      break;
    } catch (cause) {
      if (!isMissingEntry(cause)) {
        return err(appError('unavailable', 'Could not inspect path on disk', undefined, cause));
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return err(appError('unavailable', 'Could not locate an existing parent directory'));
      }
      ancestor = parent;
    }
  }
  try {
    return ok({ real: await realpath(ancestor), ancestor });
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT' || code === 'ELOOP') {
      return err(appError('forbidden', 'path resolves through a broken or looping symbolic link'));
    }
    return err(appError('unavailable', 'Could not resolve path on disk', undefined, cause));
  }
}

/**
 * Resolves `candidate` (relative paths start at the workspace root) through every symbolic link
 * that exists on disk and allows it only inside the workspace root or one of the repository
 * checkouts. A path that does not exist yet is judged by its nearest existing parent plus the
 * remaining segments. The result is the resolved path.
 */
export async function assertInsideWorkspace(input: {
  readonly rootRealpath: string;
  readonly repoRealpaths: readonly string[];
  readonly candidate: string;
}): Promise<Result<string>> {
  const { rootRealpath, repoRealpaths, candidate } = input;
  if (!path.isAbsolute(rootRealpath) || repoRealpaths.some((repo) => !path.isAbsolute(repo))) {
    return err(appError('validation_failed', 'Workspace and repository roots must be absolute'));
  }
  if (candidate.length === 0 || candidate.includes('\0')) {
    return err(appError('validation_failed', 'Path must be non-empty and free of NUL bytes'));
  }
  const lexical = path.resolve(rootRealpath, candidate);
  for (const segment of lexical.split(path.sep).filter((part) => part.length > 0)) {
    const checked = safeSegment(segment);
    if (!checked.ok) {
      return checked;
    }
  }
  const located = await resolveNearestAncestor(lexical);
  if (!located.ok) {
    return located;
  }
  const remainder = path.relative(located.value.ancestor, lexical);
  const segments = remainder === '' ? [] : remainder.split(path.sep);
  const resolved = path.join(located.value.real, ...segments);
  const allowed = [rootRealpath, ...repoRealpaths].some((allowedRoot) =>
    isInside(allowedRoot, resolved),
  );
  if (!allowed) {
    return err(appError('forbidden', ESCAPE_MESSAGE));
  }
  return ok(resolved);
}

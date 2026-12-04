// SPDX-License-Identifier: Apache-2.0
// Local git mirror of the knowledge export: one commit per published changeset, never pushed.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type { MirrorCommit, MirrorCommitMeta, MirrorPort } from '@ambrosio/app-knowledge';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { isInside } from '../fs/safe-path.js';
import { Git, validateTreePath, type GitOptions } from './git.js';

export const MIRROR_AUTHOR = 'Ambrosio Mirror <mirror@example.invalid>';
export const MIRROR_AUTHOR_NAME = 'Ambrosio Mirror';
export const MIRROR_AUTHOR_EMAIL = 'mirror@example.invalid';
export const MIRROR_TRAILER = 'Ambrosio-Changeset';

const MIRROR_DIR_MODE = 0o700;
const MIRROR_FILE_MODE = 0o600;
const CHANGESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Location of a workspace's mirror: `<home>/workspaces/<slug>/okf-mirror`. */
export function mirrorRootFor(home: string, slug: string): string {
  return path.join(home, 'workspaces', slug, 'okf-mirror');
}

export class BrainMirrorRepo implements MirrorPort {
  private readonly git: Git;
  private readonly root: string;
  private readonly pending = new Set<string>();
  private counter = 0;

  constructor(root: string, options: GitOptions = {}) {
    this.root = root;
    this.git = new Git(options);
  }

  writeFile(relativePath: string, content: string): Result<boolean, AppError> {
    const checked = validateTreePath(relativePath);
    if (!checked.ok) {
      return checked;
    }
    if (!path.isAbsolute(this.root)) {
      return err(appError('validation_failed', 'Mirror root must be absolute'));
    }
    try {
      mkdirSync(this.root, { recursive: true, mode: MIRROR_DIR_MODE });
      chmodSync(this.root, MIRROR_DIR_MODE);
      const realRoot = realpathSync(this.root);
      const target = path.join(realRoot, relativePath);
      if (!isInside(realRoot, target) || target === realRoot) {
        return err(appError('forbidden', 'Mirror writes must stay inside the mirror root'));
      }
      const parent = path.dirname(target);
      mkdirSync(parent, { recursive: true, mode: MIRROR_DIR_MODE });
      if (!isInside(realRoot, realpathSync(parent))) {
        return err(appError('forbidden', 'Mirror writes must stay inside the mirror root'));
      }
      if (existsSync(target)) {
        if (lstatSync(target).isSymbolicLink()) {
          return err(appError('forbidden', 'Mirror files must not be symbolic links'));
        }
        if (readFileSync(target, 'utf8') === content) {
          return ok(false);
        }
      }
      this.counter += 1;
      const temp = path.join(
        parent,
        `.${path.basename(target)}.${process.pid}.${this.counter}.tmp`,
      );
      try {
        writeFileSync(temp, content, { encoding: 'utf8', mode: MIRROR_FILE_MODE, flag: 'wx' });
        renameSync(temp, target);
      } catch (cause) {
        rmSync(temp, { force: true });
        throw cause;
      }
      this.pending.add(relativePath);
      return ok(true);
    } catch (cause) {
      return err(appError('unavailable', 'Mirror write failed', undefined, cause));
    }
  }

  hasUncommittedChanges(): boolean {
    return this.pending.size > 0;
  }

  /** Commits for the watermark; the changeset trailer is `watermark-<n>`. */
  commit(message: string, meta: MirrorCommitMeta): Promise<Result<MirrorCommit, AppError>> {
    return this.commitChangeset(`watermark-${meta.watermark}`, message);
  }

  /**
   * Creates exactly one commit for the changeset. When HEAD already carries the changeset's
   * trailer the existing commit is returned, so a retry is idempotent. With nothing staged the
   * call fails with `precondition_failed`; empty commits are never created.
   */
  async commitChangeset(
    changesetId: string,
    message: string,
  ): Promise<Result<MirrorCommit, AppError>> {
    if (!CHANGESET_ID_PATTERN.test(changesetId)) {
      return err(appError('validation_failed', 'Changeset id is invalid'));
    }
    if (
      message.trim() === '' ||
      message.includes('\0') ||
      message.split('\n').some((line) => line.startsWith(`${MIRROR_TRAILER}:`))
    ) {
      return err(appError('validation_failed', 'Commit message is invalid'));
    }
    const ready = await this.ensureRepository();
    if (!ready.ok) {
      return ready;
    }
    const existing = await this.headForChangeset(changesetId);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null) {
      this.pending.clear();
      return ok({ sha: existing.value, message });
    }

    const staged = await this.git.exec(this.root, ['add', '--all']);
    if (!staged.ok) {
      return staged;
    }
    const diff = await this.git.execStatus(this.root, ['diff', '--cached', '--quiet']);
    if (!diff.ok) {
      return diff;
    }
    if (diff.value.exitCode === 0) {
      return err(appError('precondition_failed', 'There are no changes to commit'));
    }
    if (diff.value.exitCode !== 1) {
      return err(appError('external_failed', 'Could not inspect staged changes'));
    }
    const committed = await this.git.exec(
      this.root,
      ['commit', '--no-verify', '--no-gpg-sign', '--file', '-'],
      {
        stdin: `${message.trimEnd()}\n\n${MIRROR_TRAILER}: ${changesetId}\n`,
        env: {
          GIT_AUTHOR_NAME: MIRROR_AUTHOR_NAME,
          GIT_AUTHOR_EMAIL: MIRROR_AUTHOR_EMAIL,
          GIT_COMMITTER_NAME: MIRROR_AUTHOR_NAME,
          GIT_COMMITTER_EMAIL: MIRROR_AUTHOR_EMAIL,
        },
      },
    );
    if (!committed.ok) {
      return committed;
    }
    const head = await this.git.exec(this.root, ['rev-parse', 'HEAD']);
    if (!head.ok) {
      return head;
    }
    this.pending.clear();
    return ok({ sha: head.value.stdout.trim(), message });
  }

  private async ensureRepository(): Promise<Result<void>> {
    try {
      mkdirSync(this.root, { recursive: true, mode: MIRROR_DIR_MODE });
      chmodSync(this.root, MIRROR_DIR_MODE);
    } catch (cause) {
      return err(appError('unavailable', 'Could not prepare the mirror root', undefined, cause));
    }
    if (existsSync(path.join(this.root, '.git'))) {
      return ok(undefined);
    }
    const init = await this.git.exec(this.root, ['init', '--quiet', '--initial-branch=main']);
    return init.ok ? ok(undefined) : init;
  }

  private async headForChangeset(changesetId: string): Promise<Result<string | null>> {
    const log = await this.git.execStatus(this.root, ['log', '-1', '--format=%B']);
    if (!log.ok) {
      return log;
    }
    if (log.value.exitCode !== 0) {
      return ok(null);
    }
    const carries = log.value.stdout
      .split('\n')
      .some((line) => line.trim() === `${MIRROR_TRAILER}: ${changesetId}`);
    if (!carries) {
      return ok(null);
    }
    const head = await this.git.exec(this.root, ['rev-parse', 'HEAD']);
    return head.ok ? ok(head.value.stdout.trim()) : head;
  }
}

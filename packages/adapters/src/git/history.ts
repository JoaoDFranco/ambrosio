// SPDX-License-Identifier: Apache-2.0
// Read-only history queries. Results carry SHAs, subjects and dates only; author fields are never
// requested from git and never appear in the returned types.

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { Git, GIT_SHA_PATTERN, validateTreePath, type GitOptions } from './git.js';

export type NameStatusKind =
  'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type_changed';

export type NameStatusEntry = {
  readonly kind: NameStatusKind;
  readonly path: string;
  readonly oldPath?: string;
  readonly similarity?: number;
};

export type RevertCommit = {
  readonly sha: string;
  readonly subject: string;
  readonly date: string;
};

const KIND_BY_LETTER: Readonly<Record<string, NameStatusKind>> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type_changed',
};

/** Parses `diff --name-status --find-renames -z` output. */
export function parseNameStatus(output: string): Result<readonly NameStatusEntry[]> {
  const tokens = output.split('\0');
  const entries: NameStatusEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const code = tokens[index] ?? '';
    index += 1;
    if (code === '') {
      continue;
    }
    const kind = KIND_BY_LETTER[code.charAt(0)];
    if (kind === undefined) {
      return err(appError('schema_mismatch', 'Unknown name-status code in git output'));
    }
    if (kind === 'renamed' || kind === 'copied') {
      const oldPath = tokens[index];
      const newPath = tokens[index + 1];
      index += 2;
      if (oldPath === undefined || newPath === undefined) {
        return err(appError('schema_mismatch', 'Truncated rename record in git output'));
      }
      const similarity = Number.parseInt(code.slice(1), 10);
      entries.push({
        kind,
        path: newPath,
        oldPath,
        ...(Number.isFinite(similarity) ? { similarity } : {}),
      });
      continue;
    }
    const entryPath = tokens[index];
    index += 1;
    if (entryPath === undefined) {
      return err(appError('schema_mismatch', 'Truncated record in git output'));
    }
    entries.push({ kind, path: entryPath });
  }
  return ok(entries);
}

export class GitHistory {
  private readonly git: Git;

  constructor(options: GitOptions = {}) {
    this.git = new Git(options);
  }

  async diffNameStatus(
    repo: string,
    from: string,
    to: string,
  ): Promise<Result<readonly NameStatusEntry[]>> {
    const left = await this.git.validateRevision(repo, from);
    if (!left.ok) {
      return left;
    }
    const right = await this.git.validateRevision(repo, to);
    if (!right.ok) {
      return right;
    }
    const out = await this.git.exec(repo, [
      'diff',
      '--name-status',
      '--find-renames',
      '-z',
      left.value,
      right.value,
      '--',
    ]);
    return out.ok ? parseNameStatus(out.value.stdout) : out;
  }

  /** Blob SHA of `path` at commit `sha`; `not_found` when the commit has no such file. */
  async blobSha(repo: string, sha: string, filePath: string): Promise<Result<string>> {
    const commit = this.git.validateSha(sha);
    if (!commit.ok) {
      return commit;
    }
    const checked = validateTreePath(filePath);
    if (!checked.ok) {
      return checked;
    }
    const out = await this.git.exec(repo, ['ls-tree', '-z', commit.value, '--', filePath]);
    if (!out.ok) {
      return out;
    }
    const record = out.value.stdout.split('\0')[0] ?? '';
    const match = /^[0-7]+ blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t/.exec(record);
    if (match === null) {
      return err(appError('not_found', 'The file does not exist at that commit'));
    }
    return ok(match[1] ?? '');
  }

  /** Commits after `mergeSha` up to `sinceSha` whose message says they revert `mergeSha`. */
  async findReverts(
    repo: string,
    mergeSha: string,
    sinceSha: string,
  ): Promise<Result<readonly RevertCommit[]>> {
    const merged = this.git.validateSha(mergeSha);
    if (!merged.ok) {
      return merged;
    }
    const since = this.git.validateSha(sinceSha);
    if (!since.ok) {
      return since;
    }
    const out = await this.git.exec(repo, [
      'log',
      '--fixed-strings',
      `--grep=This reverts commit ${merged.value}`,
      '--format=%H%x1f%s%x1f%cI%x1e',
      `${merged.value}..${since.value}`,
      '--',
    ]);
    if (!out.ok) {
      return out;
    }
    const reverts: RevertCommit[] = [];
    for (const record of out.value.stdout.split('\x1e')) {
      const trimmed = record.replace(/^\n+/, '');
      if (trimmed === '') {
        continue;
      }
      const [sha = '', subject = '', date = ''] = trimmed.split('\x1f');
      if (!GIT_SHA_PATTERN.test(sha)) {
        return err(appError('schema_mismatch', 'Unexpected commit record in git output'));
      }
      reverts.push({ sha, subject, date: date.trim() });
    }
    return ok(reverts);
  }
}

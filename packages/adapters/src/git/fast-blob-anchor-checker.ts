// SPDX-License-Identifier: Apache-2.0
// Batched blob-anchor drift check: one `git cat-file --batch-check` process per call, however many
// anchors a context pack carries. Never writes anything; callers mark the drifted units.

import type { BlobAnchorChecker } from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { Git, validateTreePath, type GitOptions } from './git.js';

type AnchorInput = Parameters<BlobAnchorChecker['check']>[0];

export type AnchorDrift = {
  readonly unitId: string;
  readonly path: string;
  readonly changed: boolean;
};

export type GitFastBlobAnchorCheckerOptions = GitOptions & {
  /** Maps the repository name on an anchor to its local clone, or null when unknown. */
  readonly repoPathFor: (repo: string) => string | null;
};

export class GitFastBlobAnchorChecker implements BlobAnchorChecker {
  private readonly git: Git;
  private readonly options: GitFastBlobAnchorCheckerOptions;

  constructor(options: GitFastBlobAnchorCheckerOptions) {
    this.options = options;
    this.git = new Git(options);
  }

  async check(input: AnchorInput): Promise<Result<ReadonlySet<string>>> {
    const detailed = await this.checkDetailed(input);
    if (!detailed.ok) {
      return detailed;
    }
    return ok(
      new Set(detailed.value.filter((entry) => entry.changed).map((entry) => entry.unitId)),
    );
  }

  /** Per-anchor result in input order. */
  async checkDetailed(input: AnchorInput): Promise<Result<readonly AnchorDrift[]>> {
    const commit = this.git.validateSha(input.baseCommit);
    if (!commit.ok) {
      return commit;
    }
    for (const anchor of input.anchors) {
      const checked = validateTreePath(anchor.path);
      if (!checked.ok) {
        return checked;
      }
    }
    if (input.anchors.length === 0) {
      return ok([]);
    }
    const repoPath = this.options.repoPathFor(input.repo);
    if (repoPath === null) {
      return err(appError('not_found', 'Repository is not checked out locally'));
    }
    const stdin = `${input.anchors.map((anchor) => `${commit.value}:${anchor.path}`).join('\n')}\n`;
    const out = await this.git.exec(repoPath, ['cat-file', '--batch-check'], { stdin });
    if (!out.ok) {
      return out;
    }
    const lines = out.value.stdout.split('\n');
    if (lines[lines.length - 1] === '') {
      lines.pop();
    }
    if (lines.length !== input.anchors.length) {
      return err(appError('external_failed', 'git returned an unexpected number of results'));
    }
    const results: AnchorDrift[] = [];
    for (const [index, anchor] of input.anchors.entries()) {
      const line = lines[index] ?? '';
      const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (\w+) \d+$/.exec(line);
      const present = match !== null && match[2] === 'blob';
      results.push({
        unitId: anchor.unitId,
        path: anchor.path,
        changed: !present || match[1] !== anchor.blobSha,
      });
    }
    return ok(results);
  }
}

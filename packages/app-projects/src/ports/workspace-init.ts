// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for workspace discovery and the root index.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { RootIndexEntry } from '@ambrosio/domain-projects';

export type DiscoveredRepo = {
  readonly realpath: string;
  readonly slug: string;
  readonly remotes: readonly string[];
  readonly languages: readonly string[];
  readonly gitEmail: string | null;
  /** Slug of another workspace that already registered this realpath, when one did. */
  readonly registeredIn: string | null;
};

export type RepoScan = {
  readonly repos: readonly DiscoveredRepo[];
  readonly brainDumpTopics: readonly string[];
};

/** Opens files read-only and writes nothing under any checkout. */
export interface LocalRepoScanner {
  scan(
    ctx: UseCaseContext,
    input: { readonly repoDir: string; readonly brainDumpPath?: string },
  ): Promise<Result<RepoScan>>;
}

export interface RootIndexSource {
  entries(ctx: UseCaseContext): Promise<Result<readonly RootIndexEntry[]>>;
}

/** Writes index.md under the workspace root only. */
export interface WorkspaceRootWriter {
  writeRootIndex(ctx: UseCaseContext, markdown: string): Promise<Result<void>>;
}

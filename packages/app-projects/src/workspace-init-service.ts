// SPDX-License-Identifier: Apache-2.0
// Workspace initialisation: read-only repo discovery proposals and the root index.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { compileRootIndex, type RootIndex } from '@ambrosio/domain-projects';
import { WorkspaceSlugSchema, validate } from '@ambrosio/schemas';

import type {
  LocalRepoScanner,
  RepoScan,
  RootIndexSource,
  WorkspaceRootWriter,
} from './ports/workspace-init';

export type WorkspaceInitPorts = {
  readonly scanner: LocalRepoScanner;
  readonly rootIndex: RootIndexSource;
  readonly writer: WorkspaceRootWriter;
};

export type ScanRequest = { readonly repoDir: string; readonly brainDumpPath?: string };
export type InitWorkspaceRequest = ScanRequest & { readonly slug: string };

export type RegistryProposal = {
  readonly slug: string;
  readonly realpath: string;
  readonly remotes: readonly string[];
  readonly languages: readonly string[];
};

export type ParaContainerProposal = {
  readonly title: string;
  readonly paraKind: 'project' | 'area' | 'resource';
};

export type PreferenceProposal = {
  readonly key: string;
  readonly statement: string;
  readonly status: 'proposed';
};

export type WorkspaceProposal = {
  readonly registryEntries: readonly RegistryProposal[];
  readonly paraContainers: readonly ParaContainerProposal[];
  readonly preferences: readonly PreferenceProposal[];
};

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function propose(scan: RepoScan): WorkspaceProposal {
  const repos = [...scan.repos].sort((a, b) => compare(a.slug, b.slug));
  const languages = [...new Set(repos.flatMap((repo) => repo.languages))].sort(compare);
  const preferences: PreferenceProposal[] = languages.map((language) => ({
    key: `language.${language}`,
    statement: `Work in ${language} repositories is common in this workspace.`,
    status: 'proposed',
  }));
  const emails = [
    ...new Set(repos.flatMap((repo) => (repo.gitEmail === null ? [] : [repo.gitEmail]))),
  ];
  if (emails.length === 1) {
    preferences.push({
      key: 'git.identity',
      statement: `Commits are authored with ${emails[0] ?? ''}.`,
      status: 'proposed',
    });
  }
  const containers: ParaContainerProposal[] = [
    ...repos.map((repo): ParaContainerProposal => ({ title: repo.slug, paraKind: 'project' })),
    ...[...scan.brainDumpTopics]
      .sort(compare)
      .map((topic): ParaContainerProposal => ({ title: topic, paraKind: 'area' })),
  ];
  return {
    registryEntries: repos.map((repo) => ({
      slug: repo.slug,
      realpath: repo.realpath,
      remotes: [...repo.remotes].sort(compare),
      languages: [...repo.languages].sort(compare),
    })),
    paraContainers: containers,
    preferences,
  };
}

export class WorkspaceInitService {
  private readonly ports: WorkspaceInitPorts;

  constructor(_deps: AppDeps, ports: WorkspaceInitPorts) {
    this.ports = ports;
  }

  async initWorkspace(
    ctx: UseCaseContext,
    request: InitWorkspaceRequest,
  ): Promise<Result<WorkspaceProposal, AppError>> {
    const slug = validate(WorkspaceSlugSchema, request.slug);
    if (!slug.ok) return slug;
    return this.scan(ctx, request);
  }

  async scan(
    ctx: UseCaseContext,
    request: ScanRequest,
  ): Promise<Result<WorkspaceProposal, AppError>> {
    const scanned = await this.ports.scanner.scan(ctx, {
      repoDir: request.repoDir,
      ...(request.brainDumpPath === undefined ? {} : { brainDumpPath: request.brainDumpPath }),
    });
    if (!scanned.ok) return scanned;
    const collision = scanned.value.repos.find((repo) => repo.registeredIn !== null);
    if (collision !== undefined) {
      return err(
        appError('conflict', 'repository is already registered in another workspace', {
          detail: 'workspace_collision',
          realpath: collision.realpath,
          workspace: collision.registeredIn,
        }),
      );
    }
    return ok(propose(scanned.value));
  }

  async compileRootIndex(ctx: UseCaseContext): Promise<Result<RootIndex, AppError>> {
    const entries = await this.ports.rootIndex.entries(ctx);
    if (!entries.ok) return entries;
    const index = compileRootIndex(entries.value);
    const written = await this.ports.writer.writeRootIndex(ctx, index.markdown);
    if (!written.ok) return written;
    return ok(index);
  }
}

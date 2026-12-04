// SPDX-License-Identifier: Apache-2.0
// Personal per-repository context shadow: compile, launch composition and worktree cleanliness.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  compileRepoContextShadow,
  composeRepoContext,
  parsePorcelainIgnored,
  shouldRecompileShadow,
  type RepoContextShadow,
} from '@ambrosio/domain-federation';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type {
  RepoRef,
  ShadowUnitSource,
  ShadowWriter,
  TrackedPolicyReader,
  WorktreeCleanlinessProbe,
} from './ports/federation';

export type RepoShadowPorts = {
  readonly units: ShadowUnitSource;
  readonly writer: ShadowWriter;
  readonly tracked: TrackedPolicyReader;
  readonly worktrees: WorktreeCleanlinessProbe;
};

export type VerifyPhase = 'before' | 'after';

const SHADOW_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.ambrosio[^/]*(\/|$)/,
  /(^|\/)workspaces\/[^/]+\/repos\/[^/]+\/context(\/|$)/,
  /(^|\/)units\/[a-z][a-z0-9-]*\/[^/]+\.md$/,
];

function namesShadowFile(path: string): boolean {
  return SHADOW_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

export class RepoShadowService {
  private readonly deps: AppDeps;
  private readonly ports: RepoShadowPorts;

  constructor(deps: AppDeps, ports: RepoShadowPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Writes the shadow only through the writer, under the workspace directory. */
  async compile(ctx: UseCaseContext, repo: RepoRef): Promise<Result<RepoContextShadow>> {
    const shadow = await this.build(ctx, repo);
    if (!shadow.ok) {
      return shadow;
    }
    const written = await this.ports.writer.write(repo.wsSlug, repo.repoSlug, shadow.value.files);
    if (!written.ok) {
      return written;
    }
    return shadow;
  }

  /** Tracked repository policy first, then the personal shadow, as text for the run bundle. */
  async composeForLaunch(
    ctx: UseCaseContext,
    input: RepoRef & { readonly worktreePath: string },
  ): Promise<Result<string>> {
    const tracked = await this.ports.tracked.read(input.worktreePath);
    if (!tracked.ok) {
      return tracked;
    }
    const shadow = await this.build(ctx, input);
    if (!shadow.ok) {
      return shadow;
    }
    const agents = shadow.value.files.get('AGENTS.md');
    if (agents === undefined) {
      return err(appError('invariant_violated', 'compiled shadow has no AGENTS.md'));
    }
    return ok(
      composeRepoContext(
        tracked.value === null
          ? { shadowAgents: agents }
          : { tracked: tracked.value, shadowAgents: agents },
      ),
    );
  }

  /** The worktree must hold no shadow, workspace-state or bundle file; an unreadable probe fails closed. */
  async verifyClean(worktreePath: string, phase: VerifyPhase): Promise<Result<void>> {
    const lines = await this.ports.worktrees.porcelainIgnored(worktreePath);
    if (!lines.ok) {
      return err(appError('unavailable', 'worktree cleanliness could not be checked', { phase }));
    }
    const parsed = parsePorcelainIgnored(lines.value.join('\n'));
    if (!parsed.ok) {
      return err(appError('unavailable', 'worktree status could not be parsed', { phase }));
    }
    const offending = parsed.value
      .flatMap((entry) =>
        entry.originalPath === undefined ? [entry.path] : [entry.path, entry.originalPath],
      )
      .filter(namesShadowFile)
      .sort();
    if (offending.length > 0) {
      return err(
        appError('invariant_violated', 'shadow work reached the git worktree', {
          phase,
          paths: offending,
        }),
      );
    }
    return ok(undefined);
  }

  /** Entry point for published-changeset and T3-retirement subscribers. */
  async recompileForUnits(
    ctx: UseCaseContext,
    unitKeys: readonly string[],
  ): Promise<Result<readonly RepoRef[]>> {
    if (unitKeys.length === 0) {
      return ok([]);
    }
    const repos = await this.ports.units.reposAnchoredTo(ctx, unitKeys);
    if (!repos.ok) {
      return repos;
    }
    const recompiled: RepoRef[] = [];
    for (const repo of repos.value) {
      const anchored = await this.ports.units.anchoredUnits(ctx, repo);
      if (!anchored.ok) {
        return anchored;
      }
      const requested: ReadonlySet<string> = new Set(unitKeys);
      const affected = anchored.value.filter((unit) => requested.has(unit.unitKey));
      const touches = shouldRecompileShadow(
        { kind: 'changeset_published', unitKeys, tiers: affected.map((unit) => unit.tier) },
        anchored.value.map((unit) => unit.unitKey),
      );
      if (!touches) {
        continue;
      }
      const compiled = await this.compile(ctx, repo);
      if (!compiled.ok) {
        return compiled;
      }
      recompiled.push(repo);
    }
    this.deps.logger.info('repo shadows recompiled', { count: recompiled.length });
    return ok(recompiled);
  }

  private async build(ctx: UseCaseContext, repo: RepoRef): Promise<Result<RepoContextShadow>> {
    const units = await this.ports.units.anchoredUnits(ctx, repo);
    if (!units.ok) {
      return units;
    }
    return compileRepoContextShadow({
      wsSlug: repo.wsSlug,
      repoSlug: repo.repoSlug,
      units: units.value,
    });
  }
}

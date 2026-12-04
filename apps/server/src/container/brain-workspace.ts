// SPDX-License-Identifier: Apache-2.0
// Platform requests name a workspace by slug, while the brain tables key every row by the
// workspace's UUID. The resolver reads that identity once per workspace from the read pool and
// hands brain-backed services a context that carries the UUID.

import type { PgWorkspaceRepository } from '@ambrosio/adapters/postgres';
import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

export type BrainWorkspace = {
  readonly id: string;
  readonly slug: string;
  readonly defaultClassification: Classification;
};

export type WorkspaceDirectory = Pick<PgWorkspaceRepository, 'getBySlug'>;

export class BrainWorkspaceResolver {
  readonly #directory: WorkspaceDirectory;
  readonly #known = new Map<string, BrainWorkspace>();

  constructor(directory: WorkspaceDirectory) {
    this.#directory = directory;
  }

  /** The brain identity of the workspace with this slug; a workspace without a row is refused. */
  async resolve(slug: string): Promise<Result<BrainWorkspace>> {
    const cached = this.#known.get(slug);
    if (cached !== undefined) {
      return ok(cached);
    }
    const found = await this.#directory.getBySlug(slug);
    if (!found.ok) {
      return found;
    }
    if (found.value === null) {
      return err(appError('not_found', 'The workspace has no brain identity', { slug }));
    }
    const workspace: BrainWorkspace = {
      id: found.value.id,
      slug: found.value.slug,
      defaultClassification: found.value.defaultClassification,
    };
    this.#known.set(slug, workspace);
    return ok(workspace);
  }

  /** The same context with the brain workspace UUID in place of the slug. */
  async contextOf(ctx: UseCaseContext): Promise<Result<UseCaseContext>> {
    const workspace = await this.resolve(ctx.workspaceId);
    return workspace.ok ? ok({ ...ctx, workspaceId: workspace.value.id }) : workspace;
  }
}

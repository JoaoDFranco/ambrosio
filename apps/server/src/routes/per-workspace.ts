// SPDX-License-Identifier: Apache-2.0
// Route dependencies are registered once, but a request belongs to one workspace. A per-workspace
// port forwards every call to the matching service of the workspace named in the call's context,
// waking that workspace's pools when needed.

import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, type Result } from '@ambrosio/kernel';

import type { WorkspaceContainer } from '../container.js';

export type WorkspaceLookup = {
  forWorkspace(slug: string): Promise<Result<WorkspaceContainer>>;
};

/**
 * Builds a port whose methods take a `UseCaseContext` first and resolve to a `Result`. The object
 * is not thenable and has no own state.
 */
export function perWorkspace<P extends object>(
  workspaces: WorkspaceLookup,
  pick: (workspace: WorkspaceContainer) => object,
): P {
  return new Proxy(
    {},
    {
      get: (_target, property): unknown => {
        if (typeof property === 'symbol' || property === 'then') {
          return undefined;
        }
        return async (ctx: UseCaseContext, ...rest: unknown[]): Promise<unknown> => {
          const workspace = await workspaces.forWorkspace(ctx.workspaceId);
          if (!workspace.ok) {
            return workspace;
          }
          const target = pick(workspace.value) as Record<string, unknown>;
          const method = target[property];
          if (typeof method !== 'function') {
            return err(
              appError('invariant_violated', 'A workspace service does not offer this operation', {
                operation: property,
              }),
            );
          }
          return (method as (...args: unknown[]) => unknown).call(target, ctx, ...rest);
        };
      },
    },
  ) as P;
}

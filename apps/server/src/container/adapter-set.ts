// SPDX-License-Identifier: Apache-2.0
// The outward-facing adapters of one workspace: ticket providers, GitHub, Slack and the coding
// harnesses. Each comes from a factory slot, so the offline dev mode swaps in deterministic
// in-process adapters while production builds the real ones.

import { GhCli, GhGitHubGateway, GhGraphqlClient, GhPrReader } from '@ambrosio/adapters/github';
import type { SecretStore } from '@ambrosio/adapters/secrets';
import { runProcess } from '@ambrosio/adapters/system';
import {
  createTicketProviderRegistry,
  type IdempotencyMatch,
  type IdempotencyScope,
  type TicketProviderHandle,
  type TicketProviderRegistry,
  type TicketProviderSelection,
} from '@ambrosio/adapters/tickets';
import type { Logger, ToggleReader } from '@ambrosio/app-kit';
import type { SlackPoster } from '@ambrosio/app-platform';
import type { GitHubPort } from '@ambrosio/app-reviews';
import type { HarnessAdapterPort } from '@ambrosio/app-work';
import type { Clock, IdGenerator } from '@ambrosio/kernel';
import type { HarnessKind, WorkspaceSlug } from '@ambrosio/schemas';

export type {
  IdempotencyMatch,
  IdempotencyScope,
  TicketProviderHandle,
  TicketProviderRegistry,
  TicketProviderSelection,
};

/** What an adapter factory may use; nothing here reaches another workspace. */
export type AdapterContext = {
  readonly slug: WorkspaceSlug;
  readonly root: string;
  readonly repoRoots: readonly string[];
  readonly secrets: SecretStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly toggles: ToggleReader;
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
};

export type HarnessAdapters = ReadonlyMap<HarnessKind, HarnessAdapterPort>;

export type AdapterFactories = {
  tickets(context: AdapterContext): TicketProviderRegistry;
  github(context: AdapterContext): GitHubPort;
  /** `null` while no Slack workspace is configured for the installation. */
  slack(context: AdapterContext): SlackPoster | null;
  harnesses(context: AdapterContext): HarnessAdapters;
};

export type AdapterSet = {
  readonly tickets: TicketProviderRegistry;
  readonly github: GitHubPort;
  readonly slack: SlackPoster | null;
  readonly harnesses: HarnessAdapters;
};

export const DEFAULT_ADAPTER_FACTORIES: AdapterFactories = {
  tickets: (context) =>
    createTicketProviderRegistry({
      clock: context.clock,
      ids: context.ids,
      toggles: context.toggles,
      logger: context.logger,
      workspaceSlug: context.slug,
      workspaceRoot: context.root,
      repoRoots: context.repoRoots,
      secrets: context.secrets,
      fetchFn: context.fetch,
      sleep: context.sleep,
    }),
  github: (context) => {
    const gh = new GhCli({ cwd: context.root, run: runProcess });
    return new GhGitHubGateway(gh, new GhPrReader(gh), new GhGraphqlClient(gh));
  },
  slack: () => null,
  harnesses: () => new Map<HarnessKind, HarnessAdapterPort>(),
};

export function buildAdapterSet(factories: AdapterFactories, context: AdapterContext): AdapterSet {
  return {
    tickets: factories.tickets(context),
    github: factories.github(context),
    slack: factories.slack(context),
    harnesses: factories.harnesses(context),
  };
}

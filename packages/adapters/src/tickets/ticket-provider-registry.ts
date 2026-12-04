// SPDX-License-Identifier: Apache-2.0
// The one place that knows which ticket providers exist: descriptors for the settings screens
// and a factory that builds a provider with its read and recovery companions.

import type { Logger } from '@ambrosio/app-kit';
import type {
  FieldMapLookup,
  TicketBoardLookupPort,
  TicketProviderPort,
} from '@ambrosio/app-tickets';
import type { TicketReader } from '@ambrosio/app-work';
import { appError, err, ok, type Clock, type IdGenerator, type Result } from '@ambrosio/kernel';
import type {
  TicketProviderDescriptor,
  TicketStatusCategory,
  ToggleKey,
} from '@ambrosio/schemas';

import type { GhCli } from '../github/gh';
import type { SecretStore } from '../secrets/keychain';

import {
  GitHubIssuesTicketProvider,
  type GitHubStatusConfig,
} from './github-issues-adapter';
import { JIRA_EMAIL_SECRET, JIRA_TOKEN_SECRET, JiraHttpClient } from './jira/http';
import { JiraSnapshotReader, type TicketAttachmentReader } from './jira/jira-snapshot-reader';
import {
  JiraTicketProvider,
  type IdempotencyMatch,
  type IdempotencyScope,
} from './jira/jira-v2-adapter';
import type { JiraStatusMap } from './jira/jql-compiler';
import {
  LINEAR_API_KEY_SECRET,
  LINEAR_ENDPOINT,
  LinearTicketProvider,
  type LinearStatusConfig,
} from './linear-adapter';
import { LocalMdTicketProvider, NoneTicketProvider } from './none-and-local-md-adapter';
import {
  TRELLO_API_KEY_SECRET,
  TRELLO_BASE_URL,
  TRELLO_TOKEN_SECRET,
  TrelloTicketProvider,
} from './trello-adapter';

export type { IdempotencyMatch, IdempotencyScope } from './jira/jira-v2-adapter';
export type { TicketAttachmentContent, TicketAttachmentReader } from './jira/jira-snapshot-reader';

export const TICKET_PROVIDER_KINDS: readonly TicketProviderDescriptor[] = [
  {
    id: 'none',
    label: 'No tracker',
    capabilities: { boards: false, iterations: false, publish: false, search: false },
  },
  {
    id: 'local_md',
    label: 'Local Markdown tasks',
    capabilities: { boards: false, iterations: false, publish: false, search: true },
  },
  {
    id: 'jira',
    label: 'Jira',
    capabilities: { boards: true, iterations: true, publish: true, search: true },
  },
  {
    id: 'github-issues',
    label: 'GitHub Issues',
    capabilities: { boards: false, iterations: true, publish: true, search: true },
  },
  {
    id: 'linear',
    label: 'Linear',
    capabilities: { boards: false, iterations: true, publish: true, search: true },
  },
  {
    id: 'trello',
    label: 'Trello',
    capabilities: { boards: false, iterations: false, publish: true, search: true },
  },
];

/**
 * Keychain entry names each provider reads from the workspace keychain, for the setup wizard.
 * GitHub Issues reads through the GitHub CLI session and stores no entry of its own.
 */
export const TICKET_PROVIDER_SECRET_KEYS: Readonly<Record<string, readonly string[]>> = {
  none: [],
  local_md: [],
  jira: [JIRA_EMAIL_SECRET, JIRA_TOKEN_SECRET],
  'github-issues': [],
  linear: [LINEAR_API_KEY_SECRET],
  trello: [TRELLO_API_KEY_SECRET, TRELLO_TOKEN_SECRET],
};

/** Finds the result of an earlier write so a retry can look before it sends again. */
export interface TicketWriteRecovery {
  findByIdempotencyKey(
    key: string,
    scope?: IdempotencyScope,
  ): Promise<Result<IdempotencyMatch | null>>;
}

export type TicketProviderHandle = {
  readonly descriptor: TicketProviderDescriptor;
  readonly provider: TicketProviderPort;
  readonly boards: TicketBoardLookupPort | null;
  readonly fieldMaps: FieldMapLookup | null;
  readonly reader: (TicketReader & TicketAttachmentReader) | null;
  readonly recovery: TicketWriteRecovery | null;
};

export type TicketProviderRegistryDeps = {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly toggles: { isOn(key: ToggleKey): boolean };
  readonly logger: Logger;
  readonly workspaceSlug: string;
  /** Real path of the workspace root; local tasks live beneath it. */
  readonly workspaceRoot: string;
  /** Real paths of every registered repository working tree. */
  readonly repoRoots: readonly string[];
  readonly secrets: SecretStore;
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
};

export type TicketProviderSelection = {
  readonly id: string;
  /** Required by `local_md`. */
  readonly projectSlug?: string;
  /** Required by `jira`. */
  readonly site?: { readonly siteUrl: string; readonly statusMap: JiraStatusMap };
  /** Required by `github-issues`; the caller owns the `gh` wrapper. */
  readonly githubIssues?: {
    readonly gh: GhCli;
    readonly repo: string;
    readonly statusConfig: GitHubStatusConfig;
  };
  /** Required by `linear`. */
  readonly linear?: {
    readonly teamKey: string;
    readonly statusConfig: LinearStatusConfig;
  };
  /** Required by `trello`. */
  readonly trello?: {
    readonly boardId: string;
    readonly listStatusMap: Readonly<Record<string, TicketStatusCategory>>;
  };
};

export interface TicketProviderRegistry {
  list(): readonly TicketProviderDescriptor[];
  describe(id: string): TicketProviderDescriptor | null;
  create(selection: TicketProviderSelection): Promise<Result<TicketProviderHandle>>;
}

export function createTicketProviderRegistry(
  deps: TicketProviderRegistryDeps,
): TicketProviderRegistry {
  const describe = (id: string): TicketProviderDescriptor | null =>
    TICKET_PROVIDER_KINDS.find((kind) => kind.id === id) ?? null;

  return {
    list: () => TICKET_PROVIDER_KINDS,
    describe,
    async create(selection): Promise<Result<TicketProviderHandle>> {
      const descriptor = describe(selection.id);
      if (descriptor === null) {
        return err(appError('unsupported', 'unknown ticket provider', { provider: selection.id }));
      }
      switch (descriptor.id) {
        case 'none':
          return ok({
            descriptor,
            provider: new NoneTicketProvider(),
            boards: null,
            fieldMaps: null,
            reader: null,
            recovery: null,
          });
        case 'local_md': {
          if (selection.projectSlug === undefined) {
            return err(appError('validation_failed', 'local tasks need a project slug'));
          }
          const local = await LocalMdTicketProvider.create({
            workspaceRoot: deps.workspaceRoot,
            projectSlug: selection.projectSlug,
            repoRoots: deps.repoRoots,
            clock: deps.clock,
            ids: deps.ids,
          });
          if (!local.ok) {
            return local;
          }
          return ok({
            descriptor,
            provider: local.value,
            boards: null,
            fieldMaps: null,
            reader: null,
            recovery: null,
          });
        }
        case 'jira': {
          if (selection.site === undefined) {
            return err(
              appError(
                'precondition_failed',
                'the site address is not configured for this provider',
              ),
            );
          }
          const http = JiraHttpClient.create({
            siteUrl: selection.site.siteUrl,
            workspaceSlug: deps.workspaceSlug,
            secrets: deps.secrets,
            fetchFn: deps.fetchFn,
            sleep: deps.sleep,
            clock: deps.clock,
            logger: deps.logger,
          });
          if (!http.ok) {
            return http;
          }
          const provider = new JiraTicketProvider({
            http: http.value,
            statusMap: selection.site.statusMap,
            clock: deps.clock,
            toggles: deps.toggles,
          });
          const reader = new JiraSnapshotReader({
            http: http.value,
            statusMap: selection.site.statusMap,
            clock: deps.clock,
            toggles: deps.toggles,
          });
          return ok({
            descriptor,
            provider,
            boards: provider,
            fieldMaps: provider,
            reader,
            recovery: provider,
          });
        }
        case 'github-issues': {
          if (selection.githubIssues === undefined) {
            return err(
              appError('precondition_failed', 'the repository is not configured for this provider'),
            );
          }
          const split = selection.githubIssues.repo.split('/');
          if (split.length !== 2 || split.some((part) => part === '')) {
            return err(appError('validation_failed', 'the repository must look like owner/name'));
          }
          const provider = new GitHubIssuesTicketProvider({
            gh: selection.githubIssues.gh,
            repo: selection.githubIssues.repo,
            statusConfig: selection.githubIssues.statusConfig,
            toggles: deps.toggles,
            clock: deps.clock,
          });
          return ok({
            descriptor,
            provider,
            boards: null,
            fieldMaps: null,
            reader: null,
            recovery: provider,
          });
        }
        case 'linear': {
          if (selection.linear === undefined) {
            return err(
              appError('precondition_failed', 'the team is not configured for this provider'),
            );
          }
          if (!/^[A-Z][A-Z0-9]{0,9}$/.test(selection.linear.teamKey)) {
            return err(appError('validation_failed', 'not a valid team key'));
          }
          const provider = new LinearTicketProvider({
            endpoint: LINEAR_ENDPOINT,
            workspaceSlug: deps.workspaceSlug,
            secrets: deps.secrets,
            fetchFn: deps.fetchFn,
            sleep: deps.sleep,
            clock: deps.clock,
            logger: deps.logger,
            teamKey: selection.linear.teamKey,
            statusConfig: selection.linear.statusConfig,
            toggles: deps.toggles,
          });
          return ok({
            descriptor,
            provider,
            boards: null,
            fieldMaps: null,
            reader: null,
            recovery: provider,
          });
        }
        case 'trello': {
          if (selection.trello === undefined) {
            return err(
              appError('precondition_failed', 'the board is not configured for this provider'),
            );
          }
          const provider = await TrelloTicketProvider.create({
            baseUrl: TRELLO_BASE_URL,
            workspaceSlug: deps.workspaceSlug,
            secrets: deps.secrets,
            fetchFn: deps.fetchFn,
            sleep: deps.sleep,
            clock: deps.clock,
            logger: deps.logger,
            boardId: selection.trello.boardId,
            listStatusMap: selection.trello.listStatusMap,
            toggles: deps.toggles,
          });
          if (!provider.ok) {
            return provider;
          }
          return ok({
            descriptor,
            provider: provider.value,
            boards: null,
            fieldMaps: null,
            reader: null,
            recovery: provider.value,
          });
        }
        default:
          return err(
            appError('unsupported', 'ticket provider is not available yet', {
              provider: descriptor.id,
            }),
          );
      }
    },
  };
}

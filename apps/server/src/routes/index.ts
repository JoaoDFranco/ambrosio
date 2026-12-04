// SPDX-License-Identifier: Apache-2.0
// Registers every route module once. Workspace modules mount under the workspace prefix and the
// legacy alias; the supervisor-level workspace registry mounts once under the v2 root. Call it
// after the security hooks are installed, never before.

import type { FastifyInstance } from 'fastify';

import type { HealthReport } from '@ambrosio/app-platform';
import { ok } from '@ambrosio/kernel';
import { MCP_TOOL_NAMES } from '@ambrosio/schemas';

import type { Container } from '../container.js';
import { closedEventSource, unavailableDeps, unavailablePort } from '../container/unavailable.js';
import { evalServicesOf } from '../container/eval-routes.js';
import { WORKSPACE_SQL_TARGET } from '../container/sql-services.js';
import { mountWorkspaceRoutes } from '../http/app.js';

import { registerBlueprintsRoutes, type BlueprintsRouteDeps } from './blueprints.js';
import { registerKnowledgeRoutes, type KnowledgeRouteDeps } from './knowledge.js';
import { registerLearningRoutes, type LearningRouteDeps } from './learning.js';
import { registerPacksRoutes, type PacksRouteDeps } from './packs.js';
import { perWorkspace } from './per-workspace.js';
import { registerPlatformRoutes, type PlatformRouteDeps } from './platform.js';
import { registerPlatformOpsRoutes, type PlatformOpsRouteDeps } from './platform-ops.js';
import { PollingEventSource } from './polling-event-source.js';
import { registerReviewsRoutes, type ReviewsRouteDeps } from './reviews.js';
import { registerSessionExchangeRoute } from './session-exchange.js';
import { registerSessionRoutes } from './session.js';
import { registerTicketsRoutes, type TicketsRouteDeps } from './tickets.js';
import {
  registerAdmissionAndOutboxRoutes,
  type AdmissionAndOutboxRouteDeps,
} from './v2/admission-and-outbox.js';
import {
  registerCockpitAndDebateRoutes,
  type CockpitAndDebateRouteDeps,
} from './v2/cockpit-and-debate.js';
import { registerCodeHoverRoutes, type CodeHoverRouteDeps } from './v2/code-hover.js';
import { registerCollabRoutes, type CollabRouteDeps } from './v2/collab.js';
import { registerDreamRoutes, type DreamRouteDeps } from './v2/dream.js';
import { registerEgmRoutes, type EgmRouteDeps } from './v2/egm.js';
import { registerEvalRoutes, type EvalRouteDeps } from './v2/eval.js';
import { registerFederationRoutes, type FederationRouteDeps } from './v2/federation.js';
import { registerHarnessRoutes, type HarnessRouteDeps } from './v2/harness.js';
import { registerLibraryRoutes, type LibraryRouteDeps } from './v2/library.js';
import { registerModelsLocalRoutes, type ModelsLocalRouteDeps } from './v2/models-local.js';
import { registerProjectsRoutes, type ProjectsRouteDeps } from './v2/projects.js';
import { registerSignalsRoutes, type SignalsRouteDeps } from './v2/signals.js';
import { registerTransferBookRoutes, type TransferBookRouteDeps } from './v2/transfer-books.js';
import { registerTruthRoutes, type TruthRouteDeps } from './v2/truth.js';
import { registerWorkspaceRoutes } from './v2/workspaces.js';
import { registerWorkRoutes, type WorkRouteDeps } from './work.js';

export type RouteModuleScope = 'workspace' | 'supervisor';

export type RouteModule = {
  readonly id: string;
  readonly scope: RouteModuleScope;
  register(app: FastifyInstance, container: Container): void;
};

function workspaceModule<D>(
  id: string,
  deps: (container: Container) => D,
  register: (scope: FastifyInstance, deps: D) => void,
): RouteModule {
  return {
    id,
    scope: 'workspace',
    register(app, container) {
      const resolved = deps(container);
      mountWorkspaceRoutes(app, (scope) => {
        register(scope, resolved);
      });
    },
  };
}

function downReport(detail: string): HealthReport {
  return {
    status: 'down',
    checks: [{ id: 'database', label: 'Database', status: 'down', detail }],
  };
}

const sessionModule: RouteModule = {
  id: 'session',
  scope: 'workspace',
  register(app, container) {
    const deps = {
      sessionManager: container.sessionManager,
      exchangeFile: { writeFor: (slug: string) => container.session.writeExchangeFile(slug) },
      health: {
        check: async (ctx: Parameters<WorkspaceHealth['check']>[0]): Promise<HealthReport> => {
          const workspace = await container.forWorkspace(ctx.workspaceId);
          return workspace.ok
            ? workspace.value.services.health.check(ctx)
            : downReport(workspace.error.message);
        },
      },
      schemaVersionOf: (slug: string) => container.session.schemaVersionOf(slug),
      actor: container.actor,
    };
    mountWorkspaceRoutes(app, (scope) => {
      registerSessionRoutes(scope, deps);
      registerSessionExchangeRoute(scope, { sessionManager: container.sessionManager });
    });
  },
};

type WorkspaceHealth = {
  check(ctx: { workspaceId: string; actor: string; requestId: string }): Promise<HealthReport>;
};

const platformModule = workspaceModule<PlatformRouteDeps>(
  'platform',
  (container) => ({
    approvals: perWorkspace(container, (workspace) => workspace.services.approvals),
    events: perWorkspace(container, (workspace) => workspace.services.events),
    eventStream: new PollingEventSource(container),
    toggles: perWorkspace(container, (workspace) => workspace.services.toggles),
    workspaces: container.supervisor,
    models: unavailablePort('Model profiles'),
    bakeoffs: unavailablePort('Model bakeoffs'),
  }),
  registerPlatformRoutes,
);

const unavailableTurns = (reason: string) =>
  // eslint-disable-next-line @typescript-eslint/require-await
  async function* (): AsyncGenerator<{ readonly type: 'unavailable'; readonly reason: string }> {
    yield { type: 'unavailable', reason };
  };

const platformOpsModule = workspaceModule<PlatformOpsRouteDeps>(
  'platform-ops',
  (container) => ({
    clock: container.slots.clock,
    ids: container.ids,
    outbox: unavailablePort('Slack outbox'),
    sql: perWorkspace<PlatformOpsRouteDeps['sql']>(
      container,
      (workspace) => workspace.services.sql.service,
    ),
    defaultSqlTarget: WORKSPACE_SQL_TARGET,
    ecosystem: unavailablePort('Ecosystem scan'),
    ecosystemRestore: unavailablePort('Ecosystem restore'),
    exports: unavailablePort('Export'),
    imports: unavailablePort('Import'),
    exportArchives: unavailablePort('Export archives'),
    backups: unavailablePort('Backups'),
    chats: unavailablePort<PlatformOpsRouteDeps['chats']>('Chat gateway', {
      turn: unavailableTurns('Chat gateway is not available in this workspace'),
    }),
    chatDirectory: unavailablePort('Chat directory'),
    mcpTools: { read: new Set<string>(MCP_TOOL_NAMES), write: new Set<string>() },
    mcp: {
      dispatch: async (ctx, credential, request) => {
        const workspace = await container.forWorkspace(ctx.workspaceId);
        return workspace.ok
          ? workspace.value.dispatcher.dispatch(ctx, credential, request)
          : workspace;
      },
    },
    mcpDenials: perWorkspace<PlatformOpsRouteDeps['mcpDenials']>(
      container,
      (workspace) => workspace.services.mcp.denials,
    ),
  }),
  registerPlatformOpsRoutes,
);

const closed = (capability: string) => closedEventSource(capability);

function unavailableModuleDeps<D extends object>(
  capability: string,
  overrides: Partial<D> = {},
): () => D {
  return () => unavailableDeps<D>(capability, overrides);
}

export const ROUTE_MODULES: readonly RouteModule[] = [
  sessionModule,
  platformModule,
  platformOpsModule,
  workspaceModule('packs', unavailableModuleDeps<PacksRouteDeps>('Packs'), registerPacksRoutes),
  workspaceModule(
    'tickets',
    unavailableModuleDeps<TicketsRouteDeps>('Tickets', {
      studio: unavailablePort<TicketsRouteDeps['studio']>('Ticket studio', {
        interview: unavailableTurns('Ticket studio is not available in this workspace'),
      }),
    }),
    registerTicketsRoutes,
  ),
  workspaceModule(
    'blueprints',
    unavailableModuleDeps<BlueprintsRouteDeps>('Blueprints'),
    registerBlueprintsRoutes,
  ),
  workspaceModule(
    'knowledge',
    unavailableModuleDeps<KnowledgeRouteDeps>('Knowledge'),
    registerKnowledgeRoutes,
  ),
  workspaceModule(
    'work',
    unavailableModuleDeps<WorkRouteDeps>('Work', { events: closed('Work events') }),
    registerWorkRoutes,
  ),
  workspaceModule(
    'reviews',
    unavailableModuleDeps<ReviewsRouteDeps>('Reviews'),
    registerReviewsRoutes,
  ),
  workspaceModule(
    'learning',
    unavailableModuleDeps<LearningRouteDeps>('Learning'),
    registerLearningRoutes,
  ),
  workspaceModule('truth', unavailableModuleDeps<TruthRouteDeps>('Truth'), registerTruthRoutes),
  workspaceModule<DreamRouteDeps>(
    'dream',
    (container) => ({
      runs: perWorkspace<DreamRouteDeps['runs']>(
        container,
        (workspace) => workspace.services.dreamRoutes,
      ),
      events: closed('Dream events'),
      timers: unavailablePort('Dream wake timers'),
    }),
    registerDreamRoutes,
  ),
  workspaceModule(
    'library',
    unavailableModuleDeps<LibraryRouteDeps>('Library'),
    registerLibraryRoutes,
  ),
  workspaceModule(
    'harness',
    unavailableModuleDeps<HarnessRouteDeps>('Harness'),
    registerHarnessRoutes,
  ),
  workspaceModule(
    'egm',
    unavailableModuleDeps<EgmRouteDeps>('EGM', { events: closed('EGM events') }),
    registerEgmRoutes,
  ),
  workspaceModule(
    'cockpit-and-debate',
    unavailableModuleDeps<CockpitAndDebateRouteDeps>('Cockpit and debate'),
    registerCockpitAndDebateRoutes,
  ),
  workspaceModule(
    'code-hover',
    unavailableModuleDeps<CodeHoverRouteDeps>('Code hover', { nowMs: () => performance.now() }),
    registerCodeHoverRoutes,
  ),
  workspaceModule(
    'projects',
    unavailableModuleDeps<ProjectsRouteDeps>('Projects', { monotonicMs: () => performance.now() }),
    registerProjectsRoutes,
  ),
  workspaceModule(
    'federation',
    unavailableModuleDeps<FederationRouteDeps>('Federation'),
    registerFederationRoutes,
  ),
  workspaceModule(
    'admission-and-outbox',
    unavailableModuleDeps<AdmissionAndOutboxRouteDeps>('Admission and outbox'),
    registerAdmissionAndOutboxRoutes,
  ),
  workspaceModule(
    'transfer-books',
    unavailableModuleDeps<TransferBookRouteDeps>('Transfer books'),
    registerTransferBookRoutes,
  ),
  workspaceModule(
    'collab',
    unavailableModuleDeps<CollabRouteDeps>('Collaboration'),
    registerCollabRoutes,
  ),
  workspaceModule<EvalRouteDeps>(
    'eval',
    (container) => ({
      services: { forEvalPool: evalServicesOf },
      owner: { isOwner: (ctx) => ctx.actor === container.actor },
    }),
    registerEvalRoutes,
  ),
  workspaceModule(
    'models-local',
    unavailableModuleDeps<ModelsLocalRouteDeps>('Local models'),
    registerModelsLocalRoutes,
  ),
  workspaceModule(
    'signals',
    unavailableModuleDeps<SignalsRouteDeps>('Signals', { cards: closed('Signal cards') }),
    registerSignalsRoutes,
  ),
  {
    id: 'workspaces',
    scope: 'supervisor',
    register(app: FastifyInstance, container: Container): void {
      registerWorkspaceRoutes(app, {
        supervisor: container.supervisor,
        sessionManager: container.sessionManager,
        countRepos: async (slug) => {
          const record = await container.supervisor.get(slug);
          return record.ok ? ok(record.value.repoRealpaths.length) : record;
        },
        checkSchemaVersion: async (slug) => {
          const version = await container.session.schemaVersionOf(slug);
          return version.ok ? ok({ version: version.value }) : version;
        },
        provisionSessionToken: (slug) => container.session.provisionSessionToken(slug),
        realpath: (target) => container.session.realpath(target),
      });
    },
  },
];

const registered = new WeakSet<FastifyInstance>();

/** Mounts every module once; a second registration on the same app is a programmer error. */
export function registerAllRoutes(app: FastifyInstance, container: Container): void {
  if (registered.has(app)) {
    throw new Error('Routes are already registered on this application');
  }
  registered.add(app);
  for (const module of ROUTE_MODULES) {
    module.register(app, container);
  }
}

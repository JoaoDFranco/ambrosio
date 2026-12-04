// SPDX-License-Identifier: Apache-2.0
/* eslint-disable react-refresh/only-export-components -- the router module exports route data alongside its route components */
import type { ChatKind } from '@ambrosio/schemas';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactElement,
} from 'react';
import {
  createBrowserRouter,
  createMemoryRouter,
  isRouteErrorResponse,
  Navigate,
  Outlet,
  useLocation,
  useMatches,
  useNavigate,
  useParams,
  useRouteError,
  type RouteObject,
} from 'react-router';

import { useShortcut, useTheme } from './app-context';
import { useEventStream, useSettings } from './api/hooks/platform';
import { usePrs } from './api/hooks/reviews';
import { useWorkspaces } from './api/hooks/workspaces';
import { useRuns } from './api/hooks/work';
import { isApiError } from './api/errors';
import { WorkspaceProvider } from './api/workspace';
import { ChatPanel } from './components/ai/chat-panel';
import { useChatSession } from './components/ai/use-chat-session';
import { AppShell, type ConnectionState, type PaletteAction } from './components/layout/app-shell';
import { NAV_ITEMS } from './components/layout/nav-items';
import { WorkspaceSwitcher } from './components/layout/workspace-switcher';
import { Button } from './components/ui/button';
import { Skeleton } from './components/ui/skeleton';
import { NotFoundPage } from './features/not-found-page';
import {
  agentPrsAwaitingReview,
  flattenPages,
  reviewCapacityLimit,
  runningRuns,
} from './features/today/today-derivations';

export type AppRoute = {
  readonly path: string;
  readonly title: string;
  readonly testId: string;
  readonly legacyPath: string | null;
  readonly chatKind: ChatKind | null;
};

function route(
  path: string,
  title: string,
  testId: string,
  legacyPath: string | null = null,
  chatKind: ChatKind | null = null,
): AppRoute {
  return { path, title, testId, legacyPath, chatKind };
}

/** Every console screen, with its path relative to `/ws/:slug`. */
export const APP_ROUTES: readonly AppRoute[] = [
  route('', 'Today', 'today-page', '/'),
  route('tickets', 'Ticket Studio', 'tickets-page', '/tickets', 'ticket'),
  route('import', 'Import', 'import-page', '/import'),
  route('queue', 'Queue', 'queue-page', '/queue'),
  route('intake/:id', 'Intake', 'intake-page', '/intake/:id', 'intake'),
  route('plans/:id', 'Plan', 'plan-page', '/plans/:id', 'plan'),
  route('runs/:id', 'Run', 'run-page', '/runs/:id', 'run'),
  route('prs', 'Pull requests', 'prs-page', '/prs'),
  route('prs/:prId/review', 'Review cockpit', 'review-cockpit', '/prs/:id/review', 'review'),
  route('pr-graph', 'PR graph', 'pr-graph-page', '/pr-graph'),
  route(
    'colleague-reviews/:id',
    'Colleague review',
    'colleague-review-page',
    '/colleague-reviews/:id',
  ),
  route('brain', 'Brain', 'brain-page', '/brain', 'brain'),
  route('brain/units/:key', 'Knowledge unit', 'unit-page', '/brain/units/:key', 'brain'),
  route('brain/proposals', 'Proposals', 'brain-proposals', '/brain/proposals', 'brain'),
  route('ingest', 'Ingest', 'ingest-page', '/ingest'),
  route('library', 'Library', 'library-page', '/book', 'brain'),
  route('library/books/:bookSlug', 'Book', 'library-page', null, 'brain'),
  route('explainers/:id', 'Explainer', 'explainer-page', '/explainers/:id'),
  route('catalogue', 'Catalogue', 'catalogue-page', '/blueprints'),
  route('catalogue', 'Catalogue', 'catalogue-page', '/agents'),
  route('agents/:key', 'Agent', 'agent-detail'),
  route('agents/:key/bag', 'Agent bag', 'bag-page', '/agents/:key/bag'),
  route('learning', 'Learning', 'learning-page', '/learning'),
  route('learning/digests', 'Digests', 'digests-page', '/digests'),
  route('learning/dream', 'Dream', 'dream-page', '/dream'),
  route('learning/cards', 'Cards review', 'cards-review'),
  route('models', 'Models', 'models-page', '/models'),
  route('sql', 'SQL', 'sql-page', '/sql', 'sql'),
  route('outbox', 'Outbox', 'outbox-page', '/outbox', 'slack'),
  route('ecosystem', 'Ecosystem', 'ecosystem-page', '/ecosystem'),
  route('exports', 'Exports', 'exports-page', '/exports'),
  route('settings', 'Settings', 'settings-page', '/settings'),
  route('health', 'Health', 'health-page', '/health'),
  route('admin', 'Workspace admin', 'workspace-admin'),
  route('admin/local-models', 'Local models', 'local-models-panel'),
  route('projects', 'Projects', 'projects-page', '/profiles'),
  route('projects/:projectSlug/hub', 'Feature hub', 'feature-hub'),
  route('projects/:projectSlug/study', 'Study workspace', 'study-workspace'),
  route('projects/:projectSlug/spec', 'Spec studio', 'egm-studio'),
  route('signals', 'Signals', 'signals-page'),
  route('signals/rules', 'Signal rules', 'signal-rules'),
  route('federation', 'Federation', 'federation-page'),
  route('federation/transfer/:bookId', 'Transfer book', 'transfer-studio'),
  route('collab/:roomId', 'Collaboration room', 'collab-room'),
  route('truth/changesets', 'Changesets', 'changesets-page'),
  route('eval', 'Eval', 'eval-dashboard'),
  route('eval/calibration', 'Calibration', 'calibration-page'),
  route('eval/golden', 'Golden questions', 'golden-page'),
  route('eval/judges', 'Judge labelling', 'judge-labelling'),
  route('cockpit/:sessionId', 'Verification cockpit', 'cockpit-page'),
  route('debates/:id', 'Debate arena', 'debate-page'),
];

type PageComponent = LazyExoticComponent<ComponentType>;

const PAGES: Readonly<Record<string, PageComponent>> = {
  '': lazy(() => import('./features/today/today-page').then((m) => ({ default: m.TodayPage }))),
  tickets: lazy(() =>
    import('./features/tickets/tickets-page').then((m) => ({ default: m.TicketsPage })),
  ),
  import: lazy(() =>
    import('./features/work/import-page').then((m) => ({ default: m.ImportPage })),
  ),
  queue: lazy(() => import('./features/work/queue-page').then((m) => ({ default: m.QueuePage }))),
  'intake/:id': lazy(() =>
    import('./features/intake/intake-page').then((m) => ({ default: m.IntakePage })),
  ),
  'plans/:id': lazy(() =>
    import('./features/plans/plan-page').then((m) => ({ default: m.PlanPage })),
  ),
  'runs/:id': lazy(() => import('./features/runs/run-page').then((m) => ({ default: m.RunPage }))),
  prs: lazy(() => import('./features/prs/prs-page').then((m) => ({ default: m.PrsPage }))),
  'prs/:prId/review': lazy(() =>
    import('./features/prs/review-cockpit').then((m) => ({ default: m.ReviewCockpit })),
  ),
  'pr-graph': lazy(() =>
    import('./features/pr-graph/pr-graph-page').then((m) => ({ default: m.PrGraphPage })),
  ),
  'colleague-reviews/:id': lazy(() =>
    import('./features/colleague-review/colleague-review-page').then((m) => ({
      default: m.ColleagueReviewPage,
    })),
  ),
  brain: lazy(() => import('./features/brain/brain-page').then((m) => ({ default: m.BrainPage }))),
  'brain/units/:key': lazy(() =>
    import('./features/brain/unit-page').then((m) => ({ default: m.UnitPage })),
  ),
  'brain/proposals': lazy(() =>
    import('./features/brain/proposals-page').then((m) => ({ default: m.ProposalsPage })),
  ),
  ingest: lazy(() =>
    import('./features/ingest/ingest-page').then((m) => ({ default: m.IngestPage })),
  ),
  library: lazy(() =>
    import('./features/library/library-page').then((m) => ({ default: m.LibraryPage })),
  ),
  'library/books/:bookSlug': lazy(() =>
    import('./features/library/library-page').then((m) => ({ default: m.LibraryPage })),
  ),
  'explainers/:id': lazy(() =>
    import('./features/explainers/explainer-page').then((m) => ({ default: m.ExplainerPage })),
  ),
  catalogue: lazy(() =>
    import('./features/catalogue/visual-catalogue-page').then((m) => ({
      default: m.VisualCataloguePage,
    })),
  ),
  'agents/:key': lazy(() =>
    import('./features/agents/agent-detail').then((m) => ({ default: m.AgentDetail })),
  ),
  'agents/:key/bag': lazy(() =>
    import('./features/agents/bag-page').then((m) => ({ default: m.BagPage })),
  ),
  learning: lazy(() =>
    import('./features/learning/learning-page').then((m) => ({ default: m.LearningPage })),
  ),
  'learning/digests': lazy(() =>
    import('./features/learning/digests-page').then((m) => ({ default: m.DigestsPage })),
  ),
  'learning/dream': lazy(() =>
    import('./features/learning/dream-page').then((m) => ({ default: m.DreamPage })),
  ),
  'learning/cards': lazy(() =>
    import('./features/learning/cards-review').then((m) => ({ default: m.CardsReview })),
  ),
  models: lazy(() =>
    import('./features/models/models-page').then((m) => ({ default: m.ModelsPage })),
  ),
  sql: lazy(() => import('./features/sql/sql-page').then((m) => ({ default: m.SqlPage }))),
  outbox: lazy(() =>
    import('./features/outbox/outbox-page').then((m) => ({ default: m.OutboxPage })),
  ),
  ecosystem: lazy(() =>
    import('./features/ecosystem/ecosystem-page').then((m) => ({ default: m.EcosystemPage })),
  ),
  exports: lazy(() =>
    import('./features/exports/exports-page').then((m) => ({ default: m.ExportsPage })),
  ),
  settings: lazy(() =>
    import('./features/settings/settings-page').then((m) => ({ default: m.SettingsPage })),
  ),
  health: lazy(() =>
    import('./features/health/health-page').then((m) => ({ default: m.HealthPage })),
  ),
  admin: lazy(() =>
    import('./features/workspaces/workspace-admin-page').then((m) => ({
      default: m.WorkspaceAdminPage,
    })),
  ),
  'admin/local-models': lazy(() =>
    import('./features/workspaces/local-models-admin-panel').then((m) => ({
      default: m.LocalModelsAdminPanel,
    })),
  ),
  projects: lazy(() =>
    import('./features/projects/projects-para-page').then((m) => ({
      default: m.ProjectsParaPage,
    })),
  ),
  'projects/:projectSlug/hub': lazy(() =>
    import('./features/projects/feature-hub-page').then((m) => ({ default: m.FeatureHubPage })),
  ),
  'projects/:projectSlug/study': lazy(() =>
    import('./features/projects/study-workspace-page').then((m) => ({
      default: m.StudyWorkspacePage,
    })),
  ),
  'projects/:projectSlug/spec': lazy(() =>
    import('./features/projects/egm-spec-studio').then((m) => ({ default: m.EgmSpecStudio })),
  ),
  signals: lazy(() =>
    import('./features/signals/signal-inbox-page').then((m) => ({ default: m.SignalInboxPage })),
  ),
  'signals/rules': lazy(() =>
    import('./features/signals/signal-rules-page').then((m) => ({ default: m.SignalRulesPage })),
  ),
  federation: lazy(() =>
    import('./features/federation/federation-page').then((m) => ({ default: m.FederationPage })),
  ),
  'federation/transfer/:bookId': lazy(() =>
    import('./features/federation/transfer-book-studio-page').then((m) => ({
      default: m.TransferBookStudioPage,
    })),
  ),
  'collab/:roomId': lazy(() =>
    import('./features/collab/collab-project-room-page').then((m) => ({
      default: m.CollabProjectRoomPage,
    })),
  ),
  'truth/changesets': lazy(() =>
    import('./features/eval/changesets-gate-page').then((m) => ({
      default: m.ChangesetsGatePage,
    })),
  ),
  eval: lazy(() =>
    import('./features/eval/eval-dashboard-page').then((m) => ({ default: m.EvalDashboardPage })),
  ),
  'eval/calibration': lazy(() =>
    import('./features/eval/calibration-and-ablation-page').then((m) => ({
      default: m.CalibrationAndAblationPage,
    })),
  ),
  'eval/golden': lazy(() =>
    import('./features/eval/golden-questions-page').then((m) => ({
      default: m.GoldenQuestionsPage,
    })),
  ),
  'eval/judges': lazy(() =>
    import('./features/eval/judge-labelling-page').then((m) => ({
      default: m.JudgeLabellingPage,
    })),
  ),
  'cockpit/:sessionId': lazy(() =>
    import('./features/validation/verification-cockpit-page').then((m) => ({
      default: m.VerificationCockpitPage,
    })),
  ),
  'debates/:id': lazy(() =>
    import('./features/validation/agent-debate-arena-page').then((m) => ({
      default: m.AgentDebateArenaPage,
    })),
  ),
};

const CHAT_SKILLS: Readonly<Record<ChatKind, string>> = {
  brain: 'brain-ask',
  ticket: 'ticket-writer',
  intake: 'intake',
  plan: 'plan',
  run: 'run',
  review: 'review-explain',
  sql: 'sql-analyst',
  slack: 'slack-writer',
};

type RouteHandle = { readonly route: AppRoute };

function isRouteHandle(value: unknown): value is RouteHandle {
  return typeof value === 'object' && value !== null && 'route' in value;
}

function paramNames(template: string): readonly string[] {
  return [...template.matchAll(/:([A-Za-z]+)/g)].map((match) => match[1] ?? '');
}

/** Builds the workspace-scoped path of a legacy URL, carrying route params across by position. */
export function legacyTarget(
  slug: string,
  entry: AppRoute,
  params: Readonly<Record<string, string | undefined>>,
): string {
  const sources = paramNames(entry.legacyPath ?? '');
  const targets = paramNames(entry.path);
  let relative = entry.path;
  targets.forEach((name, index) => {
    const value = params[sources[index] ?? name] ?? '';
    relative = relative.replace(`:${name}`, encodeURIComponent(value));
  });
  return `/ws/${encodeURIComponent(slug)}${relative === '' ? '' : `/${relative}`}`;
}

function useRedirectSlug(initialSlug: string | undefined): {
  readonly slug: string | undefined;
  readonly pending: boolean;
} {
  const workspaces = useWorkspaces();
  if (initialSlug !== undefined) {
    return { slug: initialSlug, pending: false };
  }
  const items = workspaces.data?.items ?? [];
  const chosen = items.find((item) => item.isDefault) ?? items[0];
  return { slug: chosen?.slug, pending: workspaces.isPending };
}

function PendingPage(): ReactElement {
  return (
    <div className="stack" data-gap="4" aria-busy="true" data-testid="route-pending">
      <Skeleton lines={3} />
    </div>
  );
}

type RedirectProps = {
  readonly entry: AppRoute;
  readonly initialSlug: string | undefined;
};

function LegacyRedirect({ entry, initialSlug }: RedirectProps): ReactElement {
  const params = useParams();
  const location = useLocation();
  const { slug, pending } = useRedirectSlug(initialSlug);
  if (pending) {
    return <PendingPage />;
  }
  if (slug === undefined) {
    return <WorkspaceNotFound />;
  }
  return (
    <Navigate
      replace
      to={`${legacyTarget(slug, entry, params)}${location.search}${location.hash}`}
    />
  );
}

function WorkspaceNotFound(): ReactElement {
  const navigate = useNavigate();
  return (
    <main className="stack" data-gap="4" role="alert" data-testid="workspace-not-found">
      <h1>Workspace not found</h1>
      <p>No workspace with that name is registered. Pick another one from the switcher.</p>
      <WorkspaceSwitcher
        navigate={(path) => {
          void navigate(path);
        }}
      />
    </main>
  );
}

function RouteErrorBoundary(): ReactElement {
  const error = useRouteError();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams();
  const todayPath = `/ws/${encodeURIComponent(params['slug'] ?? '')}`;

  let title = 'Something went wrong on this page.';
  let code: string | undefined;
  if (isApiError(error)) {
    title = error.title;
    code = error.code;
  } else if (isRouteErrorResponse(error)) {
    title = error.statusText === '' ? `Request failed (${error.status})` : error.statusText;
  }
  const stack = import.meta.env.DEV && error instanceof Error ? error.stack : undefined;

  return (
    <div className="stack" data-gap="4" role="alert" data-testid="route-error">
      <h2>{title}</h2>
      {code === undefined ? null : <p className="muted">{code}</p>}
      {stack === undefined ? null : <pre data-testid="route-error-stack">{stack}</pre>}
      <div className="cluster" data-gap="2">
        <Button
          onClick={() => {
            void navigate(`${location.pathname}${location.search}`, { replace: true });
          }}
        >
          Retry
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            void navigate(todayPath);
          }}
        >
          Go to Today
        </Button>
      </div>
    </div>
  );
}

function RoutePage({ entry }: { readonly entry: AppRoute }): ReactElement {
  const Page = PAGES[entry.path];
  if (Page === undefined) {
    throw new Error(`No page registered for route "${entry.path}"`);
  }
  return (
    <div data-route-id={entry.testId} data-route-path={entry.path}>
      <Suspense fallback={<PendingPage />}>
        <Page />
      </Suspense>
    </div>
  );
}

function ChatHost({ kind, subjectRef }: { readonly kind: ChatKind; readonly subjectRef?: string }) {
  const session = useChatSession(kind, subjectRef);
  return (
    <div data-testid="chat-host" data-chat-kind={kind}>
      <ChatPanel
        kind={kind}
        skill={CHAT_SKILLS[kind]}
        messages={session.messages}
        status={session.status}
        error={session.error}
        onSend={session.send}
        onCancel={session.cancel}
      />
    </div>
  );
}

function useShellStatus(): {
  readonly awaitingReviewCount: number;
  readonly reviewCapacityLimit: number;
  readonly runningCount: number;
  readonly connectionState: ConnectionState;
} {
  const runs = useRuns({ limit: 100 });
  const prs = usePrs({ limit: 100 });
  const settings = useSettings();
  const stream = useEventStream();
  let connectionState: ConnectionState = 'reconnecting';
  if (stream.status === 'open') {
    connectionState = 'connected';
  } else if (stream.status === 'error' || stream.status === 'closed') {
    connectionState = 'offline';
  }
  return {
    awaitingReviewCount: agentPrsAwaitingReview(flattenPages(prs.data)),
    reviewCapacityLimit: reviewCapacityLimit(settings.data),
    runningCount: runningRuns(flattenPages(runs.data)).length,
    connectionState,
  };
}

function paletteActionsFor(slug: string): readonly PaletteAction[] {
  const navPaths = new Set(NAV_ITEMS.map((item) => item.path));
  const seen = new Set<string>();
  const actions: PaletteAction[] = [];
  for (const entry of APP_ROUTES) {
    const covered = entry.legacyPath !== null && navPaths.has(entry.legacyPath);
    if (entry.path.includes(':') || covered || seen.has(entry.path)) {
      continue;
    }
    seen.add(entry.path);
    actions.push({
      id: `route-${entry.path === '' ? 'today' : entry.path.replace(/\//g, '-')}`,
      label: entry.title,
      keywords: [entry.title.toLowerCase(), entry.path],
      navigateTo: `/ws/${encodeURIComponent(slug)}/${entry.path}`,
    });
  }
  return actions;
}

function WorkspaceShell({ slug }: { readonly slug: string }): ReactElement {
  const matches = useMatches();
  const params = useParams();
  const navigate = useNavigate();
  const theme = useTheme();
  const status = useShellStatus();
  const [chatOpen, setChatOpen] = useState(false);

  const entry = matches
    .map((match) => match.handle)
    .filter(isRouteHandle)
    .at(-1)?.route;
  const title = entry?.title ?? 'Not found';
  const chatKind = entry?.chatKind ?? null;

  useEffect(() => {
    document.title = `${title} · Ambrosio`;
  }, [title]);

  const toggleChat = useCallback((): void => {
    setChatOpen((open) => !open);
  }, []);
  const closeChat = useCallback((): void => {
    setChatOpen(false);
  }, []);
  const openSettings = useCallback((): void => {
    void navigate(`/ws/${encodeURIComponent(slug)}/settings`);
  }, [navigate, slug]);

  useShortcut('settings.open', openSettings);
  useShortcut('chat.focus', toggleChat, chatKind !== null);
  useShortcut('cancel', closeChat, chatOpen && chatKind !== null);

  const paletteActions = useMemo(() => paletteActionsFor(slug), [slug]);
  const subjectRef = params['id'] ?? params['prId'];
  const showChat = chatOpen && chatKind !== null;

  return (
    <AppShell
      pane={{
        title,
        status: 'ready',
        actions:
          chatKind === null ? undefined : (
            <Button variant="ghost" size="sm" onClick={toggleChat} data-testid="chat-toggle">
              {showChat ? 'Close chat' : 'Ask'}
            </Button>
          ),
        children: <Outlet />,
      }}
      rightPanel={
        showChat ? <ChatHost key={chatKind} kind={chatKind} subjectRef={subjectRef} /> : undefined
      }
      awaitingReviewCount={status.awaitingReviewCount}
      reviewCapacityLimit={status.reviewCapacityLimit}
      runningCount={status.runningCount}
      connectionState={status.connectionState}
      paletteActions={paletteActions}
      theme={theme.theme}
      density={theme.density}
      themeStorage={theme.storage}
      onThemeChange={theme.setTheme}
      onDensityChange={theme.setDensity}
    />
  );
}

function WorkspaceLayout(): ReactElement {
  const { slug } = useParams();
  const workspaces = useWorkspaces();

  if (slug === undefined) {
    return <WorkspaceNotFound />;
  }
  if (workspaces.isPending) {
    return <PendingPage />;
  }
  if (workspaces.isError) {
    return (
      <main className="stack" data-gap="4" role="alert" data-testid="workspace-error">
        <h1>
          {workspaces.error.sessionExpired === true ? 'Session required' : 'Workspaces unavailable'}
        </h1>
        <p>
          {workspaces.error.sessionExpired === true
            ? 'Run `ambrosio open` to sign in again.'
            : workspaces.error.title}
        </p>
        <Button
          onClick={() => {
            void workspaces.refetch();
          }}
        >
          Retry
        </Button>
      </main>
    );
  }
  if (!workspaces.data.items.some((item) => item.slug === slug)) {
    return <WorkspaceNotFound />;
  }
  return (
    <WorkspaceProvider slug={slug}>
      <WorkspaceShell slug={slug} />
    </WorkspaceProvider>
  );
}

export type AppRouterOptions = {
  readonly initialSlug?: string;
  readonly initialEntries?: readonly string[];
};

export type Router = ReturnType<typeof createBrowserRouter>;

function buildRoutes(initialSlug: string | undefined): RouteObject[] {
  const redirects: RouteObject[] = APP_ROUTES.flatMap((entry) =>
    entry.legacyPath === null
      ? []
      : [
          {
            path: entry.legacyPath,
            element: <LegacyRedirect entry={entry} initialSlug={initialSlug} />,
          },
        ],
  );
  const seen = new Set<string>();
  const children: RouteObject[] = [];
  for (const entry of APP_ROUTES) {
    if (seen.has(entry.path)) {
      continue;
    }
    seen.add(entry.path);
    const handle: RouteHandle = { route: entry };
    const shared = {
      element: <RoutePage entry={entry} />,
      errorElement: <RouteErrorBoundary />,
      handle,
    };
    children.push(entry.path === '' ? { index: true, ...shared } : { path: entry.path, ...shared });
  }
  children.push({
    path: '*',
    element: <NotFoundPage />,
    handle: { route: route('*', 'Not found', 'not-found-page') },
  });

  return [
    ...redirects,
    { path: '/ws/:slug', element: <WorkspaceLayout />, children },
    { path: '*', element: <NotFoundPage /> },
  ];
}

/** Creates the console router: legacy redirects, the workspace layout and the not-found route. */
export function createAppRouter(options: AppRouterOptions = {}): Router {
  const routes = buildRoutes(options.initialSlug);
  if (options.initialEntries !== undefined) {
    return createMemoryRouter(routes, { initialEntries: [...options.initialEntries] });
  }
  return createBrowserRouter(routes);
}

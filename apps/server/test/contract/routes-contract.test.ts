// SPDX-License-Identifier: Apache-2.0
// Route contract: the route tables in @ambrosio/schemas are the single source of truth. The
// application is composed through the production container over fakes (no network, no database)
// and every table entry must be registered on its mounts with its declared schemas.
import type { FastifyInstance, RouteOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  appError,
  err,
  ok,
  type Result,
} from '@ambrosio/kernel';
import * as schemas from '@ambrosio/schemas';
import {
  API_V2_SUPERVISOR_PREFIX,
  API_V2_WORKSPACE_PREFIX,
  ProblemDetailsSchema,
  requiredBinding,
  validate,
  toFastifyPath,
  type ApiRoute,
  type ApprovalAction,
  type ApprovalView,
} from '@ambrosio/schemas';

import { buildContainer, type Container } from '../../src/container.js';
import { createHttpApp } from '../../src/http/app.js';
import { PROBLEM_STATUS } from '../../src/http/problem.js';
import { prepareWebDist } from '../../src/http/test-support.js';
import { registerAllRoutes } from '../../src/routes/index.js';
import { registerReviewsRoutes, type ReviewsRouteDeps } from '../../src/routes/reviews.js';
import { registerTicketsRoutes, type TicketsRouteDeps } from '../../src/routes/tickets.js';
import {
  OSS_TOKEN,
  authHeaders,
  buildModuleHarness,
  buildRouteHarness,
  eventRecord,
  type FakeApprovals,
} from '../../src/routes/route-test-support.js';
import {
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type TempHome,
} from '../../src/test-support/server-fakes.js';
import { reserveLoopbackPort, sampleValue } from './schema-sample.js';

const PORT = 4318;
const WORKSPACE = 'acme-core';
const OTHER_WORKSPACE = 'acme-study';
const SAMPLE_UUID = '018f1234-5678-7890-abcd-ef1234567890';
const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

type NamedTable = { readonly name: string; readonly routes: readonly ApiRoute[] };

function isRouteTable(value: unknown): value is readonly ApiRoute[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        'method' in entry &&
        'path' in entry &&
        'errors' in entry,
    )
  );
}

/** Every route table exported by the schemas package, found by name instead of listed by hand. */
const ROUTE_TABLES: readonly NamedTable[] = Object.entries(schemas)
  .filter(([name, value]) => name.endsWith('_ROUTES') && isRouteTable(value))
  .map(([name, value]) => ({ name, routes: value as readonly ApiRoute[] }))
  .sort((a, b) => a.name.localeCompare(b.name));

const SUPERVISOR_TABLE_NAMES = new Set(['WORKSPACE_SUPERVISOR_ROUTES']);

const workspaceTables = ROUTE_TABLES.filter((table) => !SUPERVISOR_TABLE_NAMES.has(table.name));
const supervisorTables = ROUTE_TABLES.filter((table) => SUPERVISOR_TABLE_NAMES.has(table.name));

type TableEntry = { readonly table: string; readonly route: ApiRoute };

const workspaceEntries: readonly TableEntry[] = workspaceTables.flatMap((table) =>
  table.routes.map((route) => ({ table: table.name, route })),
);
const supervisorEntries: readonly TableEntry[] = supervisorTables.flatMap((table) =>
  table.routes.map((route) => ({ table: table.name, route })),
);

/** Table entries that answer a raw file download and so declare no JSON response schema. */
const RAW_DOWNLOADS: ReadonlySet<string> = new Set([
  'GET /explainers/{id}/export.html',
  'GET /library/books/{key}/export',
  'GET /exports/prov-o',
  'POST /packages/export',
]);

function routeKey(method: string, url: string): string {
  return `${method} ${url}`;
}

function describeEntry(entry: TableEntry): string {
  return `${entry.table} ${entry.route.method} ${entry.route.path}`;
}

function sampleParamValue(propertySchema: unknown): string {
  const pattern = (propertySchema as { pattern?: string } | undefined)?.pattern;
  return pattern === UUID_PATTERN ? SAMPLE_UUID : 'sample';
}

function concretePath(route: ApiRoute): string {
  const properties =
    (route.params as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  return route.path.replace(/\{([^}]+)\}/g, (_match, name: string) =>
    sampleParamValue(properties[name]),
  );
}

function approvalActionsOf(route: ApiRoute): readonly ApprovalAction[] {
  return [
    ...(route.approvalAction === undefined ? [] : [route.approvalAction]),
    ...(route.approvalActions ?? []),
  ];
}

function isListRoute(route: ApiRoute): boolean {
  const properties = (route.query as { properties?: Record<string, unknown> } | undefined)
    ?.properties;
  return (
    route.method === 'GET' &&
    properties !== undefined &&
    'cursor' in properties &&
    'limit' in properties
  );
}

type Fixture = {
  readonly temp: TempHome;
  readonly container: Container;
  readonly app: FastifyInstance;
  readonly routes: Map<string, RouteOptions>;
  readonly bearer: string;
};

async function createFixture(): Promise<Fixture> {
  const temp = await createTempHome();
  const config = await loadTestConfig(temp.home);
  const fakes = createServerFakes();
  await registerTestWorkspaces(fakes.files, temp.home, [WORKSPACE, OTHER_WORKSPACE]);
  const built = await buildContainer(config, fakes.overrides);
  if (!built.ok) {
    throw new Error(`the container did not build: ${built.error.message}`);
  }
  const container = built.value;
  const provisioned = await container.session.provisionSessionToken(WORKSPACE);
  if (!provisioned.ok) {
    throw new Error('the session token was not provisioned');
  }
  const routes = new Map<string, RouteOptions>();
  const app = await createHttpApp({
    port: PORT,
    webDistDir: await prepareWebDist(),
    logger: container.logger,
    clock: container.slots.clock,
    ids: container.ids,
    randomBytes: container.slots.randomBytes,
    actor: container.actor,
    supervisor: container.supervisor,
    sessionManager: container.sessionManager,
    registerRoutes: (instance) => {
      instance.addHook('onRoute', (options) => {
        const methods = Array.isArray(options.method) ? options.method : [options.method];
        for (const method of methods) {
          if (method !== 'HEAD') {
            routes.set(routeKey(method, options.url), options);
          }
        }
      });
      registerAllRoutes(instance, container);
    },
  });
  await app.ready();
  return { temp, container, app, routes, bearer: provisioned.value };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  try {
    await fixture.app.close();
  } finally {
    try {
      await fixture.container.close();
    } finally {
      await fixture.temp.remove();
    }
  }
}

describe('route tables', () => {
  it('are discovered from the schemas package', () => {
    expect(ROUTE_TABLES.length).toBeGreaterThan(20);
    expect(workspaceEntries.length).toBeGreaterThan(200);
    expect(supervisorEntries.length).toBeGreaterThan(0);
  });

  it('declare each method and path once across all tables', () => {
    for (const entries of [workspaceEntries, supervisorEntries]) {
      const seen = new Set<string>();
      for (const entry of entries) {
        const key = routeKey(entry.route.method, entry.route.path);
        expect(seen.has(key), `${describeEntry(entry)} is declared twice`).toBe(false);
        seen.add(key);
      }
    }
  });
});

describe('route contract', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await createFixture();
  });

  afterAll(async () => {
    await closeFixture(fixture);
  });

  function authed(extra: Record<string, string> = {}): Record<string, string> {
    return { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${fixture.bearer}`, ...extra };
  }

  it('registers every workspace route on the workspace mount', () => {
    for (const entry of workspaceEntries) {
      const url = toFastifyPath(entry.route.path);
      for (const prefix of [API_V2_WORKSPACE_PREFIX]) {
        expect(
          fixture.app.hasRoute({ method: entry.route.method, url: `${prefix}${url}` }),
          `${describeEntry(entry)} is not registered under ${prefix}`,
        ).toBe(true);
      }
    }
  });

  it('registers every supervisor route once under the v2 root and not under a workspace', () => {
    for (const entry of supervisorEntries) {
      const url = toFastifyPath(entry.route.path);
      expect(
        fixture.app.hasRoute({
          method: entry.route.method,
          url: `${API_V2_SUPERVISOR_PREFIX}${url}`,
        }),
        describeEntry(entry),
      ).toBe(true);
      const sharedWithWorkspaceTable = workspaceEntries.some(
        (candidate) =>
          candidate.route.method === entry.route.method &&
          candidate.route.path === entry.route.path,
      );
      expect(
        fixture.app.hasRoute({
          method: entry.route.method,
          url: `${API_V2_WORKSPACE_PREFIX}${url}`,
        }),
        describeEntry(entry),
      ).toBe(sharedWithWorkspaceTable);
    }
  });

  it('registers no route that is missing from the route tables', () => {
    const expected = new Set<string>();
    for (const entry of workspaceEntries) {
      const url = toFastifyPath(entry.route.path);
      expected.add(routeKey(entry.route.method, `${API_V2_WORKSPACE_PREFIX}${url}`));
    }
    for (const entry of supervisorEntries) {
      expected.add(
        routeKey(
          entry.route.method,
          `${API_V2_SUPERVISOR_PREFIX}${toFastifyPath(entry.route.path)}`,
        ),
      );
    }
    const extra = [...fixture.routes.keys()].filter((key) => !expected.has(key)).sort();
    expect(extra).toEqual([]);
  });

  it('declares params, query, body, success and problem schemas that the registered routes use', () => {
    for (const entry of workspaceEntries) {
      const { route } = entry;
      expect(route.errors, `${describeEntry(entry)} problem schema`).toBe(ProblemDetailsSchema);
      const rawDownload = RAW_DOWNLOADS.has(`${route.method} ${route.path}`);
      if (route.sse !== true && route.method !== 'DELETE' && !rawDownload) {
        expect(route.response, `${describeEntry(entry)} response schema`).toBeDefined();
      }
      for (const prefix of [API_V2_WORKSPACE_PREFIX]) {
        const registered = fixture.routes.get(
          routeKey(route.method, `${prefix}${toFastifyPath(route.path)}`),
        );
        const schema = (registered?.schema ?? {}) as Record<string, unknown>;
        expect(schema['params'] !== undefined, `${describeEntry(entry)} params`).toBe(
          route.params !== undefined,
        );
        expect(schema['querystring'] !== undefined, `${describeEntry(entry)} query`).toBe(
          route.query !== undefined,
        );
        expect(schema['body'] !== undefined, `${describeEntry(entry)} body`).toBe(
          route.body !== undefined,
        );
        const responses = schema['response'] as Record<string, unknown> | undefined;
        const hasSuccessSchema =
          responses !== undefined &&
          (responses['200'] !== undefined || responses['201'] !== undefined);
        expect(hasSuccessSchema, `${describeEntry(entry)} success schema`).toBe(
          route.response !== undefined && route.sse !== true,
        );
      }
    }
  });

  it('answers every workspace route with a problem instead of data when no credential is sent', async () => {
    for (const entry of workspaceEntries) {
      const response = await fixture.app.inject({
        method: entry.route.method,
        url: `/api/v2/ws/${WORKSPACE}${concretePath(entry.route)}`,
        headers: { host: `127.0.0.1:${PORT}` },
      });
      const isPublicSession = entry.route.method === 'POST' && entry.route.path === '/session';
      const isLivenessProbe = entry.route.method === 'GET' && entry.route.path === '/health';
      if (isPublicSession || isLivenessProbe) {
        continue;
      }
      expect(response.statusCode, describeEntry(entry)).toBe(401);
      expect(response.headers['content-type'], describeEntry(entry)).toContain(
        'application/problem+json',
      );
    }
  });

  it('keeps list endpoints on cursor and limit with a default of 50 and a maximum of 200', async () => {
    expect(DEFAULT_PAGE_LIMIT).toBe(50);
    expect(MAX_PAGE_LIMIT).toBe(200);
    const lists = workspaceEntries.filter((entry) => isListRoute(entry.route));
    expect(lists.length).toBeGreaterThan(10);
    for (const entry of lists) {
      const limit = (
        entry.route.query as unknown as {
          properties: Record<string, { maximum?: number; minimum?: number }>;
        }
      ).properties['limit'];
      expect(limit?.maximum, `${describeEntry(entry)} maximum`).toBeLessThanOrEqual(MAX_PAGE_LIMIT);
      expect(limit?.minimum, `${describeEntry(entry)} minimum`).toBe(1);

      const response = await fixture.app.inject({
        method: 'GET',
        url: `/api/v2/ws/${WORKSPACE}${concretePath(entry.route)}?limit=${MAX_PAGE_LIMIT + 1}`,
        headers: authed(),
      });
      expect(response.statusCode, describeEntry(entry)).toBe(400);
      const problem = response.json<{ code: string; details?: { paths?: string[] } }>();
      expect(problem.code, describeEntry(entry)).toBe('validation_failed');
    }
  });

  it('rejects a zero limit with a validation problem on list endpoints', async () => {
    const entry = workspaceEntries.find((candidate) => isListRoute(candidate.route));
    expect(entry).toBeDefined();
    if (entry === undefined) {
      return;
    }
    const response = await fixture.app.inject({
      method: 'GET',
      url: `/api/v2/ws/${WORKSPACE}${concretePath(entry.route)}?limit=0`,
      headers: authed(),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ code: string }>().code).toBe('validation_failed');
  });

  it('serves workspace health from the named workspace mount', async () => {
    const scoped = await fixture.app.inject({
      method: 'GET',
      url: `/api/v2/ws/${WORKSPACE}/health`,
      headers: authed(),
    });
    expect([200, 503]).toContain(scoped.statusCode);
    expect(scoped.json<{ schemaVersion: string }>().schemaVersion).toBeDefined();
  });

  it('answers the retired v1 prefix with a not-found problem', async () => {
    const retired = await fixture.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: authed(),
    });
    expect(retired.statusCode).toBe(404);
    expect(retired.headers['content-type']).toContain('application/problem+json');
  });
});

describe('external write routes', () => {
  const gated = workspaceEntries.filter((entry) => approvalActionsOf(entry.route).length > 0);

  it('are derived from the approval action registry mapping', () => {
    expect(gated.length).toBeGreaterThan(15);
    for (const entry of gated) {
      expect(entry.route.method, describeEntry(entry)).not.toBe('GET');
      for (const action of approvalActionsOf(entry.route)) {
        expect(typeof action).toBe('string');
      }
    }
  });

  it('bind ticket destinations, Slack destinations and colleague head SHAs to the approval', () => {
    const bindingOf = (action: ApprovalAction): string | null => requiredBinding(action);
    const actions = new Set(gated.flatMap((entry) => approvalActionsOf(entry.route)));
    expect(actions.has('slack.post')).toBe(true);
    expect(actions.has('ticket.issue.create')).toBe(true);
    expect(actions.has('github.review.colleague')).toBe(true);
    expect(bindingOf('slack.post')).toBe('destination');
    expect(bindingOf('ticket.issue.create')).toBe('destination');
    expect(bindingOf('ticket.issue.update')).toBe('destination');
    expect(bindingOf('ticket.comment.create')).toBe('destination');
    expect(bindingOf('github.review.colleague')).toBe('headSha');
    expect(bindingOf('github.review.own')).toBe('headSha');
  });

  describe('through the composed application', () => {
    let fixture: Fixture;

    beforeAll(async () => {
      fixture = await createFixture();
    });

    afterAll(async () => {
      await closeFixture(fixture);
    });

    it('refuse every gated route without an approval: 409 approval_required, a validation problem naming approvalId, or unavailable when the fake container has no such service', async () => {
      expect(gated.length).toBeGreaterThan(15);
      const outcomes = new Map<string, string[]>();
      for (const entry of gated) {
        const { route } = entry;
        const query = sampleValue(route.query, { omit: new Set(['approvalId']) }) as Record<
          string,
          unknown
        >;
        const search = new URLSearchParams(
          Object.entries(query).map(([key, value]): [string, string] => [key, String(value)]),
        ).toString();
        const response = await fixture.app.inject({
          method: route.method,
          url: `/api/v2/ws/${WORKSPACE}${concretePath(route)}${search === '' ? '' : `?${search}`}`,
          headers: {
            host: `127.0.0.1:${PORT}`,
            authorization: `Bearer ${fixture.bearer}`,
            'content-type': 'application/json',
          },
          payload: JSON.stringify(sampleValue(route.body, { omit: new Set(['approvalId']) })),
        });
        const label = `${describeEntry(entry)}: ${response.body}`;
        expect(response.headers['content-type'], label).toContain('application/problem+json');
        const problem = response.json<{ code: string; detail?: string }>();
        expect(validate(ProblemDetailsSchema, problem).ok, label).toBe(true);
        const outcome = `${response.statusCode} ${problem.code}`;
        outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), describeEntry(entry)]);
        switch (response.statusCode) {
          case 409:
            expect(problem.code, label).toBe('approval_required');
            break;
          case 400:
            expect(problem.code, label).toBe('validation_failed');
            expect(problem.detail ?? '', label).toContain('approvalId');
            break;
          case 503:
            expect(problem.code, label).toBe('unavailable');
            break;
          default:
            expect.unreachable(label);
        }
      }
      expect(outcomes.get('409 approval_required')?.length ?? 0).toBeGreaterThan(0);
      expect(outcomes.get('400 validation_failed')?.length ?? 0).toBeGreaterThan(0);
    });
  });
});

const HASH = `sha256:${'a'.repeat(64)}`;
const DRAFT_ID = '018f1234-5678-7890-abcd-ef1234567801';
const REVIEW_ID = '018f1234-5678-7890-abcd-ef1234567821';
const TICKET_DESTINATION = 'local_md:DEMO';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

/**
 * Consumes an approval the way the gate does: it must exist, carry the payload hash and the
 * binding field the action requires, and match the value the write is about to use.
 */
function consumeApproval(
  approvals: FakeApprovals,
  approvalId: string | undefined,
  action: ApprovalAction,
  payloadHash: string,
  actual: { readonly destination?: string; readonly headSha?: string },
): Result<ApprovalView> {
  const token = approvalId === undefined ? undefined : approvals.tokens.get(approvalId);
  if (token === undefined) {
    return err(appError('approval_required', 'approval is required'));
  }
  if (token.view.action !== action || token.view.payloadHash !== payloadHash) {
    return err(appError('approval_invalid', 'approval is for another payload'));
  }
  const field = requiredBinding(action);
  if (field === null || token.view.binding[field] !== actual[field]) {
    return err(appError('approval_invalid', 'approval is bound to another target'));
  }
  return ok(token.view);
}

async function* emptyInterview(): AsyncGenerator<never> {
  await Promise.resolve();
  yield* [];
}

type ProviderCalls = { count: number };
type ModuleApp = Awaited<ReturnType<typeof buildModuleHarness>>;

async function issueBound(
  approvals: FakeApprovals,
  action: ApprovalAction,
  binding: { readonly destination?: string; readonly headSha?: string },
): Promise<string> {
  const issued = await approvals.issue({}, { action, payload: {}, binding });
  if (!issued.ok) {
    throw new Error('the approval was not issued');
  }
  return issued.value.id;
}

describe('approval binding at the route layer', () => {
  async function ticketApp(provider: ProviderCalls): Promise<ModuleApp> {
    const port = await reserveLoopbackPort();
    return buildModuleHarness(port, (scope, approvals) => {
      const deps: TicketsRouteDeps = {
        studio: {
          flavours: unused,
          createDraft: unused,
          listDrafts: unused,
          getDraft: unused,
          interview: emptyInterview,
          validate: unused,
          preview: unused,
          publish: (_ctx, input) => {
            const consumed = consumeApproval(
              approvals,
              input.body.approvalId,
              'ticket.issue.create',
              input.body.payloadHash,
              { destination: TICKET_DESTINATION },
            );
            if (!consumed.ok) {
              return Promise.resolve(consumed);
            }
            provider.count += 1;
            return Promise.resolve(
              ok({
                draftId: input.params.id,
                payloadHash: input.body.payloadHash,
                create: { status: 'succeeded' as const },
                issueKey: 'DEMO-1',
              }),
            );
          },
          updateDescription: unused,
          drift: unused,
        },
        boards: { boards: unused, iterations: unused },
        provider: { describe: unused, search: unused, operate: unused },
      };
      registerTicketsRoutes(scope, deps);
    });
  }

  async function publish(
    harness: ModuleApp,
    approvalId: string,
  ): Promise<{ readonly status: number; readonly code: string | undefined }> {
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ticket-drafts/${DRAFT_ID}/publish`,
      headers: authHeaders(harness.port),
      payload: {
        payloadHash: HASH,
        approvalId,
        placement: { kind: 'backlog', boardId: 'board-1' },
      },
    });
    return { status: response.statusCode, code: response.json<{ code?: string }>().code };
  }

  it('refuses a ticket publish whose approval is bound to another destination and calls no provider', async () => {
    const provider: ProviderCalls = { count: 0 };
    const harness = await ticketApp(provider);
    try {
      const approvalId = await issueBound(harness.approvals, 'ticket.issue.create', {
        destination: 'local_md:OTHER',
      });
      const result = await publish(harness, approvalId);
      expect(result.code).toBe('approval_invalid');
      expect(result.status).toBe(PROBLEM_STATUS['approval_invalid']);
      expect(provider.count).toBe(0);
    } finally {
      await harness.app.close();
    }
  });

  it('publishes a ticket once the approval is bound to the draft destination', async () => {
    const provider: ProviderCalls = { count: 0 };
    const harness = await ticketApp(provider);
    try {
      const approvalId = await issueBound(harness.approvals, 'ticket.issue.create', {
        destination: TICKET_DESTINATION,
      });
      const result = await publish(harness, approvalId);
      expect(result.status).toBe(200);
      expect(provider.count).toBe(1);
    } finally {
      await harness.app.close();
    }
  });

  async function reviewApp(provider: ProviderCalls): Promise<ModuleApp> {
    const port = await reserveLoopbackPort();
    return buildModuleHarness(port, (scope, approvals) => {
      const deps: ReviewsRouteDeps = {
        pullRequests: {
          list: unused,
          get: unused,
          graph: unused,
          createDependency: unused,
          deleteDependency: unused,
        },
        reviews: {
          start: unused,
          get: unused,
          findings: unused,
          verdict: unused,
          instruct: unused,
          post: unused,
        },
        colleagueReviews: {
          create: unused,
          list: unused,
          get: unused,
          triage: unused,
          addNote: unused,
          draft: unused,
          post: (_ctx, input) => {
            const consumed = consumeApproval(
              approvals,
              input.body.approvalId,
              'github.review.colleague',
              input.body.payloadHash,
              { headSha: input.body.headSha },
            );
            if (!consumed.ok) {
              return Promise.resolve(consumed);
            }
            provider.count += 1;
            return unused();
          },
          followUps: unused,
          postReply: unused,
        },
      };
      registerReviewsRoutes(scope, deps);
    });
  }

  async function postColleague(harness: ModuleApp, approvalId: string): Promise<number> {
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/external-reviews/${REVIEW_ID}/post`,
      headers: authHeaders(harness.port),
      payload: { headSha: HEAD, payloadHash: HASH, approvalId },
    });
    if (response.statusCode >= 400) {
      expect(response.json<{ code: string }>().code).toBeDefined();
    }
    return response.statusCode;
  }

  it('refuses a colleague review post whose approval is bound to another head SHA and calls no host', async () => {
    const provider: ProviderCalls = { count: 0 };
    const harness = await reviewApp(provider);
    try {
      const approvalId = await issueBound(harness.approvals, 'github.review.colleague', {
        headSha: OTHER_HEAD,
      });
      const status = await postColleague(harness, approvalId);
      expect(status).toBe(PROBLEM_STATUS['approval_invalid']);
      expect(provider.count).toBe(0);
    } finally {
      await harness.app.close();
    }
  });

  it('reaches the host call when the colleague approval is bound to the posted head SHA', async () => {
    const provider: ProviderCalls = { count: 0 };
    const harness = await reviewApp(provider);
    try {
      const approvalId = await issueBound(harness.approvals, 'github.review.colleague', {
        headSha: HEAD,
      });
      await postColleague(harness, approvalId);
      expect(provider.count).toBe(1);
    } finally {
      await harness.app.close();
    }
  });
});

describe('approval gates at the route layer', () => {
  const draftInput = {
    destination: { type: 'channel' as const, to: '#ambrosio-dev' },
    text: 'status',
    blocks: null,
    source: { kind: 'manual', id: 'draft-1' },
  };

  async function draftedHarness(): Promise<{
    harness: Awaited<ReturnType<typeof buildRouteHarness>>;
    id: string;
  }> {
    const port = await reserveLoopbackPort();
    const harness = await buildRouteHarness(port);
    const drafted = await harness.outbox.draft({}, draftInput);
    if (!drafted.ok) {
      throw new Error('the outbox draft was not created');
    }
    return { harness, id: drafted.value.id };
  }

  async function approveWith(
    binding: { readonly destination: string },
    payload: unknown,
  ): Promise<{ status: number; code: string | undefined; sent: readonly string[] }> {
    const { harness, id } = await draftedHarness();
    try {
      const issued = await harness.approvals.issue({}, { action: 'slack.post', payload, binding });
      const approvalId = issued.ok ? issued.value.id : '';
      const response = await harness.app.inject({
        method: 'POST',
        url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
        headers: authHeaders(harness.port),
        payload: { approvalId },
      });
      return {
        status: response.statusCode,
        code: response.json<{ code?: string }>().code,
        sent: harness.outbox.sent,
      };
    } finally {
      await harness.app.close();
    }
  }

  it('answers 409 approval_required for a Slack message sent without an approval', async () => {
    const { harness, id } = await draftedHarness();
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: `/api/v2/ws/ws-oss/outbox/${id}/approve`,
        headers: authHeaders(harness.port),
        payload: {},
      });
      expect(response.statusCode).toBe(409);
      expect(response.json<{ code: string }>().code).toBe('approval_required');
    } finally {
      await harness.app.close();
    }
  });

  it('refuses an approval bound to another Slack destination with the approval_invalid status and never posts', async () => {
    const result = await approveWith({ destination: '#other-channel' }, { text: 'status' });
    expect(result.code).toBe('approval_invalid');
    expect(result.status).toBe(PROBLEM_STATUS['approval_invalid']);
    expect(result.sent).toEqual([]);
  });
});

describe('event streams', () => {
  it('declares every streaming route in the tables as server-sent events', () => {
    const streams = workspaceEntries.filter((entry) => entry.route.sse === true);
    expect(streams.length).toBeGreaterThan(0);
    for (const entry of streams) {
      expect(['GET', 'POST'], describeEntry(entry)).toContain(entry.route.method);
    }
  });

  it('answers text/event-stream with id, event and data fields and resumes after Last-Event-ID', async () => {
    const port = await reserveLoopbackPort();
    const { app, eventLog } = await buildRouteHarness(port);
    const controller = new AbortController();
    try {
      eventLog.append(eventRecord('event-1'));
      eventLog.append(eventRecord('event-2'));
      eventLog.append(eventRecord('event-3'));
      await app.listen({ host: '127.0.0.1', port });

      const response = await fetch(`http://127.0.0.1:${port}/api/v2/ws/ws-oss/events`, {
        headers: { ...authHeaders(port, OSS_TOKEN), 'last-event-id': 'event-1' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = response.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();
      let text = '';
      while (reader !== undefined && !text.includes('id: event-3')) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        text += decoder.decode(chunk.value as Uint8Array);
      }
      expect(text).toContain('id: event-2\n');
      expect(text).toContain('event: approval.issued\n');
      expect(text).toContain('data: {');
      expect(text).not.toContain('id: event-1\n');
    } finally {
      controller.abort();
      await app.close();
    }
  });
});

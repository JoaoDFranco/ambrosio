// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { PROJECTS_V2_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const listProjectsRoute = tableRoute(PROJECTS_V2_ROUTES, 'GET', '/projects');
const createProjectRoute = tableRoute(PROJECTS_V2_ROUTES, 'POST', '/projects');
const getProjectRoute = tableRoute(PROJECTS_V2_ROUTES, 'GET', '/projects/{slug}');
const updateProjectRoute = tableRoute(PROJECTS_V2_ROUTES, 'PATCH', '/projects/{slug}');
const archiveProjectRoute = tableRoute(PROJECTS_V2_ROUTES, 'POST', '/projects/{slug}/archive');
const writeHandoffRoute = tableRoute(PROJECTS_V2_ROUTES, 'POST', '/projects/{slug}/handoff');
const readHandoffRoute = tableRoute(PROJECTS_V2_ROUTES, 'GET', '/projects/{slug}/handoff');
const hubRoute = tableRoute(PROJECTS_V2_ROUTES, 'GET', '/projects/{slug}/hub');
const getFocusRoute = tableRoute(PROJECTS_V2_ROUTES, 'GET', '/focus');
const setFocusRoute = tableRoute(PROJECTS_V2_ROUTES, 'PUT', '/focus');
const listStudyTasksRoute = tableRoute(PROJECTS_V2_ROUTES, 'GET', '/projects/{slug}/study/tasks');
const createStudyTaskRoute = tableRoute(PROJECTS_V2_ROUTES, 'POST', '/projects/{slug}/study/tasks');
const compileStudyRoute = tableRoute(PROJECTS_V2_ROUTES, 'POST', '/projects/{slug}/study/compile');

/**
 * Projects and their lifecycle. Repositories are bound by the real path the service resolves.
 * A study project without an explicit provider is created with provider `none`.
 */
export interface ProjectLifecyclePort {
  list: RouteCall<typeof listProjectsRoute>;
  create: RouteCall<typeof createProjectRoute>;
  get: RouteCall<typeof getProjectRoute>;
  update: RouteCall<typeof updateProjectRoute>;
  archive: RouteCall<typeof archiveProjectRoute>;
}

/** Deterministic context resume packet: written from stored state, read without any model call. */
export interface ProjectHandoffPort {
  write: RouteCall<typeof writeHandoffRoute>;
  read: RouteCall<typeof readHandoffRoute>;
}

/** Feature hub: artifact matrix, changelog, cited summary and per-repository recommendations. */
export interface FeatureHubPort {
  get: RouteCall<typeof hubRoute>;
}

/** Focus mode with the work-in-progress warning. */
export interface FocusPort {
  get: RouteCall<typeof getFocusRoute>;
  set: RouteCall<typeof setFocusRoute>;
}

/** Study tasks and the compile step that stages cited proposals. */
export interface StudyProjectPort {
  listTasks: RouteCall<typeof listStudyTasksRoute>;
  createTask: RouteCall<typeof createStudyTaskRoute>;
  compile: RouteCall<typeof compileStudyRoute>;
}

export type ProjectsRouteDeps = {
  readonly projects: ProjectLifecyclePort;
  readonly handoff: ProjectHandoffPort;
  readonly hub: FeatureHubPort;
  readonly focus: FocusPort;
  readonly study: StudyProjectPort;
  /** Monotonic millisecond reading used for the handoff timing header. */
  readonly monotonicMs: () => number;
};

const NO_PROVIDER = 'none';

/** Registers project, handoff, hub, focus and study routes. */
export function registerProjectsRoutes(scope: FastifyInstance, deps: ProjectsRouteDeps): void {
  const { projects, handoff, hub, focus, study, monotonicMs } = deps;

  registerCallRoute(scope, listProjectsRoute, (ctx, input) => projects.list(ctx, input));
  registerCallRoute(
    scope,
    createProjectRoute,
    (ctx, input) => {
      const body = input.body;
      const provider =
        body.template === 'study' && body.ticketProvider === undefined
          ? { ticketProvider: NO_PROVIDER }
          : {};
      return projects.create(ctx, { ...input, body: { ...body, ...provider } });
    },
    { created: true },
  );
  registerCallRoute(scope, getProjectRoute, (ctx, input) => projects.get(ctx, input));
  registerCallRoute(scope, updateProjectRoute, (ctx, input) => projects.update(ctx, input));
  registerCallRoute(scope, archiveProjectRoute, (ctx, input) => projects.archive(ctx, input));

  registerCallRoute(scope, writeHandoffRoute, (ctx, input) => handoff.write(ctx, input), {
    created: true,
  });
  registerTableRoute(scope, readHandoffRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const started = monotonicMs();
    const packet = await handoff.read(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    const elapsed = Math.max(0, monotonicMs() - started);
    void reply.header('server-timing', `handoff;dur=${elapsed.toFixed(1)}`);
    return packet;
  });

  registerCallRoute(scope, hubRoute, (ctx, input) => hub.get(ctx, input));
  registerCallRoute(scope, getFocusRoute, (ctx, input) => focus.get(ctx, input));
  registerCallRoute(scope, setFocusRoute, (ctx, input) => focus.set(ctx, input));

  registerCallRoute(scope, listStudyTasksRoute, (ctx, input) => study.listTasks(ctx, input));
  registerCallRoute(scope, createStudyTaskRoute, (ctx, input) => study.createTask(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, compileStudyRoute, (ctx, input) => study.compile(ctx, input));
}

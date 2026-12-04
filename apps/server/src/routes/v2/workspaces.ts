// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { WorkspaceSupervisor } from '@ambrosio/app-platform';
import { appError, isErr, type AppError, type Result } from '@ambrosio/kernel';
import {
  API_V2_SUPERVISOR_PREFIX,
  RegisterWorkspaceRequest,
  UpdateWorkspaceRequest,
  WORKSPACE_SUPERVISOR_ROUTES,
  WorkspaceListResponse,
  WorkspaceSlugParams,
  WorkspaceSummaryResponse,
  toFastifyPath,
  type WorkspaceRegistryEntry,
} from '@ambrosio/schemas';

import { sendProblem } from '../../http/problem.js';
import { requestState } from '../../http/request-scope.js';
import type { SessionManager } from '../../http/security.js';

type SupervisorPort = Pick<
  WorkspaceSupervisor,
  | 'list'
  | 'get'
  | 'acquire'
  | 'release'
  | 'update'
  | 'setDefault'
  | 'hibernateWorkspace'
  | 'isActive'
  | 'defaultSlug'
>;

export type WorkspaceRoutesDeps = {
  readonly supervisor: SupervisorPort;
  readonly sessionManager: SessionManager;
  /** Number of repositories the workspace has registered, read through its read pool. */
  readonly countRepos: (slug: string) => Promise<Result<number>>;
  /** Verifies that the workspace database carries the schema version this server expects. */
  readonly checkSchemaVersion: (slug: string) => Promise<Result<{ readonly version: string }>>;
  /** Writes a fresh per-workspace session token file and returns the bearer token it holds. */
  readonly provisionSessionToken: (slug: string) => Promise<Result<string>>;
  /** Resolves a filesystem path to its canonical form, following symbolic links. */
  readonly realpath: (path: string) => Promise<Result<string>>;
};

type WorkspaceRecord = WorkspaceRegistryEntry;

type SummaryBody = {
  readonly slug: string;
  readonly displayName: string;
  readonly isDefault: boolean;
  readonly state: 'active' | 'hibernated' | 'archived';
  readonly repoCount: number;
};

function requestIdOf(request: FastifyRequest): string {
  return requestState(request).requestId;
}

function problem(reply: FastifyReply, request: FastifyRequest, error: AppError): FastifyReply {
  sendProblem(reply, error, requestIdOf(request));
  return reply;
}

function route(method: string, path: string): string {
  const found = WORKSPACE_SUPERVISOR_ROUTES.find(
    (entry) => entry.method === method && entry.path === path,
  );
  if (found === undefined) {
    throw new Error(`Unknown supervisor route ${method} ${path}`);
  }
  return toFastifyPath(found.path);
}

/** Registers the supervisor-level workspace registry routes once under the API root. */
export function registerWorkspaceRoutes(app: FastifyInstance, deps: WorkspaceRoutesDeps): void {
  const summarize = async (
    entry: Pick<WorkspaceRegistryEntry, 'slug' | 'displayName' | 'state'>,
    defaultSlug: string | null,
  ): Promise<Result<SummaryBody>> => {
    const repoCount = await deps.countRepos(entry.slug);
    if (isErr(repoCount)) {
      return repoCount;
    }
    const state =
      entry.state === 'archived'
        ? 'archived'
        : deps.supervisor.isActive(entry.slug)
          ? 'active'
          : 'hibernated';
    return {
      ok: true,
      value: {
        slug: entry.slug,
        displayName: entry.displayName,
        isDefault: defaultSlug === entry.slug,
        state,
        repoCount: repoCount.value,
      },
    };
  };

  const currentDefault = async (): Promise<string | null> => {
    const result = await deps.supervisor.defaultSlug();
    return result.ok ? result.value : null;
  };

  const summaryFor = async (slug: string): Promise<Result<SummaryBody>> => {
    const entry = await deps.supervisor.get(slug);
    if (isErr(entry)) {
      return entry;
    }
    return summarize(entry.value, await currentDefault());
  };

  const findRealpathCollision = async (
    candidate: WorkspaceRecord,
  ): Promise<Result<string | null>> => {
    const candidateReal = await deps.realpath(candidate.root);
    if (isErr(candidateReal)) {
      return candidateReal;
    }
    const listed = await deps.supervisor.list();
    if (isErr(listed)) {
      return listed;
    }
    for (const other of listed.value) {
      if (other.slug === candidate.slug) {
        continue;
      }
      const record = await deps.supervisor.get(other.slug);
      if (isErr(record)) {
        return record;
      }
      const otherReal = await deps.realpath(record.value.root);
      if (isErr(otherReal)) {
        return otherReal;
      }
      if (otherReal.value === candidateReal.value) {
        return { ok: true, value: other.slug };
      }
    }
    return { ok: true, value: null };
  };

  void app.register(
    (scope, _options, done) => {
      scope.route({
        method: 'GET',
        url: route('GET', '/workspaces'),
        schema: { response: { 200: WorkspaceListResponse } },
        handler: async (request, reply) => {
          const listed = await deps.supervisor.list();
          if (isErr(listed)) {
            return problem(reply, request, listed.error);
          }
          const items: SummaryBody[] = [];
          for (const entry of listed.value) {
            const repoCount = await deps.countRepos(entry.slug);
            if (isErr(repoCount)) {
              return problem(reply, request, repoCount.error);
            }
            items.push({
              slug: entry.slug,
              displayName: entry.displayName,
              isDefault: entry.isDefault,
              state: entry.state,
              repoCount: repoCount.value,
            });
          }
          return reply.send({ items });
        },
      });

      scope.route({
        method: 'POST',
        url: route('POST', '/workspaces'),
        schema: { body: RegisterWorkspaceRequest, response: { 201: WorkspaceSummaryResponse } },
        handler: async (request, reply) => {
          const { slug } = request.body as RegisterWorkspaceRequest;
          const entry = await deps.supervisor.get(slug);
          if (isErr(entry)) {
            return problem(reply, request, entry.error);
          }
          if (deps.sessionManager.hasWorkspace(slug)) {
            return problem(
              reply,
              request,
              appError('conflict', 'Workspace is already registered', { slug }),
            );
          }
          const collision = await findRealpathCollision(entry.value);
          if (isErr(collision)) {
            return problem(reply, request, collision.error);
          }
          if (collision.value !== null) {
            return problem(
              reply,
              request,
              appError('conflict', 'Workspace root resolves to another registered workspace', {
                slug,
                otherSlug: collision.value,
              }),
            );
          }
          const opened = await deps.supervisor.acquire(slug);
          if (isErr(opened)) {
            return problem(reply, request, opened.error);
          }
          deps.supervisor.release(slug);
          const schema = await deps.checkSchemaVersion(slug);
          if (isErr(schema)) {
            const mismatch = schema.error.code === 'schema_mismatch';
            return problem(
              reply,
              request,
              mismatch
                ? appError(
                    'precondition_failed',
                    'Workspace database schema version does not match this server',
                    { slug },
                  )
                : schema.error,
            );
          }
          const token = await deps.provisionSessionToken(slug);
          if (isErr(token)) {
            return problem(reply, request, token.error);
          }
          deps.sessionManager.registerWorkspace(slug, token.value);
          const summary = await summarize(entry.value, await currentDefault());
          if (isErr(summary)) {
            return problem(reply, request, summary.error);
          }
          return reply.code(201).send(summary.value);
        },
      });

      scope.route({
        method: 'GET',
        url: route('GET', '/workspaces/{slug}'),
        schema: { params: WorkspaceSlugParams, response: { 200: WorkspaceSummaryResponse } },
        handler: async (request, reply) => {
          const { slug } = request.params as { slug: string };
          const summary = await summaryFor(slug);
          if (isErr(summary)) {
            return problem(reply, request, summary.error);
          }
          return reply.send(summary.value);
        },
      });

      scope.route({
        method: 'PATCH',
        url: route('PATCH', '/workspaces/{slug}'),
        schema: {
          params: WorkspaceSlugParams,
          body: UpdateWorkspaceRequest,
          response: { 200: WorkspaceSummaryResponse },
        },
        handler: async (request, reply) => {
          const { slug } = request.params as { slug: string };
          const body = request.body as { displayName?: string; gitEmail?: string };
          const updated = await deps.supervisor.update(slug, {
            ...(body.displayName === undefined ? {} : { displayName: body.displayName }),
            ...(body.gitEmail === undefined ? {} : { gitEmail: body.gitEmail }),
          });
          if (isErr(updated)) {
            return problem(reply, request, updated.error);
          }
          const summary = await summarize(updated.value, await currentDefault());
          if (isErr(summary)) {
            return problem(reply, request, summary.error);
          }
          return reply.send(summary.value);
        },
      });

      scope.route({
        method: 'POST',
        url: route('POST', '/workspaces/{slug}/hibernate'),
        schema: { params: WorkspaceSlugParams, response: { 200: WorkspaceSummaryResponse } },
        handler: async (request, reply) => {
          const { slug } = request.params as { slug: string };
          const hibernated = await deps.supervisor.hibernateWorkspace(slug);
          if (isErr(hibernated)) {
            return problem(reply, request, hibernated.error);
          }
          const summary = await summaryFor(slug);
          if (isErr(summary)) {
            return problem(reply, request, summary.error);
          }
          return reply.send(summary.value);
        },
      });

      scope.route({
        method: 'POST',
        url: route('POST', '/workspaces/{slug}/default'),
        schema: { params: WorkspaceSlugParams, response: { 200: WorkspaceSummaryResponse } },
        handler: async (request, reply) => {
          const { slug } = request.params as { slug: string };
          const moved = await deps.supervisor.setDefault(slug);
          if (isErr(moved)) {
            return problem(reply, request, moved.error);
          }
          const summary = await summaryFor(slug);
          if (isErr(summary)) {
            return problem(reply, request, summary.error);
          }
          return reply.send(summary.value);
        },
      });

      done();
    },
    { prefix: API_V2_SUPERVISOR_PREFIX },
  );
}

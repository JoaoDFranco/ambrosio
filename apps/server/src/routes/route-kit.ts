// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Static, TSchema } from '@sinclair/typebox';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { DEFAULT_PAGE_LIMIT, appError, err, ok, type Result } from '@ambrosio/kernel';
import { toFastifyPath, type ApiRoute } from '@ambrosio/schemas';

import { sendProblem } from '../http/problem.js';
import { requestState } from '../http/request-scope.js';

export type RouteHandlerResult<T> = Promise<Result<T>>;

type FieldOf<R, K extends string> = R extends { readonly [P in K]: infer S extends TSchema }
  ? Static<S>
  : undefined;

/** Request whose params, query and body are typed from the route table entry. */
export type TypedRequest<R extends ApiRoute> = FastifyRequest & {
  readonly params: FieldOf<R, 'params'>;
  readonly query: FieldOf<R, 'query'>;
  readonly body: FieldOf<R, 'body'>;
};

export type TableRouteHandler<R extends ApiRoute> = (
  request: TypedRequest<R>,
  reply: FastifyReply,
) => RouteHandlerResult<unknown>;

/**
 * Looks up one entry of a route table by method and path so a handler is typed from exactly the
 * schemas that entry declares. A missing entry is a programmer error.
 */
export function tableRoute<
  const T extends readonly ApiRoute[],
  M extends T[number]['method'],
  P extends Extract<T[number], { readonly method: M }>['path'],
>(table: T, method: M, path: P): Extract<T[number], { readonly method: M; readonly path: P }> {
  const found = table.find((entry) => entry.method === method && entry.path === path);
  if (found === undefined) {
    throw new Error(`Route ${method} ${path} is not in the route table`);
  }
  return found as Extract<T[number], { readonly method: M; readonly path: P }>;
}

function hasNoProperties(schema: TSchema): boolean {
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  return properties !== undefined && Object.keys(properties).length === 0;
}

function successCodes(route: ApiRoute): readonly number[] {
  return route.method === 'POST' && route.sse !== true ? [200, 201] : [200];
}

/** The workspace-scoped mount adds a `wsSlug` path parameter that strict param schemas must allow. */
function withWorkspaceParam(params: TSchema): TSchema {
  const properties = (params as { properties?: Record<string, unknown> }).properties;
  if (properties === undefined) {
    return params;
  }
  return { ...params, properties: { ...properties, wsSlug: { type: 'string' } } };
}

function fastifySchema(route: ApiRoute, bodySchema: TSchema | undefined): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  if (route.params !== undefined) {
    schema['params'] = withWorkspaceParam(route.params);
  }
  if (route.query !== undefined) {
    schema['querystring'] = route.query;
  }
  if (route.body !== undefined) {
    schema['body'] = bodySchema ?? route.body;
  }
  if (route.response !== undefined && route.sse !== true) {
    const response: Record<number, TSchema> = {};
    for (const code of successCodes(route)) {
      response[code] = route.response;
    }
    schema['response'] = response;
  }
  return schema;
}

/**
 * Registers one route-table entry on a mounted scope. The path, params, query, body and response
 * schemas come from the entry; a failed `Result` is answered as problem+json with the error code
 * unchanged. A handler that already answered (for example by opening a stream) is left alone.
 * `bodySchema` replaces the entry's body schema when a handler maps missing fields to its own
 * error instead of a validation failure.
 */
export function registerTableRoute<R extends ApiRoute>(
  scope: FastifyInstance,
  route: R,
  handler: TableRouteHandler<R>,
  options: { readonly bodySchema?: TSchema } = {},
): void {
  scope.route({
    method: route.method,
    url: toFastifyPath(route.path),
    schema: fastifySchema(route, options.bodySchema),
    preValidation: (request, _reply, done) => {
      if (route.body !== undefined && hasNoProperties(route.body) && request.body === undefined) {
        request.body = {};
      }
      done();
    },
    handler: async (request, reply) => {
      const result = await handler(request as TypedRequest<R>, reply);
      if (reply.sent) {
        return reply;
      }
      if (!result.ok) {
        sendProblem(reply, result.error, requestState(request).requestId);
        return reply;
      }
      if (result.value === null) {
        return reply.code(204).send();
      }
      return reply.send(result.value);
    },
  });
}

/** Validated request parts a service port receives for one route-table entry. */
export type RouteInput<R extends ApiRoute> = {
  readonly params: FieldOf<R, 'params'>;
  readonly query: FieldOf<R, 'query'>;
  readonly body: FieldOf<R, 'body'>;
};

/** Consumer-owned port shaped from one route-table entry: validated input in, response out. */
export type RouteCall<R extends ApiRoute> = (
  ctx: UseCaseContext,
  input: RouteInput<R>,
) => Promise<Result<FieldOf<R, 'response'>>>;

/**
 * Registers a table entry whose handler only builds the use-case context, forwards the validated
 * input to a port and returns the port's result unchanged. `created` answers 201 on success.
 */
export function registerCallRoute<R extends ApiRoute>(
  scope: FastifyInstance,
  route: R,
  call: RouteCall<R>,
  options: { readonly created?: boolean } = {},
): void {
  registerTableRoute(scope, route, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const result = await call(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (result.ok && options.created === true) {
      void reply.code(201);
    }
    return result;
  });
}

/**
 * Throws when an entry of a route table has no registered handler. `prefix` is the mount prefix
 * to prepend when the instance checked is the application root.
 */
export function assertTableCoverage(
  scope: FastifyInstance,
  table: readonly ApiRoute[],
  prefix = '',
): void {
  for (const entry of table) {
    const url = `${prefix}${toFastifyPath(entry.path)}`;
    if (!scope.hasRoute({ method: entry.method, url })) {
      throw new Error(`Route ${entry.method} ${entry.path} is not registered`);
    }
  }
}

/** Builds the use-case context of an authenticated request, failing closed when it is missing. */
export function useCaseContextOf(request: FastifyRequest): Result<UseCaseContext> {
  const context =
    requestState(request).scope?.useCaseContext ?? requestState(request).useCaseContext;
  if (context === undefined) {
    return err(appError('forbidden', 'Request has no workspace context'));
  }
  return ok(context);
}

export type PageParams = { readonly cursor?: string; readonly limit: number };

/** Applies the default page size; the schema already caps the maximum. */
export function pageParams(query: {
  readonly cursor?: string;
  readonly limit?: number;
}): PageParams {
  return {
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    limit: query.limit ?? DEFAULT_PAGE_LIMIT,
  };
}

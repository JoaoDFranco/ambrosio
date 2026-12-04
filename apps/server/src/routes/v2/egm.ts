// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  EGM_ROUTES,
  type EgmCommand,
  type EgmCommandRequest,
  type EgmJobEventType,
  type EgmJobResponse,
} from '@ambrosio/schemas';

import { serveEventStream, type StreamRecord } from '../event-stream.js';
import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const startRoute = tableRoute(EGM_ROUTES, 'POST', '/egm/{command}');
const jobRoute = tableRoute(EGM_ROUTES, 'GET', '/egm/jobs/{id}');
const jobEventsRoute = tableRoute(EGM_ROUTES, 'GET', '/egm/jobs/{id}/events');
const driftRoute = tableRoute(EGM_ROUTES, 'GET', '/egm/drift-report');

type DecisionInput = Extract<EgmCommandRequest, { decisions: unknown }>['decisions'];

/**
 * What a job needs per command. The review input is exactly the spec text and the target
 * files, so the reviewer sees no session history; resolving locks the reviewed spec hash.
 */
export type EgmJobRequest =
  | {
      readonly command: 'bootstrap';
      readonly input: { readonly workItemId: string; readonly repoSlug: string };
    }
  | {
      readonly command: 'brainstorm';
      readonly sessionId: string;
      readonly input: { readonly prompt: string };
    }
  | { readonly command: 'draft'; readonly sessionId: string }
  | {
      readonly command: 'review';
      readonly sessionId: string;
      readonly input: {
        readonly specMarkdown: string;
        readonly targetRepoFiles: readonly string[];
      };
    }
  | {
      readonly command: 'resolve';
      readonly sessionId: string;
      readonly input: { readonly specSha256: string; readonly decisions: DecisionInput };
    };

/**
 * Starts EGM commands as jobs and reports their state. A drafted spec passes the writing
 * standard lint in the service before the job succeeds; the drift report is deterministic.
 */
export interface EgmJobPort {
  start(ctx: UseCaseContext, request: EgmJobRequest): Promise<Result<EgmJobResponse>>;
  get: RouteCall<typeof jobRoute>;
  driftReport: RouteCall<typeof driftRoute>;
}

export type EgmJobEventRecord = {
  readonly id: string;
  readonly type: EgmJobEventType;
  readonly data: unknown;
};

/** Stored and live progress events of one job. */
export interface EgmJobEventSource {
  feed(
    ctx: UseCaseContext,
    jobId: string,
    afterId: string | null,
    limit: number,
  ): Promise<Result<readonly EgmJobEventRecord[]>>;
  subscribe(
    workspaceId: string,
    jobId: string,
    listener: (record: EgmJobEventRecord) => void,
  ): () => void;
}

export type EgmRouteDeps = {
  readonly jobs: EgmJobPort;
  readonly events: EgmJobEventSource;
};

const TERMINAL_JOB_EVENTS: readonly EgmJobEventType[] = ['completed', 'failed'];

function mismatch(command: EgmCommand): Result<EgmJobRequest> {
  return err(appError('validation_failed', `The request body does not match command "${command}"`));
}

function toJobRequest(command: EgmCommand, body: EgmCommandRequest): Result<EgmJobRequest> {
  switch (command) {
    case 'bootstrap':
      return 'workItemId' in body
        ? ok({
            command,
            input: { workItemId: body.workItemId, repoSlug: body.repoSlug },
          })
        : mismatch(command);
    case 'brainstorm':
      return 'prompt' in body
        ? ok({ command, sessionId: body.sessionId, input: { prompt: body.prompt } })
        : mismatch(command);
    case 'draft':
      return 'sessionId' in body && Object.keys(body).length === 1
        ? ok({ command, sessionId: body.sessionId })
        : mismatch(command);
    case 'review':
      return 'specMarkdown' in body
        ? ok({
            command,
            sessionId: body.sessionId,
            input: { specMarkdown: body.specMarkdown, targetRepoFiles: body.targetRepoFiles },
          })
        : mismatch(command);
    case 'resolve':
      return 'decisions' in body
        ? ok({
            command,
            sessionId: body.sessionId,
            input: { specSha256: body.specSha256, decisions: body.decisions },
          })
        : mismatch(command);
    default: {
      const unreachable: never = command;
      return unreachable;
    }
  }
}

/** Registers the EGM command, job, job event stream and drift report routes. */
export function registerEgmRoutes(scope: FastifyInstance, deps: EgmRouteDeps): void {
  const { jobs, events } = deps;

  registerTableRoute(scope, startRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const job = toJobRequest(request.params.command, request.body);
    if (!job.ok) {
      return job;
    }
    const started = await jobs.start(ctx.value, job.value);
    if (started.ok) {
      void reply.code(201);
    }
    return started;
  });

  registerCallRoute(scope, jobRoute, (ctx, input) => jobs.get(ctx, input));

  registerTableRoute(scope, jobEventsRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const context = ctx.value;
    const jobId = request.params.id;
    const toRecord = (record: EgmJobEventRecord): StreamRecord => ({
      id: record.id,
      type: record.type,
      data: record.data,
    });
    return serveEventStream(
      request,
      reply,
      {
        feed: async (afterId, limit) => {
          const fed = await events.feed(context, jobId, afterId, limit);
          return fed.ok ? ok(fed.value.map(toRecord)) : fed;
        },
        subscribe: (listener) =>
          events.subscribe(context.workspaceId, jobId, (record) => {
            listener(toRecord(record));
          }),
      },
      TERMINAL_JOB_EVENTS,
    );
  });

  registerCallRoute(scope, driftRoute, (ctx, input) => jobs.driftReport(ctx, input));
}

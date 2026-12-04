// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { DREAM_ROUTES, type DreamEventType } from '@ambrosio/schemas';

import { openSseStream, parseLastEventId, type SseEvent } from '../../http/sse.js';
import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const startRunRoute = tableRoute(DREAM_ROUTES, 'POST', '/dream/runs');
const listRunsRoute = tableRoute(DREAM_ROUTES, 'GET', '/dream/runs');
const statusRoute = tableRoute(DREAM_ROUTES, 'GET', '/dream/status');
const pauseRoute = tableRoute(DREAM_ROUTES, 'POST', '/dream/pause');
const resumeRoute = tableRoute(DREAM_ROUTES, 'POST', '/dream/resume');
const eventsRoute = tableRoute(DREAM_ROUTES, 'GET', '/dream/events');
const getTimersRoute = tableRoute(DREAM_ROUTES, 'GET', '/dream/timers');
const installTimersRoute = tableRoute(DREAM_ROUTES, 'POST', '/dream/timers');
const removeTimersRoute = tableRoute(DREAM_ROUTES, 'DELETE', '/dream/timers');

/**
 * Dream runs. A disabled toggle answers `toggle_off` and a held lease answers `conflict` with
 * the holder's expiry. These routes never apply proposals.
 */
export interface DreamRunPort {
  start: RouteCall<typeof startRunRoute>;
  list: RouteCall<typeof listRunsRoute>;
  status: RouteCall<typeof statusRoute>;
  pause: RouteCall<typeof pauseRoute>;
  resume: RouteCall<typeof resumeRoute>;
}

/** One Dream progress event with a stable id used for resume. */
export type DreamEventRecord = {
  readonly id: string;
  readonly type: DreamEventType;
  readonly data: unknown;
};

/** Live and replayed Dream events of one workspace. */
export interface DreamEventSource {
  feed(
    ctx: UseCaseContext,
    afterId: string,
    limit: number,
  ): Promise<Result<readonly DreamEventRecord[]>>;
  subscribe(workspaceId: string, listener: (event: DreamEventRecord) => void): () => void;
}

/**
 * Operating-system wake timers. Installing writes unit files outside the workspace, so it needs
 * an approval bound to the rendered units; an unsupported platform answers `unsupported`.
 */
export interface DreamTimerPort {
  get: RouteCall<typeof getTimersRoute>;
  install: RouteCall<typeof installTimersRoute>;
  remove: RouteCall<typeof removeTimersRoute>;
}

export type DreamRouteDeps = {
  readonly runs: DreamRunPort;
  readonly events: DreamEventSource;
  readonly timers: DreamTimerPort;
};

const REPLAY_BATCH = 200;

function toFrame(record: DreamEventRecord): SseEvent {
  return { id: record.id, type: record.type, data: record.data };
}

/** Registers Dream run, status, pause, resume, event stream and wake timer routes. */
export function registerDreamRoutes(scope: FastifyInstance, deps: DreamRouteDeps): void {
  const { runs, events, timers } = deps;

  registerTableRoute(scope, startRunRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const { mode, stage } = request.body;
    if (mode === 'stage' && stage === undefined) {
      return err(appError('validation_failed', 'Mode "stage" needs a stage number'));
    }
    if (mode !== 'stage' && stage !== undefined) {
      return err(appError('validation_failed', 'A stage number is only valid for mode "stage"'));
    }
    const started = await runs.start(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (started.ok) {
      void reply.code(201);
    }
    return started;
  });
  registerCallRoute(scope, listRunsRoute, (ctx, input) => runs.list(ctx, input));
  registerCallRoute(scope, statusRoute, (ctx, input) => runs.status(ctx, input));
  registerCallRoute(scope, pauseRoute, (ctx, input) => runs.pause(ctx, input));
  registerCallRoute(scope, resumeRoute, (ctx, input) => runs.resume(ctx, input));

  registerTableRoute(scope, eventsRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const context = ctx.value;
    const lastEventId = parseLastEventId(request);
    let firstBatch: readonly DreamEventRecord[] = [];
    if (lastEventId !== null) {
      const fed = await events.feed(context, lastEventId, REPLAY_BATCH);
      if (!fed.ok) {
        return fed;
      }
      firstBatch = fed.value;
    }

    async function* replay(afterId: string | null): AsyncGenerator<SseEvent> {
      if (afterId === null) {
        return;
      }
      let batch = firstBatch;
      let lastId = afterId;
      for (;;) {
        for (const record of batch) {
          yield toFrame(record);
          lastId = record.id;
        }
        if (batch.length < REPLAY_BATCH) {
          return;
        }
        const next = await events.feed(context, lastId, REPLAY_BATCH);
        if (!next.ok) {
          return;
        }
        batch = next.value;
      }
    }

    openSseStream(reply, {
      lastEventId,
      replay,
      subscribe: (listener) =>
        events.subscribe(context.workspaceId, (record) => {
          listener(toFrame(record));
        }),
    });
    return ok(undefined);
  });

  registerCallRoute(scope, getTimersRoute, (ctx, input) => timers.get(ctx, input));
  registerCallRoute(scope, installTimersRoute, (ctx, input) => timers.install(ctx, input));
  registerCallRoute(scope, removeTimersRoute, (ctx, input) => timers.remove(ctx, input));
}

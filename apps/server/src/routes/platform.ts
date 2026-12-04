// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { ToggleService } from '@ambrosio/app-packs';
import type {
  ApprovalService,
  EventLogService,
  ModelProfilesSource,
  WorkspaceSupervisor,
} from '@ambrosio/app-platform';
import type { EventRecord } from '@ambrosio/app-platform';
import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, isEventType, ok, type Page, type Result } from '@ambrosio/kernel';
import {
  PLATFORM_ROUTES,
  SETTING_KEYS,
  isLockedToggle,
  type BakeoffResponse,
  type CreateBakeoffRequest,
  type EventEnvelope,
  type SettingsResponse,
  type TogglesResponse,
  type WorkspacesResponse,
} from '@ambrosio/schemas';

import { parseLastEventId, openSseStream, type SseEvent } from '../http/sse.js';
import { pageParams, registerTableRoute, tableRoute, useCaseContextOf } from './route-kit.js';

/** Live and replayed events of one workspace; replay never crosses workspaces. */
export interface EventStreamSource {
  feed(
    ctx: UseCaseContext,
    afterId: string,
    limit: number,
  ): Promise<Result<readonly EventRecord[]>>;
  subscribe(workspaceId: string, listener: (event: EventRecord) => void): () => void;
}

/** Starts a model bakeoff for a job and reports the run that was started. */
export interface BakeoffLauncher {
  start(ctx: UseCaseContext, request: CreateBakeoffRequest): Promise<Result<BakeoffResponse>>;
}

export type PlatformRouteDeps = {
  readonly approvals: Pick<ApprovalService, 'issue' | 'get'>;
  readonly events: Pick<EventLogService, 'audit' | 'query'>;
  readonly eventStream: EventStreamSource;
  readonly toggles: Pick<ToggleService, 'list' | 'get' | 'setValue' | 'validateChange'>;
  readonly workspaces: Pick<WorkspaceSupervisor, 'list'>;
  readonly models: ModelProfilesSource;
  readonly bakeoffs: BakeoffLauncher;
};

const REPLAY_BATCH = 200;

function toEnvelope(record: EventRecord): EventEnvelope {
  return {
    id: record.id,
    type: record.type,
    aggregate: record.aggregate,
    aggregateId: record.aggregateId,
    occurredAt: record.occurredAt,
    actor: record.actor,
    payload: record.payload,
  };
}

function toFrame(record: EventRecord): SseEvent {
  return { id: record.id, type: record.type, data: toEnvelope(record) };
}

function toEnvelopePage(page: Page<EventRecord>): Page<EventEnvelope> {
  return { items: page.items.map(toEnvelope), nextCursor: page.nextCursor };
}

/** Registers events, audit, approvals, toggles, settings, workspaces and model routes. */
export function registerPlatformRoutes(scope: FastifyInstance, deps: PlatformRouteDeps): void {
  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'GET', '/events'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const context = ctx.value;
      const lastEventId = parseLastEventId(request);
      const after = request.query.after;
      let firstBatch: readonly EventRecord[] = [];
      if (lastEventId !== null) {
        const fed = await deps.eventStream.feed(context, lastEventId, REPLAY_BATCH);
        if (!fed.ok) {
          return fed;
        }
        firstBatch = fed.value;
      }

      async function* replay(afterId: string | null): AsyncGenerator<SseEvent> {
        if (afterId === null) {
          if (after === undefined) {
            return;
          }
          let cursor: string | undefined;
          for (;;) {
            const page = await deps.events.query(context, {
              limit: REPLAY_BATCH,
              ...(cursor === undefined ? {} : { cursor }),
            });
            if (!page.ok) {
              return;
            }
            for (const record of page.value.items) {
              if (Date.parse(record.occurredAt) > Date.parse(after)) {
                yield toFrame(record);
              }
            }
            if (page.value.nextCursor === null) {
              return;
            }
            cursor = page.value.nextCursor;
          }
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
          const next = await deps.eventStream.feed(context, lastId, REPLAY_BATCH);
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
          deps.eventStream.subscribe(context.workspaceId, (record) => {
            listener(toFrame(record));
          }),
      });
      return ok(undefined);
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/audit'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const { type, aggregate, aggregateId } = request.query;
    if (type !== undefined && !isEventType(type)) {
      return err(appError('validation_failed', 'Unknown event type'));
    }
    const page = pageParams(request.query);
    const audited = await deps.events.audit(ctx.value, {
      ...page,
      ...(type === undefined ? {} : { types: [type] }),
      ...(aggregate === undefined ? {} : { aggregate }),
      ...(aggregateId === undefined ? {} : { aggregateId }),
    });
    if (!audited.ok) {
      return audited;
    }
    return ok(toEnvelopePage(audited.value));
  });

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'POST', '/approvals'), (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return Promise.resolve(ctx);
    }
    const { action, payload, binding } = request.body;
    void reply.code(201);
    return deps.approvals.issue(ctx.value, {
      action,
      payload,
      ...(binding === undefined ? {} : { binding }),
    });
  });

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/approvals/{id}'), (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return Promise.resolve(ctx);
    }
    return deps.approvals.get(ctx.value, request.params.id);
  });

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/toggles'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const listed = await deps.toggles.list(ctx.value);
    if (!listed.ok) {
      return listed;
    }
    const body: TogglesResponse = {
      items: listed.value.map((entry) => ({
        key: entry.key,
        mode: entry.mode,
        locked: entry.locked || isLockedToggle(entry.key),
        setByLayer: entry.setBy === 'default' ? 'core' : entry.setBy,
      })),
    };
    return ok(body);
  });

  const readSettings = (): SettingsResponse => {
    const values: Record<string, unknown> = {};
    for (const key of SETTING_KEYS) {
      values[key] = deps.toggles.get(key);
    }
    return { values: values };
  };

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/settings'), (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return Promise.resolve(ctx);
    }
    return Promise.resolve(ok(readSettings()));
  });

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'PUT', '/settings'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const entries = Object.entries(request.body.values).filter(
      (entry): entry is [string, unknown] => entry[1] !== undefined,
    );
    for (const [key, value] of entries) {
      const allowed = await deps.toggles.validateChange(ctx.value, key, value);
      if (!allowed.ok) {
        return allowed;
      }
    }
    for (const [key, value] of entries) {
      const written = await deps.toggles.setValue(ctx.value, key, value);
      if (!written.ok) {
        return written;
      }
    }
    return ok(readSettings());
  });

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/workspaces'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const listed = await deps.workspaces.list();
    if (!listed.ok) {
      return listed;
    }
    const body: WorkspacesResponse = {
      items: listed.value.map((entry) => ({ key: entry.slug, name: entry.displayName })),
    };
    return ok(body);
  });

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/models'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const loaded = await deps.models.load(ctx.value);
    if (!loaded.ok) {
      return loaded;
    }
    return ok({ profiles: loaded.value.profiles });
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/models/bakeoffs'),
    (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return Promise.resolve(ctx);
      }
      void reply.code(201);
      return deps.bakeoffs.start(ctx.value, request.body);
    },
  );
}

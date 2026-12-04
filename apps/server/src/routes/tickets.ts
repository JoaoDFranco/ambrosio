// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { TICKETS_ROUTES, TICKETS_V2_ROUTES, type AgentEvent } from '@ambrosio/schemas';

import { openSseStream, type SseEvent } from '../http/sse.js';
import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from './route-kit.js';

const flavoursRoute = tableRoute(TICKETS_ROUTES, 'GET', '/flavours');
const createDraftRoute = tableRoute(TICKETS_ROUTES, 'POST', '/ticket-drafts');
const listDraftsRoute = tableRoute(TICKETS_ROUTES, 'GET', '/ticket-drafts');
const getDraftRoute = tableRoute(TICKETS_ROUTES, 'GET', '/ticket-drafts/{id}');
const interviewRoute = tableRoute(TICKETS_ROUTES, 'POST', '/ticket-drafts/{id}/interview');
const validateRoute = tableRoute(TICKETS_ROUTES, 'POST', '/ticket-drafts/{id}/validate');
const previewRoute = tableRoute(TICKETS_ROUTES, 'GET', '/ticket-drafts/{id}/preview');
const publishRoute = tableRoute(TICKETS_ROUTES, 'POST', '/ticket-drafts/{id}/publish');
const descriptionRoute = tableRoute(TICKETS_ROUTES, 'POST', '/ticket-drafts/{id}/description-update');
const boardsRoute = tableRoute(TICKETS_ROUTES, 'GET', '/tickets/boards');
const iterationsRoute = tableRoute(TICKETS_ROUTES, 'GET', '/tickets/boards/{id}/iterations');
const driftRoute = tableRoute(TICKETS_ROUTES, 'GET', '/ticket-links/{key}/drift');
const providerRoute = tableRoute(TICKETS_V2_ROUTES, 'GET', '/ticket-provider');
const searchRoute = tableRoute(TICKETS_V2_ROUTES, 'GET', '/tickets');
const opsRoute = tableRoute(TICKETS_V2_ROUTES, 'POST', '/tickets/ops');

/**
 * Ticket Studio drafts. Publishing and description updates need an approval bound to the exact
 * payload; the service answers `approval_required`, `approval_invalid`, `approval_used`,
 * `toggle_off`, `unsupported_in_none_mode` and `unknown_outcome`, and the route returns each
 * unchanged without retrying.
 */
export interface TicketStudioPort {
  flavours: RouteCall<typeof flavoursRoute>;
  createDraft: RouteCall<typeof createDraftRoute>;
  listDrafts: RouteCall<typeof listDraftsRoute>;
  getDraft: RouteCall<typeof getDraftRoute>;
  /** Relays writer turns; an unavailable gateway ends the stream with one `unavailable` event. */
  interview(
    ctx: UseCaseContext,
    draftId: string,
    message: string,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent>;
  /** Read-only. */
  validate: RouteCall<typeof validateRoute>;
  /** Read-only. */
  preview: RouteCall<typeof previewRoute>;
  publish: RouteCall<typeof publishRoute>;
  updateDescription: RouteCall<typeof descriptionRoute>;
  drift: RouteCall<typeof driftRoute>;
}

/** Read-only board and iteration lookup through the active provider. */
export interface TicketBoardPort {
  boards: RouteCall<typeof boardsRoute>;
  iterations: RouteCall<typeof iterationsRoute>;
}

/** Active provider description and provider-neutral search and write operations. */
export interface TicketProviderRoutePort {
  describe: RouteCall<typeof providerRoute>;
  search: RouteCall<typeof searchRoute>;
  operate: RouteCall<typeof opsRoute>;
}

export type TicketsRouteDeps = {
  readonly studio: TicketStudioPort;
  readonly boards: TicketBoardPort;
  readonly provider: TicketProviderRoutePort;
};

const emptyReplay: AsyncIterable<SseEvent> = {
  [Symbol.asyncIterator]: () => ({
    next: () => Promise.resolve({ done: true, value: undefined }),
  }),
};

function interviewFrame(event: AgentEvent, sequence: number): SseEvent {
  if (event.type === 'unavailable') {
    return {
      id: String(sequence),
      type: 'error',
      data: { type: 'error', code: 'unavailable', message: event.reason },
    };
  }
  return { id: String(sequence), type: event.type, data: event };
}

/** Registers Ticket Studio, board lookup, provider description and ticket operation routes. */
export function registerTicketsRoutes(scope: FastifyInstance, deps: TicketsRouteDeps): void {
  const { studio, boards, provider } = deps;
  registerCallRoute(scope, flavoursRoute, (ctx, input) => studio.flavours(ctx, input));
  registerCallRoute(scope, createDraftRoute, (ctx, input) => studio.createDraft(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, listDraftsRoute, (ctx, input) => studio.listDrafts(ctx, input));
  registerCallRoute(scope, getDraftRoute, (ctx, input) => studio.getDraft(ctx, input));

  registerTableRoute(scope, interviewRoute, async (request, reply): Promise<Result<undefined>> => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const controller = new AbortController();
    const stream = openSseStream(reply, {
      lastEventId: null,
      replay: () => emptyReplay,
      subscribe: () => () => undefined,
    });
    reply.raw.on('close', () => {
      controller.abort();
    });
    let sequence = 0;
    try {
      for await (const event of studio.interview(
        ctx.value,
        request.params.id,
        request.body.message,
        controller.signal,
      )) {
        sequence += 1;
        stream.write(interviewFrame(event, sequence));
        if (event.type === 'unavailable') {
          break;
        }
      }
    } catch {
      sequence += 1;
      stream.write(
        interviewFrame(
          { type: 'error', code: 'unavailable', message: 'The interview turn could not be completed' },
          sequence,
        ),
      );
    } finally {
      stream.close();
    }
    return ok(undefined);
  });

  registerCallRoute(scope, validateRoute, (ctx, input) => studio.validate(ctx, input));
  registerCallRoute(scope, previewRoute, (ctx, input) => studio.preview(ctx, input));
  registerCallRoute(scope, publishRoute, (ctx, input) => studio.publish(ctx, input));
  registerCallRoute(scope, descriptionRoute, (ctx, input) => studio.updateDescription(ctx, input));
  registerCallRoute(scope, boardsRoute, (ctx, input) => boards.boards(ctx, input));
  registerCallRoute(scope, iterationsRoute, (ctx, input) => boards.iterations(ctx, input));
  registerCallRoute(scope, driftRoute, (ctx, input) => studio.drift(ctx, input));
  registerCallRoute(scope, providerRoute, (ctx, input) => provider.describe(ctx, input));
  registerCallRoute(scope, searchRoute, (ctx, input) => provider.search(ctx, input));
  registerCallRoute(scope, opsRoute, (ctx, input) => provider.operate(ctx, input));
}

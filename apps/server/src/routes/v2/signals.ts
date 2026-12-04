// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { SIGNAL_ROUTES, type SignalActionCard } from '@ambrosio/schemas';

import { openSseStream, parseLastEventId, type SseEvent } from '../../http/sse.js';
import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const listConnectorsRoute = tableRoute(SIGNAL_ROUTES, 'GET', '/signals/connectors');
const putConnectorRoute = tableRoute(SIGNAL_ROUTES, 'PUT', '/signals/connectors/{id}');
const listSignalsRoute = tableRoute(SIGNAL_ROUTES, 'GET', '/signals');
const eventsRoute = tableRoute(SIGNAL_ROUTES, 'GET', '/signals/events');
const getRulesRoute = tableRoute(SIGNAL_ROUTES, 'GET', '/signals/rules');
const putRulesRoute = tableRoute(SIGNAL_ROUTES, 'PUT', '/signals/rules');
const proceedRoute = tableRoute(SIGNAL_ROUTES, 'POST', '/signals/{id}/proceed');
const ignoreRoute = tableRoute(SIGNAL_ROUTES, 'POST', '/signals/{id}/ignore');
const listDlqRoute = tableRoute(SIGNAL_ROUTES, 'GET', '/signals/dlq');
const replayDlqRoute = tableRoute(SIGNAL_ROUTES, 'POST', '/signals/dlq/{id}/replay');

/** Connectors. Credentials are referenced by keychain name; a value never appears in a response. */
export interface SignalConnectorPort {
  list: RouteCall<typeof listConnectorsRoute>;
  put: RouteCall<typeof putConnectorRoute>;
}

/**
 * The signal inbox. Signal text is untrusted data and is returned as data. Choosing a workflow
 * launches it; any external write inside it needs its own approval, and the service's answer
 * (including a missing approval) is returned unchanged.
 */
export interface SignalInboxPort {
  list: RouteCall<typeof listSignalsRoute>;
  proceed: RouteCall<typeof proceedRoute>;
  ignore: RouteCall<typeof ignoreRoute>;
}

/** Priority rules; the daily budget of high-priority questions is enforced by the service. */
export interface SignalRulePort {
  get: RouteCall<typeof getRulesRoute>;
  put: RouteCall<typeof putRulesRoute>;
}

/** Dead letters of the signal consumers; a replay re-queues the original event. */
export interface SignalDlqPort {
  list: RouteCall<typeof listDlqRoute>;
  replay: RouteCall<typeof replayDlqRoute>;
}

/** One action card announced to the stream, with a stable id used for resume. */
export type SignalCardRecord = {
  readonly id: string;
  readonly card: SignalActionCard;
};

/** Live and replayed action cards of one workspace. */
export interface SignalCardSource {
  feed(
    ctx: UseCaseContext,
    afterId: string,
    limit: number,
  ): Promise<Result<readonly SignalCardRecord[]>>;
  subscribe(workspaceId: string, listener: (record: SignalCardRecord) => void): () => void;
}

export type SignalsRouteDeps = {
  readonly connectors: SignalConnectorPort;
  readonly inbox: SignalInboxPort;
  readonly rules: SignalRulePort;
  readonly dlq: SignalDlqPort;
  readonly cards: SignalCardSource;
};

const REPLAY_BATCH = 200;
const CARD_EVENT = 'action_card';

function toFrame(record: SignalCardRecord): SseEvent {
  return { id: record.id, type: CARD_EVENT, data: record.card };
}

/** Registers connector, inbox, event stream, rule and dead-letter routes. */
export function registerSignalsRoutes(scope: FastifyInstance, deps: SignalsRouteDeps): void {
  const { connectors, inbox, rules, dlq, cards } = deps;

  registerCallRoute(scope, listConnectorsRoute, (ctx, input) => connectors.list(ctx, input));
  registerCallRoute(scope, putConnectorRoute, (ctx, input) => connectors.put(ctx, input));
  registerCallRoute(scope, listSignalsRoute, (ctx, input) => inbox.list(ctx, input));

  registerTableRoute(scope, eventsRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const context = ctx.value;
    const lastEventId = parseLastEventId(request);
    let firstBatch: readonly SignalCardRecord[] = [];
    if (lastEventId !== null) {
      const fed = await cards.feed(context, lastEventId, REPLAY_BATCH);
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
        const next = await cards.feed(context, lastId, REPLAY_BATCH);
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
        cards.subscribe(context.workspaceId, (record) => {
          listener(toFrame(record));
        }),
    });
    return ok(undefined);
  });

  registerCallRoute(scope, getRulesRoute, (ctx, input) => rules.get(ctx, input));
  registerCallRoute(scope, putRulesRoute, (ctx, input) => rules.put(ctx, input));
  registerCallRoute(scope, proceedRoute, (ctx, input) => inbox.proceed(ctx, input));
  registerCallRoute(scope, ignoreRoute, (ctx, input) => inbox.ignore(ctx, input));
  registerCallRoute(scope, listDlqRoute, (ctx, input) => dlq.list(ctx, input));
  registerCallRoute(scope, replayDlqRoute, (ctx, input) => dlq.replay(ctx, input));
}

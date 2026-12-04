// SPDX-License-Identifier: Apache-2.0
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ok, type Result } from '@ambrosio/kernel';

import { openSseStream, parseLastEventId, type SseEvent, type SseStream } from '../http/sse.js';

/** One event of a replayable stream with the stable id used for resume. */
export type StreamRecord = {
  readonly id: string;
  readonly type: string;
  readonly data: unknown;
};

/** A stored and live event feed scoped to one stream of one workspace. */
export interface StreamSource {
  /** Events strictly after `afterId`, oldest first; `null` starts at the first event. */
  feed(afterId: string | null, limit: number): Promise<Result<readonly StreamRecord[]>>;
  subscribe(listener: (record: StreamRecord) => void): () => void;
}

const REPLAY_BATCH = 200;

function toFrame(record: StreamRecord): SseEvent {
  return { id: record.id, type: record.type, data: record.data };
}

/**
 * Serves a stream with `Last-Event-ID` resume and heartbeats, then closes it once an event of a
 * terminal type has been written. The first feed runs before the stream opens so an unknown
 * resume id or stream is answered as a problem response.
 */
export async function serveEventStream(
  request: FastifyRequest,
  reply: FastifyReply,
  source: StreamSource,
  terminalTypes: readonly string[],
): Promise<Result<undefined>> {
  const terminal = new Set(terminalTypes);
  const lastEventId = parseLastEventId(request);
  const first = await source.feed(lastEventId, REPLAY_BATCH);
  if (!first.ok) {
    return first;
  }

  const firstBatch = first.value;
  let finished = false;
  let replayEnded: () => void = () => undefined;
  const replayDone = new Promise<void>((resolve) => {
    replayEnded = resolve;
  });

  const closeAfterFlush = (): void => {
    if (finished) {
      return;
    }
    finished = true;
    void replayDone
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(() => {
        stream.close();
      });
  };

  async function* replay(afterId: string | null): AsyncGenerator<SseEvent> {
    try {
      let batch = firstBatch;
      let lastId = afterId;
      for (;;) {
        for (const record of batch) {
          yield toFrame(record);
          lastId = record.id;
          if (terminal.has(record.type)) {
            closeAfterFlush();
            return;
          }
        }
        if (batch.length < REPLAY_BATCH) {
          return;
        }
        const next = await source.feed(lastId, REPLAY_BATCH);
        if (!next.ok) {
          return;
        }
        batch = next.value;
      }
    } finally {
      replayEnded();
    }
  }

  const stream: SseStream = openSseStream(reply, {
    lastEventId,
    replay,
    subscribe: (listener) =>
      source.subscribe((record) => {
        if (finished) {
          return;
        }
        listener(toFrame(record));
        if (terminal.has(record.type)) {
          closeAfterFlush();
        }
      }),
  });
  return ok(undefined);
}

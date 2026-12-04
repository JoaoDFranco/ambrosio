// SPDX-License-Identifier: Apache-2.0
import type { FastifyReply, FastifyRequest } from 'fastify';

export const SSE_HEARTBEAT_MS = 15_000 as const;

export type SseEvent = {
  readonly id: string;
  readonly type: string;
  readonly data: unknown;
};

export type SseStream = {
  write(event: SseEvent): void;
  close(): void;
};

export type OpenSseStreamOptions = {
  readonly lastEventId: string | null;
  readonly replay: (afterId: string | null) => AsyncIterable<SseEvent>;
  readonly subscribe: (listener: (event: SseEvent) => void) => () => void;
  readonly setIntervalFn?: typeof setInterval;
  readonly clearIntervalFn?: typeof clearInterval;
};

function serialiseData(data: unknown): string {
  const json = JSON.stringify(data);
  return json.replace(/\n/g, '\\n');
}

function writeFrame(raw: NodeJS.WritableStream, event: SseEvent): void {
  raw.write(`id: ${event.id}\n`);
  raw.write(`event: ${event.type}\n`);
  raw.write(`data: ${serialiseData(event.data)}\n\n`);
}

/** Reads the Last-Event-ID request header when present. */
export function parseLastEventId(request: FastifyRequest): string | null {
  const header = request.headers['last-event-id'];
  if (header === undefined) {
    return null;
  }
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  return value;
}

/** Opens a server-sent events stream with replay, live subscription and heartbeat comments. */
export function openSseStream(reply: FastifyReply, options: OpenSseStreamOptions): SseStream {
  const setIntervalFn = options.setIntervalFn ?? setInterval;
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval;

  const headers: Record<string, string | number> = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  };
  for (const [key, value] of Object.entries(reply.getHeaders())) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (lower === 'content-type' || lower === 'cache-control' || lower === 'connection') {
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      headers[key] = value;
    }
  }

  reply.hijack();
  reply.raw.writeHead(200, headers);

  let closed = false;
  const sentIds = new Set<string>();
  if (options.lastEventId !== null) {
    sentIds.add(options.lastEventId);
  }
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribeCalled = false;
  let replayComplete = false;
  let overlapDedupe = true;
  const liveBuffer: SseEvent[] = [];

  const safeUnsubscribe = (): void => {
    if (unsubscribeCalled) {
      return;
    }
    unsubscribeCalled = true;
    unsubscribe?.();
    unsubscribe = null;
  };

  const write = (event: SseEvent): void => {
    if (closed) {
      return;
    }
    if (overlapDedupe) {
      if (sentIds.has(event.id)) {
        return;
      }
      sentIds.add(event.id);
    }
    writeFrame(reply.raw, event);
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    if (heartbeat !== null) {
      clearIntervalFn(heartbeat);
      heartbeat = null;
    }
    safeUnsubscribe();
    const raw = reply.raw;
    if (!raw.writableEnded) {
      raw.end();
    }
  };

  reply.raw.on('close', () => {
    close();
  });

  unsubscribe = options.subscribe((event) => {
    if (closed) {
      return;
    }
    if (!replayComplete) {
      liveBuffer.push(event);
      return;
    }
    write(event);
  });

  void (async () => {
    try {
      for await (const event of options.replay(options.lastEventId)) {
        if (closed) {
          break;
        }
        write(event);
      }
      if (closed) {
        return;
      }
      replayComplete = true;
      for (const event of liveBuffer) {
        write(event);
      }
      liveBuffer.length = 0;
      overlapDedupe = false;
      sentIds.clear();
      heartbeat = setIntervalFn(() => {
        if (!closed) {
          reply.raw.write(': heartbeat\n\n');
        }
      }, SSE_HEARTBEAT_MS);
    } catch {
      close();
    }
  })();

  return { write, close };
}

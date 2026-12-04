// SPDX-License-Identifier: Apache-2.0
import { PassThrough } from 'node:stream';

import type { FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { openSseStream, parseLastEventId, SSE_HEARTBEAT_MS, type SseEvent } from './sse.js';

function createMockReply(): {
  reply: FastifyReply;
  raw: PassThrough & { writeHead: ReturnType<typeof vi.fn> };
  headers: Record<string, string | number | string[] | undefined>;
} {
  const raw = Object.assign(new PassThrough(), {
    writeHead: vi.fn(),
  });
  const headers: Record<string, string | number | string[] | undefined> = {
    'x-request-id': 'stream-req',
  };
  const reply = {
    getHeaders: () => headers,
    hijack: vi.fn(),
    raw,
  } as unknown as FastifyReply;
  return { reply, raw, headers };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function readStreamText(raw: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    raw.on('data', (chunk: Buffer | string) => {
      data += chunk.toString();
    });
    raw.on('end', () => resolve(data));
  });
}

describe('parseLastEventId', () => {
  it('reads the Last-Event-ID header', () => {
    const request = {
      headers: { 'last-event-id': 'evt-3' },
    } as unknown as Parameters<typeof parseLastEventId>[0];
    expect(parseLastEventId(request)).toBe('evt-3');
  });
});

describe('openSseStream', () => {
  it('replays events after Last-Event-ID before live events without duplicates', async () => {
    const { reply, raw } = createMockReply();
    let emitLive: ((event: SseEvent) => void) | undefined;
    let resumeReplay: (() => void) | undefined;
    const replayGate = new Promise<void>((resolve) => {
      resumeReplay = resolve;
    });

    async function* replay(
      afterId: string | null,
    ): AsyncIterable<{ id: string; type: string; data: unknown }> {
      await Promise.resolve();
      const events = [
        { id: '1', type: 'a', data: { n: 1 } },
        { id: '2', type: 'a', data: { n: 2 } },
        { id: '3', type: 'a', data: { n: 3 } },
      ];
      for (const event of events) {
        if (afterId !== null && event.id <= afterId) {
          continue;
        }
        yield event;
      }
      await replayGate;
    }

    openSseStream(reply, {
      lastEventId: '2',
      replay,
      subscribe: (listener) => {
        emitLive = listener;
        return () => {};
      },
    });

    await flushMicrotasks();
    emitLive?.({ id: '2', type: 'live', data: { dup: true } });
    emitLive?.({ id: '3', type: 'live', data: { dup: true } });
    emitLive?.({ id: '4', type: 'live', data: { n: 4 } });
    resumeReplay?.();
    await flushMicrotasks();

    const bodyPromise = readStreamText(raw);
    raw.end();
    const body = await bodyPromise;

    expect(body).toContain('id: 3');
    expect(body).not.toContain('"dup":true');
    expect(body).toContain('id: 4');
    expect(body.indexOf('id: 3')).toBeLessThan(body.indexOf('id: 4'));
    expect((body.match(/id: 3/g) ?? []).length).toBe(1);
  });

  it('delivers live events published while replay is still running', async () => {
    const { reply, raw } = createMockReply();
    let emitLive: ((event: SseEvent) => void) | undefined;
    let resumeReplay: (() => void) | undefined;
    const replayGate = new Promise<void>((resolve) => {
      resumeReplay = resolve;
    });

    async function* replay(): AsyncIterable<SseEvent> {
      yield { id: '9', type: 'a', data: { n: 9 } };
      await replayGate;
    }

    openSseStream(reply, {
      lastEventId: null,
      replay,
      subscribe: (listener) => {
        emitLive = listener;
        return () => {};
      },
    });

    await flushMicrotasks();
    emitLive?.({ id: '10', type: 'live', data: { n: 10 } });
    resumeReplay?.();
    await flushMicrotasks();

    const bodyPromise = readStreamText(raw);
    raw.end();
    const body = await bodyPromise;

    expect(body).toContain('id: 9');
    expect(body).toContain('id: 10');
  });

  it('writes a heartbeat comment on the configured interval', async () => {
    vi.useFakeTimers();
    const { reply, raw } = createMockReply();
    const intervals: Array<() => void> = [];
    const setIntervalFn = vi.fn((handler: () => void, ms: number) => {
      expect(ms).toBe(SSE_HEARTBEAT_MS);
      const id = setInterval(handler, ms);
      intervals.push(() => clearInterval(id));
      return id;
    }) as typeof setInterval;

    openSseStream(reply, {
      lastEventId: null,
      replay: async function* empty() {},
      subscribe: () => () => {},
      setIntervalFn,
      clearIntervalFn: clearInterval,
    });

    await vi.advanceTimersByTimeAsync(SSE_HEARTBEAT_MS);
    const chunkBuffer: unknown = raw.read();
    const chunk =
      chunkBuffer === null || chunkBuffer === undefined
        ? ''
        : typeof chunkBuffer === 'string'
          ? chunkBuffer
          : Buffer.from(chunkBuffer as Buffer).toString();
    expect(chunk).toContain(': heartbeat');
    vi.useRealTimers();
    for (const stop of intervals) {
      stop();
    }
  });

  it('clears the heartbeat and unsubscribes exactly once on disconnect', async () => {
    const { reply, raw } = createMockReply();
    let unsubscribeCount = 0;
    const clearIntervalFn = vi.fn();
    const setIntervalFn = vi.fn(() => 99 as unknown as NodeJS.Timeout);

    openSseStream(reply, {
      lastEventId: null,
      replay: async function* empty() {
        await Promise.resolve();
        yield* [];
      },
      subscribe: () => {
        return () => {
          unsubscribeCount += 1;
        };
      },
      setIntervalFn,
      clearIntervalFn,
    });

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (setIntervalFn.mock.calls.length > 0) {
        break;
      }
      await flushMicrotasks();
    }
    raw.emit('close');
    raw.emit('close');
    expect(unsubscribeCount).toBe(1);
    expect(clearIntervalFn).toHaveBeenCalledTimes(1);
  });

  it('ends the response and unsubscribes once when replay fails', async () => {
    const { reply, raw } = createMockReply();
    const endSpy = vi.spyOn(raw, 'end');
    let unsubscribeCount = 0;

    openSseStream(reply, {
      lastEventId: null,
      replay: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<SseEvent>> => {
            await Promise.resolve();
            throw new Error('replay failed');
          },
        }),
      }),
      subscribe: () => {
        return () => {
          unsubscribeCount += 1;
        };
      },
    });

    await flushMicrotasks();
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(raw.writableEnded).toBe(true);
    expect(unsubscribeCount).toBe(1);
  });

  it('ends the response when stream.close() is called', async () => {
    const { reply, raw } = createMockReply();
    const endSpy = vi.spyOn(raw, 'end');

    const stream = openSseStream(reply, {
      lastEventId: null,
      replay: async function* empty(): AsyncIterable<SseEvent> {
        await Promise.resolve();
        yield* [];
      },
      subscribe: () => () => {},
    });

    await flushMicrotasks();
    stream.close();
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(raw.writableEnded).toBe(true);
  });
});

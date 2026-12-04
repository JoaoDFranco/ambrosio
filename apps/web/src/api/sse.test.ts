// SPDX-License-Identifier: Apache-2.0
import { CSRF_HEADER_NAME } from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureCsrf } from './client';
import {
  SSE_BACKOFF_INITIAL_MS,
  SSE_STALL_TIMEOUT_MS,
  createSseParser,
  parseSseFieldLine,
  subscribeSse,
  type SseScheduler,
} from './sse';
import { configureActiveWorkspace } from './workspace';

beforeEach(() => {
  configureActiveWorkspace(() => 'ws-oss-feature');
});

afterEach(() => {
  configureActiveWorkspace(() => undefined);
});

describe('SSE parsing', () => {
  it('parses multi-line data, named events, ids and heartbeat comments', () => {
    const events: Array<{ id?: string; type: string; data: unknown }> = [];
    const errors: unknown[] = [];
    let lastId: string | undefined;

    const parser = createSseParser({
      onEvent: (event) => {
        events.push(event);
      },
      onError: (error) => {
        errors.push(error);
      },
      lastDeliveredId: () => lastId,
      setLastDeliveredId: (id) => {
        lastId = id;
      },
    });

    parser.feed(': heartbeat\nid: 1\nevent: tick\ndata: {"items":[1,\ndata: 2]}\n\n');

    expect(parseSseFieldLine(': ping')).toEqual({ kind: 'comment' });
    expect(events).toEqual([
      {
        id: '1',
        type: 'tick',
        data: { items: [1, 2] },
      },
    ]);
    expect(errors).toHaveLength(0);
  });

  it('drops a duplicate event id after resume', () => {
    const events: unknown[] = [];
    let lastId: string | undefined;
    const parser = createSseParser({
      onEvent: (event) => {
        events.push(event.data);
      },
      onError: () => {},
      lastDeliveredId: () => lastId,
      setLastDeliveredId: (id) => {
        lastId = id;
      },
    });

    parser.feed('id: same\ndata: {"n":1}\n\n');
    parser.feed('id: same\ndata: {"n":2}\n\n');

    expect(events).toEqual([{ n: 1 }]);
  });

  it('reports invalid JSON without closing and still delivers later events', () => {
    const events: unknown[] = [];
    const errors: string[] = [];
    let lastId: string | undefined;
    const parser = createSseParser({
      onEvent: (event) => {
        events.push(event.data);
      },
      onError: (error) => {
        errors.push(error.code);
      },
      lastDeliveredId: () => lastId,
      setLastDeliveredId: (id) => {
        lastId = id;
      },
    });

    parser.feed('id: bad\ndata: not-json\n\nid: good\ndata: {"ok":true}\n\n');

    expect(errors).toEqual(['schema_mismatch']);
    expect(events).toEqual([{ ok: true }]);
    expect(lastId).toBe('good');
  });
});

describe('subscribeSse reconnect and lifecycle', () => {
  it('reconnects with backoff and sends Last-Event-ID with the last received id', async () => {
    const scheduled: Array<{ delay: number; run: () => void }> = [];
    const scheduler: SseScheduler = {
      setTimeout: (handler, delayMs) => {
        scheduled.push({ delay: delayMs, run: handler });
        return setTimeout(() => {}, 0);
      },
      clearTimeout: () => {},
    };

    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      void input;
      callCount += 1;
      if (callCount === 1) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('id: evt-1\ndata: {"n":1}\n\n'));
            controller.close();
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      }
      expect(init?.headers).toBeDefined();
      expect(new Headers(init?.headers).get('Last-Event-ID')).toBe('evt-1');
      const hang = new ReadableStream({
        start() {},
      });
      return Promise.resolve(
        new Response(hang, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    });

    const events: unknown[] = [];
    const subscription = subscribeSse({
      path: '/events',
      fetch: fetchMock,
      scheduler,
      onEvent: (event) => {
        events.push(event.data);
      },
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(events).toEqual([{ n: 1 }]);
    });

    expect(scheduled.some((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS)).toBe(true);
    scheduled.find((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS)?.run();

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    subscription.close();
  });

  it('doubles backoff up to the cap and honours the server retry field', async () => {
    const scheduled: Array<{ delay: number; run: () => void }> = [];
    const scheduler: SseScheduler = {
      setTimeout: (handler, delayMs) => {
        scheduled.push({ delay: delayMs, run: handler });
        return setTimeout(() => {}, 0);
      },
      clearTimeout: () => {},
    };

    const closedStream = (): Response =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );

    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(closedStream()));

    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      scheduler,
      onEvent: () => {},
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(scheduled.length).toBeGreaterThan(0);
    });
    const reconnectDelayAt = (index: number): number | undefined =>
      scheduled.filter((entry) => entry.delay !== SSE_STALL_TIMEOUT_MS)[index]?.delay;

    expect(reconnectDelayAt(0)).toBe(SSE_BACKOFF_INITIAL_MS);

    scheduled.find((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS)?.run();
    await vi.waitFor(() => {
      expect(
        scheduled.filter((entry) => entry.delay !== SSE_STALL_TIMEOUT_MS).length,
      ).toBeGreaterThan(1);
    });
    expect(reconnectDelayAt(1)).toBe(SSE_BACKOFF_INITIAL_MS * 2);

    scheduled.find((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS * 2)?.run();
    await vi.waitFor(() => {
      expect(
        scheduled.filter((entry) => entry.delay !== SSE_STALL_TIMEOUT_MS).length,
      ).toBeGreaterThan(2);
    });
    expect(reconnectDelayAt(2)).toBe(SSE_BACKOFF_INITIAL_MS * 4);

    scheduled.length = 0;
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('retry: 0\nid: 1\ndata: {}\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    fetchMock.mockImplementation(() => Promise.resolve(closedStream()));

    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      scheduler,
      onEvent: () => {},
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(scheduled.some((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS)).toBe(true);
    });
  });

  it('reconnects after a stall timeout on GET streams', async () => {
    vi.useFakeTimers();
    const scheduled: Array<{ delay: number; run: () => void }> = [];
    const scheduler: SseScheduler = {
      setTimeout: (handler, delayMs) => {
        scheduled.push({ delay: delayMs, run: handler });
        return setTimeout(handler, delayMs);
      },
      clearTimeout: (handle) => {
        clearTimeout(handle);
      },
    };

    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start() {},
          }),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        ),
      ),
    );

    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      scheduler,
      onEvent: () => {},
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(SSE_STALL_TIMEOUT_MS);

    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    });

    vi.useRealTimers();
  });

  it('reconnects on 5xx without calling onError', async () => {
    const scheduled: Array<{ delay: number; run: () => void }> = [];
    const scheduler: SseScheduler = {
      setTimeout: (handler, delayMs) => {
        scheduled.push({ delay: delayMs, run: handler });
        return setTimeout(() => {}, 0);
      },
      clearTimeout: () => {},
    };

    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start() {},
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    });

    const errors: unknown[] = [];
    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      scheduler,
      onEvent: () => {},
      onError: (error) => {
        errors.push(error);
      },
    });

    await vi.waitFor(() => {
      expect(scheduled.some((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS)).toBe(true);
    });
    expect(errors).toHaveLength(0);
    scheduled.find((entry) => entry.delay === SSE_BACKOFF_INITIAL_MS)?.run();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('stops without retry on 401 and 403', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));

    const errors: number[] = [];
    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      onEvent: () => {},
      onError: (error) => {
        errors.push(error.status);
      },
    });

    await vi.waitFor(() => {
      expect(errors).toEqual([401]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      onEvent: () => {},
      onError: (error) => {
        errors.push(error.status);
      },
    });

    await vi.waitFor(() => {
      expect(errors).toEqual([401, 403]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not re-send POST streams after the connection ends', async () => {
    const postFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              c.close();
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        ),
      ),
    );

    configureCsrf(() => 'token');
    subscribeSse({
      path: '/chats/id/turns',
      method: 'POST',
      fetch: postFetch,
      onEvent: () => {},
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(postFetch).toHaveBeenCalledTimes(1);
    });

    await vi.waitFor(() => {
      expect(postFetch).toHaveBeenCalledTimes(1);
    });
  });

  it('sends the CSRF header on POST streams and fails closed without a token', async () => {
    configureCsrf(() => 'stream-token');
    const okFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              c.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );

    subscribeSse({
      path: '/chats/id/turns',
      method: 'POST',
      fetch: okFetch,
      onEvent: () => {},
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(okFetch).toHaveBeenCalledTimes(1);
    });
    const headers = new Headers(okFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get(CSRF_HEADER_NAME)).toBe('stream-token');

    configureCsrf(() => undefined);
    const errors: string[] = [];
    const blockedFetch = vi.fn();
    subscribeSse({
      path: '/chats/id/turns',
      method: 'POST',
      fetch: blockedFetch,
      onEvent: () => {},
      onError: (error) => {
        errors.push(error.code);
      },
    });

    await vi.waitFor(() => {
      expect(errors).toEqual(['forbidden']);
    });
    expect(blockedFetch).not.toHaveBeenCalled();
  });

  it('close() stops callbacks when invoked from onEvent mid-chunk', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'id: 1\ndata: {"n":1}\n\nid: 2\ndata: {"n":2}\n\nid: 3\ndata: {"n":3}\n\n',
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );

    const events: number[] = [];
    const holder: { subscription?: { close(): void } } = {};
    holder.subscription = subscribeSse({
      path: '/events',
      fetch: fetchMock,
      onEvent: (event) => {
        events.push((event.data as { n: number }).n);
        if (events.length === 1) {
          holder.subscription?.close();
        }
      },
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(events).toEqual([1]);
    });
  });
});

describe('subscribeSse workspace scoping', () => {
  it('resolves the stream path under the active workspace', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    );

    const subscription = subscribeSse({
      path: '/events',
      fetch: fetchMock,
      onEvent: () => {},
      onError: () => {},
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v2/ws/ws-oss-feature/events');
    subscription.close();
  });

  it('refuses absolute api paths without opening a stream', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const errors: string[] = [];

    subscribeSse({
      path: '/api/v2/ws/ws-oss/events',
      fetch: fetchMock,
      onEvent: () => {},
      onError: (error) => {
        errors.push(error.code);
      },
    });

    await vi.waitFor(() => {
      expect(errors).toEqual(['validation_failed']);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports workspace_required and sends nothing when no workspace is active', async () => {
    configureActiveWorkspace(() => undefined);
    const fetchMock = vi.fn<typeof fetch>();
    const errors: string[] = [];

    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      onEvent: () => {},
      onError: (error) => {
        errors.push(error.code);
      },
    });

    await vi.waitFor(() => {
      expect(errors).toEqual(['workspace_required']);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes the stream without reconnecting when the active workspace changes', async () => {
    const scheduled: Array<() => void> = [];
    const scheduler: SseScheduler = {
      setTimeout: (handler) => {
        scheduled.push(handler);
        return setTimeout(() => {}, 0);
      },
      clearTimeout: () => {},
    };
    let aborted = false;
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return Promise.resolve(
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    });

    subscribeSse({
      path: '/events',
      fetch: fetchMock,
      scheduler,
      onEvent: () => {},
      onError: () => {},
    });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    configureActiveWorkspace(() => 'ws-oss-study');

    expect(aborted).toBe(true);
    for (const run of scheduled) {
      run();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

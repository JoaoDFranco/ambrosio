// SPDX-License-Identifier: Apache-2.0
/** Resumable SSE subscriptions over fetch with Last-Event-ID resume and backoff. */

import { CSRF_HEADER_NAME } from '@ambrosio/schemas';

import { getConfiguredCsrfToken, resolveApiPath } from './client';
import { toApiError, type ApiError } from './errors';
import { getActiveWorkspaceSlug, onActiveWorkspaceChange } from './workspace';

// Delay before the first reconnect attempt after a dropped stream.
export const SSE_BACKOFF_INITIAL_MS = 1_000 as const;
// Upper bound on exponential reconnect backoff.
export const SSE_BACKOFF_MAX_MS = 30_000 as const;
// Treat the stream as stalled when no bytes arrive within this window (above the server heartbeat).
export const SSE_STALL_TIMEOUT_MS = 45_000 as const;

export type SseEvent<T = unknown> = {
  readonly id?: string;
  readonly type: string;
  readonly data: T;
};

export type SseSubscription = {
  close(): void;
};

export type SseScheduler = {
  setTimeout(handler: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
};

export type SseOptions<T = unknown> = {
  readonly path: string;
  readonly method?: 'GET' | 'POST';
  readonly body?: Readonly<Record<string, unknown>>;
  readonly getCsrfToken?: () => string | null | undefined;
  readonly onEvent: (event: SseEvent<T>) => void;
  readonly onError: (error: ApiError) => void;
  readonly fetch?: typeof fetch;
  readonly scheduler?: SseScheduler;
};

type ParsedSseField =
  | { readonly kind: 'id'; readonly value: string }
  | { readonly kind: 'event'; readonly value: string }
  | { readonly kind: 'data'; readonly value: string }
  | { readonly kind: 'retry'; readonly value: number }
  | { readonly kind: 'comment' };

/** Parses one line of the SSE wire format into a field descriptor. */
export function parseSseFieldLine(line: string): ParsedSseField | undefined {
  if (line.startsWith(':')) {
    return { kind: 'comment' };
  }
  const colon = line.indexOf(':');
  if (colon === -1) {
    return undefined;
  }
  const field = line.slice(0, colon);
  let value = line.slice(colon + 1);
  if (value.startsWith(' ')) {
    value = value.slice(1);
  }
  if (field === 'id') {
    return { kind: 'id', value };
  }
  if (field === 'event') {
    return { kind: 'event', value };
  }
  if (field === 'data') {
    return { kind: 'data', value };
  }
  if (field === 'retry') {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isNaN(parsed)) {
      return { kind: 'retry', value: parsed };
    }
  }
  return undefined;
}

type SseParserHandlers<T> = {
  readonly onEvent: (event: SseEvent<T>) => void;
  readonly onError: (error: ApiError) => void;
  readonly onRetryMs?: (retryMs: number) => void;
  readonly lastDeliveredId: () => string | undefined;
  readonly setLastDeliveredId: (id: string) => void;
};

/** Incrementally parses SSE chunks and dispatches JSON event payloads. */
export function createSseParser<T>(handlers: SseParserHandlers<T>): {
  feed(chunk: string): void;
  flush(): void;
} {
  let buffer = '';
  let eventId: string | undefined;
  let eventType = 'message';
  const dataLines: string[] = [];

  const dispatch = (): void => {
    if (dataLines.length === 0 && eventId === undefined) {
      eventId = undefined;
      eventType = 'message';
      return;
    }

    const id = eventId;
    const lastId = handlers.lastDeliveredId();
    if (id !== undefined && lastId !== undefined && id === lastId) {
      dataLines.length = 0;
      eventId = undefined;
      eventType = 'message';
      return;
    }

    const rawData = dataLines.join('\n');
    const type = eventType;
    dataLines.length = 0;
    eventId = undefined;
    eventType = 'message';

    if (rawData.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData) as unknown;
    } catch {
      if (id !== undefined) {
        handlers.setLastDeliveredId(id);
      }
      handlers.onError({
        status: 0,
        code: 'schema_mismatch',
        title: 'SSE payload was not valid JSON',
        detail: 'Event data must be JSON.',
      });
      return;
    }

    if (id !== undefined) {
      handlers.setLastDeliveredId(id);
    }

    handlers.onEvent({
      id,
      type,
      data: parsed as T,
    });
  };

  const feed = (chunk: string): void => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.length === 0) {
        dispatch();
      } else {
        const field = parseSseFieldLine(line);
        if (field?.kind === 'comment') {
          // heartbeat
        } else if (field?.kind === 'id') {
          eventId = field.value;
        } else if (field?.kind === 'event') {
          eventType = field.value;
        } else if (field?.kind === 'data') {
          dataLines.push(field.value);
        } else if (field?.kind === 'retry' && handlers.onRetryMs !== undefined) {
          handlers.onRetryMs(field.value);
        }
      }
      newline = buffer.indexOf('\n');
    }
  };

  const flush = (): void => {
    if (buffer.length > 0) {
      feed('\n');
      buffer = '';
    }
  };

  return { feed, flush };
}

function clampBackoffMs(delayMs: number): number {
  return Math.min(Math.max(delayMs, SSE_BACKOFF_INITIAL_MS), SSE_BACKOFF_MAX_MS);
}

/** Opens an SSE stream via fetch, reconnecting GET streams with exponential backoff. */
export function subscribeSse<T = unknown>(options: SseOptions<T>): SseSubscription {
  const fetchFn = options.fetch ?? fetch;
  const scheduler: SseScheduler = options.scheduler ?? {
    setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
    clearTimeout: (handle) => clearTimeout(handle),
  };
  const method = options.method ?? 'GET';
  const readCsrfToken = options.getCsrfToken ?? getConfiguredCsrfToken;
  let closed = false;
  let lastDeliveredId: string | undefined;
  let backoffMs: number = SSE_BACKOFF_INITIAL_MS;
  let serverRetryMs: number | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let abortController: AbortController | undefined;
  const streamSlug = getActiveWorkspaceSlug();

  const clearTimers = (): void => {
    if (reconnectTimer !== undefined) {
      scheduler.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (stallTimer !== undefined) {
      scheduler.clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };

  const emitError = (error: ApiError): void => {
    if (closed) {
      return;
    }
    options.onError(error);
  };

  const emitEvent = (event: SseEvent<T>): void => {
    if (closed) {
      return;
    }
    resetStallTimer();
    backoffMs = SSE_BACKOFF_INITIAL_MS;
    options.onEvent(event);
  };

  const resetStallTimer = (): void => {
    if (stallTimer !== undefined) {
      scheduler.clearTimeout(stallTimer);
    }
    if (closed || method !== 'GET') {
      return;
    }
    stallTimer = scheduler.setTimeout(() => {
      if (!closed && method === 'GET') {
        void startStream();
      }
    }, SSE_STALL_TIMEOUT_MS);
  };

  const scheduleReconnect = (): void => {
    if (closed || method !== 'GET') {
      return;
    }
    const delay = clampBackoffMs(serverRetryMs ?? backoffMs);
    backoffMs = Math.min(backoffMs * 2, SSE_BACKOFF_MAX_MS);
    reconnectTimer = scheduler.setTimeout(() => {
      reconnectTimer = undefined;
      void startStream();
    }, delay);
  };

  const startStream = async (): Promise<void> => {
    if (closed) {
      return;
    }
    clearTimers();
    abortController?.abort();
    abortController = new AbortController();

    if (streamSlug === undefined) {
      emitError({
        status: 0,
        code: 'workspace_required',
        title: 'No active workspace',
        detail: 'Open a workspace before subscribing to a stream.',
      });
      return;
    }
    if (getActiveWorkspaceSlug() !== streamSlug) {
      closeStream();
      return;
    }

    const pathResult = resolveApiPath(options.path, streamSlug);
    if (!pathResult.ok) {
      emitError(pathResult.error);
      return;
    }

    const headers = new Headers({
      Accept: 'text/event-stream',
    });
    if (lastDeliveredId !== undefined) {
      headers.set('Last-Event-ID', lastDeliveredId);
    }

    let body: string | undefined;
    if (method === 'POST') {
      const token = readCsrfToken();
      if (token === undefined || token === null || token.length === 0) {
        emitError({
          status: 403,
          code: 'forbidden',
          title: 'CSRF token missing',
          detail: 'POST SSE streams require a CSRF token.',
        });
        return;
      }
      headers.set(CSRF_HEADER_NAME, token);
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(options.body ?? {});
    }

    try {
      const response = await fetchFn(pathResult.value, {
        method,
        credentials: 'same-origin',
        headers,
        body,
        signal: abortController.signal,
      });

      if (closed) {
        return;
      }

      if (response.status === 401 || response.status === 403) {
        emitError({
          status: response.status,
          code: 'forbidden',
          title: 'Stream forbidden',
          detail: 'The event stream was rejected.',
          sessionExpired: response.status === 401,
        });
        return;
      }

      if (!response.ok) {
        if (response.status >= 500 && method === 'GET') {
          scheduleReconnect();
          return;
        }
        emitError({
          status: response.status,
          code: 'external_failed',
          title: 'Stream failed',
          detail: `Unexpected status ${response.status}.`,
        });
        return;
      }

      resetStallTimer();

      const reader = response.body?.getReader();
      if (reader === undefined) {
        emitError({
          status: 0,
          code: 'external_failed',
          title: 'Stream failed',
          detail: 'Response had no body.',
        });
        if (method === 'GET') {
          scheduleReconnect();
        }
        return;
      }

      const decoder = new TextDecoder();
      const parser = createSseParser<T>({
        onEvent: (event) => {
          emitEvent(event);
        },
        onError: (error) => {
          if (closed) {
            return;
          }
          resetStallTimer();
          emitError(error);
        },
        onRetryMs: (retryMs) => {
          serverRetryMs = retryMs;
        },
        lastDeliveredId: () => lastDeliveredId,
        setLastDeliveredId: (id) => {
          lastDeliveredId = id;
        },
      });

      while (!closed) {
        const { done, value } = await reader.read();
        if (closed) {
          break;
        }
        if (done) {
          break;
        }
        resetStallTimer();
        parser.feed(decoder.decode(value, { stream: true }));
      }

      if (!closed) {
        parser.flush();
      }

      if (!closed && method === 'GET') {
        scheduleReconnect();
      }
    } catch (cause) {
      if (closed) {
        return;
      }
      const error = toApiError(cause);
      if (error.code !== 'cancelled') {
        emitError(error);
      }
      if (method === 'GET' && error.code !== 'cancelled') {
        scheduleReconnect();
      }
    }
  };

  const stopWatchingWorkspace = onActiveWorkspaceChange(() => {
    if (getActiveWorkspaceSlug() !== streamSlug) {
      closeStream();
    }
  });

  function closeStream(): void {
    closed = true;
    stopWatchingWorkspace();
    clearTimers();
    abortController?.abort();
    abortController = undefined;
  }

  void startStream();

  return { close: closeStream };
}

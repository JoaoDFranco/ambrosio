// SPDX-License-Identifier: Apache-2.0
// Live events of a workspace, read by polling its event log. The log is the single source of
// truth: a subscriber starts at the newest event and receives everything appended after it, so a
// listener never sees an event twice and never an event of another workspace.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { EventRecord } from '@ambrosio/app-platform';
import type { Result } from '@ambrosio/kernel';

import type { WorkspaceLookup } from './per-workspace.js';
import type { EventStreamSource } from './platform.js';

export const EVENT_POLL_INTERVAL_MS = 1_000;

const POLL_BATCH = 100;

export type PollingTimers = {
  setTimeout(task: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

const systemTimers: PollingTimers = {
  setTimeout: (task, delayMs) => setTimeout(task, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export class PollingEventSource implements EventStreamSource {
  readonly #workspaces: WorkspaceLookup;
  readonly #timers: PollingTimers;
  readonly #intervalMs: number;

  constructor(
    workspaces: WorkspaceLookup,
    options: { readonly timers?: PollingTimers; readonly intervalMs?: number } = {},
  ) {
    this.#workspaces = workspaces;
    this.#timers = options.timers ?? systemTimers;
    this.#intervalMs = options.intervalMs ?? EVENT_POLL_INTERVAL_MS;
  }

  async feed(
    ctx: UseCaseContext,
    afterId: string,
    limit: number,
  ): Promise<Result<readonly EventRecord[]>> {
    const workspace = await this.#workspaces.forWorkspace(ctx.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    return workspace.value.services.events.feed(afterId, limit);
  }

  subscribe(workspaceId: string, listener: (event: EventRecord) => void): () => void {
    let stopped = false;
    let started = false;
    let cursor: string | null = null;
    let timer: unknown;

    const poll = async (): Promise<void> => {
      const workspace = await this.#workspaces.forWorkspace(workspaceId);
      if (stopped) {
        return;
      }
      if (workspace.ok) {
        const { services } = workspace.value;
        if (!started) {
          cursor = await services.eventHead();
          started = true;
        } else {
          const batch = await services.eventsAfter(cursor, POLL_BATCH);
          if (batch.ok) {
            for (const event of batch.value) {
              if (stopped) {
                return;
              }
              listener(event);
              cursor = event.id;
            }
          }
        }
      }
      if (!stopped) {
        timer = this.#timers.setTimeout(() => void poll(), this.#intervalMs);
      }
    };

    timer = this.#timers.setTimeout(() => void poll(), 0);
    return () => {
      stopped = true;
      this.#timers.clearTimeout(timer);
    };
  }
}

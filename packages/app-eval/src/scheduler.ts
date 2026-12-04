// SPDX-License-Identifier: Apache-2.0
// Timers behind the injected scheduler port: call timeouts and the lease heartbeat.

import { appError, err, type Result } from '@ambrosio/kernel';

import type { ScheduledTask, Scheduler } from './ports/eval';

/** The process timer; tests inject a manual scheduler instead. */
export const systemScheduler: Scheduler = {
  after(delayMs: number, task: () => void): ScheduledTask {
    const handle = setTimeout(task, delayMs);
    return {
      cancel(): void {
        clearTimeout(handle);
      },
    };
  },
};

/**
 * Races one call against a timeout. A call that does not settle in time counts as a failed call
 * (`timeout`); its late result is discarded. Without a timeout the call runs unbounded.
 */
export function withCallTimeout<T>(
  scheduler: Scheduler,
  timeoutMs: number | undefined,
  label: string,
  call: () => Promise<Result<T>>,
): Promise<Result<T>> {
  if (timeoutMs === undefined) {
    return call();
  }
  return new Promise<Result<T>>((resolve, reject) => {
    let settled = false;
    const timer = scheduler.after(timeoutMs, () => {
      if (!settled) {
        settled = true;
        resolve(err(appError('timeout', `${label} did not finish in ${timeoutMs} ms`, { label })));
      }
    });
    call().then(
      (result) => {
        if (!settled) {
          settled = true;
          timer.cancel();
          resolve(result);
        }
      },
      (error: unknown) => {
        if (!settled) {
          settled = true;
          timer.cancel();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    );
  });
}

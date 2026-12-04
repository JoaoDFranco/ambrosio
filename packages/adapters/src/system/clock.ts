// SPDX-License-Identifier: Apache-2.0
import type { Clock } from '@ambrosio/kernel';

/** Production wall-clock; the only adapter that reads real time. */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

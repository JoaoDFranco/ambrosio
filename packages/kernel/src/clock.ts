// SPDX-License-Identifier: Apache-2.0
// Injectable wall-clock port.

/** Injectable source of "now" for deterministic domain code. */
export interface Clock {
  now(): Date;
}

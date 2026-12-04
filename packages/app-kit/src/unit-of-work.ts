// SPDX-License-Identifier: Apache-2.0
import type { Tx } from './tx';

/** Runs callbacks inside a transactional boundary. */
export interface UnitOfWork {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

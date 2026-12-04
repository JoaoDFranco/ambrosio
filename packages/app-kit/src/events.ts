// SPDX-License-Identifier: Apache-2.0
import type { DomainEvent } from '@ambrosio/kernel';

import type { Tx } from './tx';

/** Persists domain events in the same transaction as other writes. */
export interface EventSink {
  append(tx: Tx, events: readonly DomainEvent[]): Promise<void>;
}

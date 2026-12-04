// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { DomainEvent } from '@ambrosio/kernel';

import type { EventSink } from './events';
import type { Tx } from './tx';

describe('EventSink', () => {
  it('appends domain events within a transaction', () => {
    expectTypeOf<EventSink>().toEqualTypeOf<{
      append(tx: Tx, events: readonly DomainEvent[]): Promise<void>;
    }>();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { Tx } from './tx';
import type { UnitOfWork } from './unit-of-work';

describe('UnitOfWork', () => {
  it('exposes run and read callbacks with Tx', () => {
    expectTypeOf<UnitOfWork>().toEqualTypeOf<{
      run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
      read<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
    }>();
  });
});

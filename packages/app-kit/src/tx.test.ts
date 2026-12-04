// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { Tx } from './tx';

describe('Tx', () => {
  it('is branded as an opaque transaction handle', () => {
    expectTypeOf<Tx>().toEqualTypeOf<{ readonly __brand: 'Tx' }>();
  });
});

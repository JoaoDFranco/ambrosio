// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { Clock } from './clock';

describe('clock types', () => {
  it('Clock exposes the expected port shape', () => {
    expectTypeOf<Clock>().toEqualTypeOf<{ now(): Date }>();
  });
});

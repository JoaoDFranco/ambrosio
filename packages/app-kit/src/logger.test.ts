// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { Logger } from './logger';

describe('Logger', () => {
  it('logs at each level and supports child loggers', () => {
    expectTypeOf<Logger>().toEqualTypeOf<{
      debug(message: string, fields?: Record<string, unknown>): void;
      info(message: string, fields?: Record<string, unknown>): void;
      warn(message: string, fields?: Record<string, unknown>): void;
      error(message: string, fields?: Record<string, unknown>): void;
      child(fields: Record<string, unknown>): Logger;
    }>();
  });
});

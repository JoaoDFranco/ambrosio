// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { UseCaseContext } from './context';

describe('UseCaseContext', () => {
  it('carries actor, workspace, and request identifiers', () => {
    expectTypeOf<UseCaseContext>().toEqualTypeOf<{
      readonly actor: string;
      readonly workspaceId: string;
      readonly requestId: string;
    }>();
  });
});

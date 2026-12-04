// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { Result } from '@ambrosio/kernel';
import type { Iso8601 } from '@ambrosio/kernel';
import type { ApprovalAction } from '@ambrosio/schemas';

import type { ApprovalConsumeRequest, ApprovalGate, ApprovalReceipt } from './approvals';
import type { Tx } from './tx';

describe('ApprovalGate', () => {
  it('consumes approvals within a transaction', () => {
    expectTypeOf<ApprovalGate>().toEqualTypeOf<{
      consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>>;
    }>();
    expectTypeOf<ApprovalConsumeRequest>().toEqualTypeOf<{
      readonly approvalId: string | undefined;
      readonly action: ApprovalAction;
      readonly payload: unknown;
      readonly binding?: {
        readonly destination?: string;
        readonly headSha?: string;
      };
    }>();
    expectTypeOf<ApprovalReceipt>().toEqualTypeOf<{
      readonly approvalId: string;
      readonly payloadHash: string;
      readonly consumedAt: Iso8601;
    }>();
  });
});

// SPDX-License-Identifier: Apache-2.0
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { ApprovalAction } from '@ambrosio/schemas';
import { APPROVAL_TTL_MINUTES } from '@ambrosio/schemas';

import type { Tx } from './tx';

/**
 * Consumes a single-use approval token bound to the payload hash before an external write.
 *
 * Expected failure codes: `approval_required`, `approval_invalid`, `approval_used`, and
 * `stale`. Issued approvals expire after {@link APPROVAL_TTL_MINUTES} minutes.
 */
export interface ApprovalGate {
  consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>>;
}

export interface ApprovalConsumeRequest {
  readonly approvalId: string | undefined;
  readonly action: ApprovalAction;
  readonly payload: unknown;
  readonly binding?: {
    readonly destination?: string;
    readonly headSha?: string;
  };
}

export interface ApprovalReceipt {
  readonly approvalId: string;
  readonly payloadHash: string;
  readonly consumedAt: Iso8601;
}

export { APPROVAL_TTL_MINUTES };

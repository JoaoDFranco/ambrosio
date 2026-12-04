// SPDX-License-Identifier: Apache-2.0
// The offline fakes accept a write only when it carries a consumed approval receipt of the right
// shape, so a code path that skips the approval service fails in dev mode exactly as it would
// against the real system.

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

const PAYLOAD_HASH = /^sha256:[0-9a-f]{64}$/;

export function requireReceipt(receipt: ApprovalReceipt | null | undefined): Result<void> {
  if (
    receipt === null ||
    receipt === undefined ||
    receipt.approvalId.length === 0 ||
    !PAYLOAD_HASH.test(receipt.payloadHash) ||
    receipt.consumedAt.length === 0
  ) {
    return err(appError('approval_invalid', 'A write needs a consumed approval receipt'));
  }
  return ok(undefined);
}

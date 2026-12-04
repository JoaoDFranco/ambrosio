// SPDX-License-Identifier: Apache-2.0
// Approval persistence port for platform external-write tokens.

import type { Tx } from '@ambrosio/app-kit';
import type { Iso8601 } from '@ambrosio/kernel';
import type { ApprovalAction, ApprovalBinding, ApprovalStatus } from '@ambrosio/schemas';

export interface ApprovalPreview {
  readonly payload: unknown;
  readonly rendered?: unknown;
}

export interface PersistedApprovalToken {
  readonly id: string;
  readonly action: ApprovalAction;
  readonly payloadHash: string;
  readonly binding: ApprovalBinding;
  readonly status: ApprovalStatus;
  readonly issuedAt: Iso8601;
  readonly expiresAt: Iso8601;
  readonly consumedAt: Iso8601 | null;
}

export interface ApprovalRecord {
  readonly token: PersistedApprovalToken;
  readonly preview: ApprovalPreview;
}

export interface ApprovalRepository {
  insert(tx: Tx, token: PersistedApprovalToken, preview: ApprovalPreview): Promise<void>;
  findById(tx: Tx, id: string): Promise<ApprovalRecord | null>;
  findForUpdate(tx: Tx, id: string): Promise<ApprovalRecord | null>;
  markConsumed(tx: Tx, id: string, consumedAt: Iso8601): Promise<boolean>;
  markExpired(tx: Tx, id: string): Promise<void>;
}

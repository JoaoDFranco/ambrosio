// SPDX-License-Identifier: Apache-2.0
// Slack outbox persistence and delivery ports consumed by OutboxService.

import type { ApprovalReceipt, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type {
  AllowlistEntry,
  DestinationSharedStatus,
  OutboxDestination,
  OutboxMessage,
  OutboxScanCounts,
} from '@ambrosio/domain-platform';
import type { OutboxStatus } from '@ambrosio/schemas';

export interface OutboxListFilter {
  readonly status?: OutboxStatus;
  readonly limit?: number;
}

export interface StoredOutboxMessage extends OutboxMessage {
  readonly approvalReceipt: ApprovalReceipt | null;
  readonly auditReason: string | null;
  readonly ts: string | null;
}

export interface OutboxRepository {
  insert(tx: Tx, message: StoredOutboxMessage): Promise<void>;
  update(tx: Tx, message: StoredOutboxMessage): Promise<void>;
  findById(tx: Tx, id: string): Promise<StoredOutboxMessage | null>;
  list(tx: Tx, filter: OutboxListFilter): Promise<readonly StoredOutboxMessage[]>;
  countPostedSince(tx: Tx, since: Date): Promise<number>;
}

export interface ContentScanResult {
  readonly scan: OutboxScanCounts;
  readonly peopleAssessment: number;
}

export interface ContentScanner {
  scan(input: {
    readonly text: string;
    readonly blocks: readonly unknown[] | null;
  }): Promise<ContentScanResult>;
}

export interface SlackAllowlistSnapshot {
  readonly allowlist: readonly AllowlistEntry[];
  sharedStatus(destination: OutboxDestination): DestinationSharedStatus;
}

export interface SlackAllowlistSource {
  load(ctx: UseCaseContext): Promise<SlackAllowlistSnapshot>;
}

export interface SlackPostPayload {
  readonly destination: OutboxDestination;
  readonly text: string;
  readonly blocks: readonly unknown[] | null;
}

export type SlackPostOutcome =
  | { readonly kind: 'confirmed'; readonly ts: string; readonly permalink: string }
  | {
      readonly kind: 'rejected';
      readonly statusCode: number;
      readonly beforeSideEffect: boolean;
    }
  | { readonly kind: 'indeterminate'; readonly sent: boolean };

export interface SlackPoster {
  post(payload: SlackPostPayload, idempotencyKey: string): Promise<SlackPostOutcome>;
}

export interface SlackDeepLinks {
  build(destination: OutboxDestination): string;
}

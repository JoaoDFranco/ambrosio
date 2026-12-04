// SPDX-License-Identifier: Apache-2.0
// Slack outbox lifecycle: preview, approval-bound posts, allowlist, daily limits, and unknown-outcome handling.

import {
  CanonicalJsonError,
  appError,
  assertNever,
  hashPayload,
  toIso,
  type AppError,
  type Iso8601,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import { OUTBOX_STATUSES, type OutboxStatus } from '@ambrosio/schemas';

import type { ApprovalReceipt } from './approval';
import { resolveUnknownOutcome } from './external-write';
import { idempotencyKey, isSameOperation } from './idempotency';

export type { OutboxStatus };
export { OUTBOX_STATUSES };

export type DeliveryPath = 'slack_app' | 'copy_and_deep_link';

export type DestinationSharedStatus = 'internal' | 'external_shared' | 'unknown';

export interface AllowlistEntry {
  readonly type: 'channel' | 'thread' | 'dm';
  readonly to: string;
}

export interface OutboxDestination {
  readonly type: 'channel' | 'thread' | 'dm';
  readonly to: string;
  readonly threadTs?: string;
}

export interface OutboxScanCounts {
  readonly secrets: number;
  readonly pii: number;
  readonly customerIds: number;
}

export interface OutboxSource {
  readonly kind: string;
  readonly id: string;
}

export interface OutboxMessage {
  readonly id: string;
  readonly destination: OutboxDestination;
  readonly text: string;
  readonly blocks: readonly unknown[] | null;
  readonly source: OutboxSource;
  readonly scan: OutboxScanCounts | null;
  readonly payloadHash: string;
  readonly status: OutboxStatus;
  readonly deliveryPath?: DeliveryPath;
  readonly permalink?: string | null;
  readonly postedAt?: Iso8601;
  readonly sendStartedAt?: Iso8601;
  readonly idempotencyKey?: string;
  readonly approvalId?: string;
}

export type ApprovalRequirement = { readonly kind: 'human' } | { readonly kind: 'auto_self_dm' };

export type UnknownOutboxLookup = 'found' | 'not_found' | 'ambiguous';

/** Outbox statuses that count toward the daily post limit (outbox.dailyPostLimit, default 10). */
export const DAILY_LIMIT_OUTBOX_STATUSES: readonly OutboxStatus[] = ['sending', 'sent', 'unknown'];

export type OutboxEvent =
  | {
      readonly kind: 'request_approval';
      readonly scan: OutboxScanCounts;
      readonly peopleAssessment: number | undefined;
      readonly allowlist: readonly AllowlistEntry[];
      readonly sharedStatus: DestinationSharedStatus;
    }
  | { readonly kind: 'edit' }
  | { readonly kind: 'approve'; readonly receipt: ApprovalReceipt }
  | {
      readonly kind: 'start_send';
      readonly countToday: number;
      readonly limit?: number;
      readonly toggles: { readonly 'slack.post': boolean };
      readonly allowlist: readonly AllowlistEntry[];
      readonly sharedStatus: DestinationSharedStatus;
    }
  | { readonly kind: 'mark_sent'; readonly permalink: string | null }
  | { readonly kind: 'mark_failed' }
  | { readonly kind: 'mark_unknown' }
  | { readonly kind: 'retry_failed'; readonly idempotencyKey: string }
  | {
      readonly kind: 'resolve_unknown';
      readonly lookup: UnknownOutboxLookup;
      readonly confirmed?: boolean;
      readonly permalink?: string | null;
    };

export const DEFAULT_DAILY_POST_LIMIT = 10;

/** Canonical payload hash for approval binding (destination, text and blocks); fails closed on non-canonical input. */
export function outboxPayloadHash(
  destination: OutboxDestination,
  text: string,
  blocks: readonly unknown[] | null,
): Result<string, AppError> {
  try {
    return ok(hashPayload({ destination, text, blocks }));
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', 'outbox payload cannot be canonicalized'));
    }
    throw error;
  }
}

/** Applies content edits in draft, awaiting_approval or approved; other statuses return conflict. */
export function editOutboxContent(
  message: OutboxMessage,
  updates: {
    readonly destination?: OutboxDestination;
    readonly text?: string;
    readonly blocks?: readonly unknown[] | null;
  },
): Result<OutboxMessage, AppError> {
  if (
    message.status !== 'draft' &&
    message.status !== 'awaiting_approval' &&
    message.status !== 'approved'
  ) {
    return err(appError('conflict', 'outbox message cannot be edited in this status'));
  }
  const destination = updates.destination ?? message.destination;
  const text = updates.text ?? message.text;
  const blocks = updates.blocks !== undefined ? updates.blocks : message.blocks;
  const hashResult = outboxPayloadHash(destination, text, blocks);
  if (!hashResult.ok) {
    return hashResult;
  }
  return ok({
    ...message,
    destination,
    text,
    blocks,
    status: 'draft',
    scan: null,
    payloadHash: hashResult.value,
    deliveryPath: undefined,
    permalink: undefined,
  });
}

/** Allowlist and shared-status check; forbidden when externally shared, unknown shared, or not listed. */
export function checkDestination(
  destination: OutboxDestination,
  allowlist: readonly AllowlistEntry[],
  sharedStatus: DestinationSharedStatus,
): Result<void, AppError> {
  if (sharedStatus === 'external_shared') {
    return err(appError('forbidden', 'destination is externally shared'));
  }
  if (sharedStatus === 'unknown') {
    return err(appError('forbidden', 'destination shared status is unknown'));
  }
  const allowed = allowlist.some(
    (entry) => entry.type === destination.type && entry.to === destination.to,
  );
  if (!allowed) {
    return err(appError('forbidden', 'destination is not allowlisted'));
  }
  return ok(undefined);
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/** Scan and people-assessment gate before preview; forbidden when counts block or inputs are invalid. */
export function checkScan(
  scan: OutboxScanCounts | undefined | null,
  peopleAssessment: number | undefined,
): Result<void, AppError> {
  if (scan === undefined || scan === null) {
    return err(appError('forbidden', 'scan result is required before preview'));
  }
  if (
    !isNonNegativeInteger(scan.secrets) ||
    !isNonNegativeInteger(scan.pii) ||
    !isNonNegativeInteger(scan.customerIds)
  ) {
    return err(appError('validation_failed', 'scan counts must be non-negative integers'));
  }
  if (peopleAssessment === undefined) {
    return err(appError('forbidden', 'people assessment count is required before preview'));
  }
  if (!isNonNegativeInteger(peopleAssessment)) {
    return err(
      appError('validation_failed', 'people assessment count must be a non-negative integer'),
    );
  }
  if (peopleAssessment > 0) {
    return err(
      appError('forbidden', 'message may not discuss individual performance', {
        reason: 'about_individual_performance',
      }),
    );
  }
  const blocked: string[] = [];
  if (scan.secrets > 0) {
    blocked.push('secrets');
  }
  if (scan.pii > 0) {
    blocked.push('pii');
  }
  if (scan.customerIds > 0) {
    blocked.push('customerIds');
  }
  if (blocked.length > 0) {
    return err(appError('forbidden', 'scan blocked preview', { blocked }));
  }
  return ok(undefined);
}

/** Daily post limit check using outbox.dailyPostLimit; rate_limited when countToday >= limit. */
export function checkDailyLimit(
  countToday: number,
  limit: number = DEFAULT_DAILY_POST_LIMIT,
): Result<void, AppError> {
  if (!isNonNegativeInteger(countToday) || !isNonNegativeInteger(limit) || limit === 0) {
    return err(appError('validation_failed', 'daily limit inputs must be positive integers'));
  }
  if (countToday >= limit) {
    return err(appError('rate_limited', 'daily outbox post limit reached', { limit, countToday }));
  }
  return ok(undefined);
}

/** Counts messages in sending, sent or unknown whose send attempt falls in [dayStart, dayEnd). */
export function countTowardDailyLimit(
  messages: readonly OutboxMessage[],
  dayStart: Date,
  dayEnd: Date,
): number {
  const startMs = dayStart.getTime();
  const endMs = dayEnd.getTime();
  let count = 0;
  for (const message of messages) {
    if (!DAILY_LIMIT_OUTBOX_STATUSES.includes(message.status)) {
      continue;
    }
    const attemptAt =
      message.sendStartedAt ?? (message.status === 'sent' ? message.postedAt : undefined);
    if (attemptAt === undefined) {
      if (message.status === 'sending' || message.status === 'unknown') {
        count += 1;
      }
      continue;
    }
    const attemptMs = Date.parse(attemptAt);
    if (Number.isNaN(attemptMs)) {
      if (message.status === 'sending' || message.status === 'unknown') {
        count += 1;
      }
      continue;
    }
    if (attemptMs >= startMs && attemptMs < endMs) {
      count += 1;
    }
  }
  return count;
}

export function approvalRequirement(
  message: Pick<OutboxMessage, 'destination' | 'source'>,
  toggles: { readonly 'slack.selfDmException': boolean },
): ApprovalRequirement {
  if (
    toggles['slack.selfDmException'] &&
    message.destination.type === 'dm' &&
    message.destination.to === 'self' &&
    message.source.kind === 'digest'
  ) {
    return { kind: 'auto_self_dm' };
  }
  return { kind: 'human' };
}

/** When slack.post is off, delivery uses copy and deep link instead of the Slack app. */
export function chooseDeliveryPath(toggles: { readonly 'slack.post': boolean }): DeliveryPath {
  return toggles['slack.post'] ? 'slack_app' : 'copy_and_deep_link';
}

function verifyStoredPayloadHash(message: OutboxMessage): Result<void, AppError> {
  const computed = outboxPayloadHash(message.destination, message.text, message.blocks);
  if (!computed.ok) {
    return computed;
  }
  if (computed.value !== message.payloadHash) {
    return err(appError('approval_invalid', 'stored payload hash does not match message content'));
  }
  return ok(undefined);
}

/** State machine for outbox messages; illegal transitions return conflict. */
export function transitionOutbox(
  message: OutboxMessage,
  event: OutboxEvent,
  now: Date,
): Result<OutboxMessage, AppError> {
  switch (message.status) {
    case 'draft':
      return transitionFromDraft(message, event);
    case 'awaiting_approval':
      return transitionFromAwaitingApproval(message, event);
    case 'approved':
      return transitionFromApproved(message, event, now);
    case 'sending':
      return transitionFromSending(message, event, now);
    case 'sent':
      return err(appError('conflict', 'outbox message is already sent'));
    case 'failed':
      return transitionFromFailed(message, event);
    case 'unknown':
      return transitionFromUnknown(message, event, now);
    default:
      return assertNever(message.status);
  }
}

function transitionFromDraft(
  message: OutboxMessage,
  event: OutboxEvent,
): Result<OutboxMessage, AppError> {
  if (event.kind === 'edit') {
    return ok(message);
  }
  if (event.kind !== 'request_approval') {
    return err(appError('conflict', 'invalid transition from draft'));
  }
  const scanCheck = checkScan(event.scan, event.peopleAssessment);
  if (!scanCheck.ok) {
    return scanCheck;
  }
  const destCheck = checkDestination(message.destination, event.allowlist, event.sharedStatus);
  if (!destCheck.ok) {
    return destCheck;
  }
  return ok({
    ...message,
    status: 'awaiting_approval',
    scan: event.scan,
  });
}

function transitionFromAwaitingApproval(
  message: OutboxMessage,
  event: OutboxEvent,
): Result<OutboxMessage, AppError> {
  if (event.kind === 'edit') {
    return editOutboxContent(message, {});
  }
  if (event.kind !== 'approve') {
    return err(appError('conflict', 'invalid transition from awaiting approval'));
  }
  const hashCheck = verifyStoredPayloadHash(message);
  if (!hashCheck.ok) {
    return hashCheck;
  }
  if (event.receipt.payloadHash !== message.payloadHash) {
    return err(appError('approval_invalid', 'approval payload hash mismatch'));
  }
  return ok({ ...message, status: 'approved', approvalId: event.receipt.approvalId });
}

function transitionFromApproved(
  message: OutboxMessage,
  event: OutboxEvent,
  now: Date,
): Result<OutboxMessage, AppError> {
  if (event.kind === 'edit') {
    return editOutboxContent(message, {});
  }
  if (event.kind !== 'start_send') {
    return err(appError('conflict', 'invalid transition from approved'));
  }
  const hashCheck = verifyStoredPayloadHash(message);
  if (!hashCheck.ok) {
    return hashCheck;
  }
  const limit = event.limit ?? DEFAULT_DAILY_POST_LIMIT;
  const limitCheck = checkDailyLimit(event.countToday, limit);
  if (!limitCheck.ok) {
    return limitCheck;
  }
  const destCheck = checkDestination(message.destination, event.allowlist, event.sharedStatus);
  if (!destCheck.ok) {
    return destCheck;
  }
  const deliveryPath = chooseDeliveryPath(event.toggles);
  const key = idempotencyKey({
    operation: 'slack.outbox.post',
    scope: message.id,
    payloadHash: message.payloadHash,
  });
  return ok({
    ...message,
    status: 'sending',
    deliveryPath,
    sendStartedAt: toIso(now),
    idempotencyKey: key,
  });
}

function transitionFromSending(
  message: OutboxMessage,
  event: OutboxEvent,
  now: Date,
): Result<OutboxMessage, AppError> {
  if (event.kind === 'mark_sent') {
    if (message.deliveryPath === 'copy_and_deep_link' && event.permalink !== null) {
      return err(
        appError('validation_failed', 'copy_and_deep_link delivery requires null permalink'),
      );
    }
    if (
      message.deliveryPath === 'slack_app' &&
      (event.permalink === null || event.permalink === '')
    ) {
      return err(appError('validation_failed', 'slack_app delivery requires a permalink'));
    }
    const permalink = message.deliveryPath === 'copy_and_deep_link' ? null : event.permalink;
    return ok({
      ...message,
      status: 'sent',
      permalink,
      postedAt: toIso(now),
    });
  }
  if (event.kind === 'mark_failed') {
    return ok({ ...message, status: 'failed' });
  }
  if (event.kind === 'mark_unknown') {
    return ok({ ...message, status: 'unknown' });
  }
  return err(appError('conflict', 'invalid transition from sending'));
}

function transitionFromFailed(
  message: OutboxMessage,
  event: OutboxEvent,
): Result<OutboxMessage, AppError> {
  if (event.kind !== 'retry_failed') {
    return err(appError('conflict', 'invalid transition from failed'));
  }
  if (message.idempotencyKey === undefined) {
    return err(appError('conflict', 'retry requires the message idempotency key'));
  }
  if (!isSameOperation(message.idempotencyKey, event.idempotencyKey)) {
    return err(appError('conflict', 'retry must reuse the same idempotency key'));
  }
  return ok({ ...message, status: 'approved' });
}

function transitionFromUnknown(
  message: OutboxMessage,
  event: OutboxEvent,
  now: Date,
): Result<OutboxMessage, AppError> {
  if (event.kind !== 'resolve_unknown') {
    return err(appError('conflict', 'unknown outcome must be resolved explicitly'));
  }
  const resolution = resolveUnknownOutcome('unknown', event.lookup);
  if (!resolution.ok) {
    return resolution;
  }
  switch (event.lookup) {
    case 'found':
      if (resolution.value.needsConfirmation && event.confirmed !== true) {
        return err(
          appError('conflict', 'human confirmation required before marking outbox message sent', {
            needsConfirmation: true,
          }),
        );
      }
      {
        const eventPermalink = event.permalink ?? null;
        if (message.deliveryPath === 'copy_and_deep_link' && eventPermalink !== null) {
          return err(
            appError('validation_failed', 'copy_and_deep_link delivery requires null permalink'),
          );
        }
        if (
          message.deliveryPath === 'slack_app' &&
          (eventPermalink === null || eventPermalink === '')
        ) {
          return err(appError('validation_failed', 'slack_app delivery requires a permalink'));
        }
        const permalink = message.deliveryPath === 'copy_and_deep_link' ? null : eventPermalink;
        return ok({
          ...message,
          status: 'sent',
          permalink,
          postedAt: toIso(now),
        });
      }
    case 'not_found':
      return ok({ ...message, status: 'failed' });
    case 'ambiguous':
      return ok(message);
    default:
      return assertNever(event.lookup);
  }
}

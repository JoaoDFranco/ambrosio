// SPDX-License-Identifier: Apache-2.0
// Pure approval-token model: single-use tokens bind external writes to the exact payload hash.

import {
  CanonicalJsonError,
  addMinutes,
  appError,
  hashPayload,
  type Iso8601,
  type Result,
  err,
  ok,
  parseIso,
  toIso,
} from '@ambrosio/kernel';
import {
  APPROVAL_TTL_MINUTES,
  type ApprovalAction,
  type ApprovalBinding,
  type ApprovalStatus,
  requiredBinding,
} from '@ambrosio/schemas';

export type { ApprovalAction, ApprovalBinding, ApprovalStatus };
export { APPROVAL_TTL_MINUTES, requiredBinding };
export { APPROVAL_STATUSES } from '@ambrosio/schemas';

export interface ApprovalToken {
  readonly id: string;
  readonly action: ApprovalAction;
  readonly payloadHash: string;
  readonly binding: ApprovalBinding;
  readonly status: ApprovalStatus;
  readonly issuedAt: Iso8601;
  readonly expiresAt: Iso8601;
  readonly consumedAt: Iso8601 | null;
}

export interface ApprovalConsumeRequest {
  readonly approvalId: string | undefined;
  readonly action: ApprovalAction;
  readonly payload: unknown;
  readonly binding?: ApprovalBinding;
}

export interface ApprovalReceipt {
  readonly approvalId: string;
  readonly payloadHash: string;
  readonly consumedAt: Iso8601;
}

export interface IssueApprovalInput {
  readonly id: string;
  readonly action: ApprovalAction;
  readonly payload: unknown;
  readonly binding: ApprovalBinding;
  readonly now: Date;
  readonly ttlMinutes?: number;
}

export interface ConsumeApprovalSuccess {
  readonly token: ApprovalToken;
  readonly receipt: ApprovalReceipt;
}

const TERMINAL_STATUSES: ReadonlySet<ApprovalStatus> = new Set(['consumed', 'expired', 'revoked']);

/**
 * Builds a canonical destination for a ticket placement: `<provider>:<container>` followed by the
 * unique external keys in code-point order, all joined with tabs.
 */
export function ticketPlacementDestination(
  provider: string,
  container: string,
  externalKeys: readonly string[],
): string {
  const unique = [...new Set(externalKeys)];
  const sorted = unique.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return `${provider}:${container}\t${sorted.join('\t')}`;
}

function bindingFieldMissing(binding: ApprovalBinding, field: 'destination' | 'headSha'): boolean {
  const value = field === 'destination' ? binding.destination : binding.headSha;
  return value === undefined || value === '';
}

function hashPayloadOrValidation(payload: unknown): Result<string> {
  try {
    return ok(hashPayload(payload));
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', 'payload cannot be canonicalized'));
    }
    throw error;
  }
}

function hashPayloadOrInvalid(payload: unknown): Result<string> {
  try {
    return ok(hashPayload(payload));
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('approval_invalid', 'payload cannot be canonicalized'));
    }
    throw error;
  }
}

/** Issues a token; the caller supplies the id and clock. */
export function issueApproval(input: IssueApprovalInput): Result<ApprovalToken> {
  const ttlMinutes = input.ttlMinutes ?? APPROVAL_TTL_MINUTES;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes <= 0) {
    return err(appError('validation_failed', 'ttlMinutes must be a positive integer'));
  }

  const required = requiredBinding(input.action);
  if (required === 'destination' && bindingFieldMissing(input.binding, 'destination')) {
    return err(appError('validation_failed', 'destination binding is required for this action'));
  }
  if (required === 'headSha' && bindingFieldMissing(input.binding, 'headSha')) {
    return err(appError('validation_failed', 'headSha binding is required for this action'));
  }

  const payloadHashResult = hashPayloadOrValidation(input.payload);
  if (!payloadHashResult.ok) {
    return payloadHashResult;
  }

  const issuedAt = toIso(input.now);
  const expiresAt = toIso(addMinutes(input.now, ttlMinutes));

  return ok({
    id: input.id,
    action: input.action,
    payloadHash: payloadHashResult.value,
    binding: input.binding,
    status: 'issued',
    issuedAt,
    expiresAt,
    consumedAt: null,
  });
}

/** Consumes a token when every binding and hash check passes; does not mutate the input token. */
export function consumeApproval(
  token: ApprovalToken | undefined,
  request: ApprovalConsumeRequest,
  now: Date,
): Result<ConsumeApprovalSuccess> {
  if (request.approvalId === undefined) {
    return err(appError('approval_required', 'approval id is required'));
  }

  if (token === undefined || token.id !== request.approvalId) {
    return err(appError('approval_invalid', 'approval token is missing or id mismatch'));
  }

  if (token.status === 'consumed') {
    return err(appError('approval_used', 'approval token was already consumed'));
  }

  if (token.status === 'revoked') {
    return err(appError('approval_invalid', 'approval token was revoked'));
  }

  const expiresAt = parseIso(token.expiresAt);
  if (!expiresAt.ok) {
    return err(appError('stale', 'approval token has expired'));
  }
  if (token.status === 'expired' || now.getTime() >= expiresAt.value.getTime()) {
    return err(appError('stale', 'approval token has expired'));
  }

  if (token.action !== request.action) {
    return err(appError('approval_invalid', 'approval action mismatch'));
  }

  const requestHash = hashPayloadOrInvalid(request.payload);
  if (!requestHash.ok) {
    return requestHash;
  }
  if (requestHash.value !== token.payloadHash) {
    return err(appError('approval_invalid', 'payload hash mismatch'));
  }

  const required = requiredBinding(token.action);
  if (required === 'destination') {
    const expected = token.binding.destination;
    const actual = request.binding?.destination;
    if (expected !== actual) {
      return err(appError('approval_invalid', 'destination binding mismatch'));
    }
  }
  if (required === 'headSha') {
    const expected = token.binding.headSha;
    const actual = request.binding?.headSha;
    if (expected !== actual) {
      return err(appError('stale', 'head SHA moved'));
    }
  }

  const consumedAt = toIso(now);
  const consumedToken: ApprovalToken = {
    ...token,
    status: 'consumed',
    consumedAt,
  };
  const receipt: ApprovalReceipt = {
    approvalId: token.id,
    payloadHash: token.payloadHash,
    consumedAt,
  };
  return ok({ token: consumedToken, receipt });
}

/** Applies an explicit status transition; terminal states cannot change again. */
export function transitionApproval(
  token: ApprovalToken,
  to: ApprovalStatus,
  now: Date,
): Result<ApprovalToken> {
  if (TERMINAL_STATUSES.has(token.status)) {
    return err(appError('conflict', 'approval token is in a terminal state'));
  }
  if (token.status !== 'issued') {
    return err(appError('conflict', 'approval token is not issued'));
  }
  if (to === 'issued') {
    return err(appError('conflict', 'cannot transition issued to issued'));
  }
  if (to === 'consumed') {
    return ok({
      ...token,
      status: 'consumed',
      consumedAt: toIso(now),
    });
  }
  if (to === 'expired' || to === 'revoked') {
    return ok({
      ...token,
      status: to,
    });
  }
  return err(appError('conflict', 'unsupported approval status transition'));
}

/** Marks an issued token expired when its TTL has elapsed. */
export function expireIfDue(token: ApprovalToken, now: Date): ApprovalToken {
  if (token.status !== 'issued') {
    return token;
  }
  const expiresAt = parseIso(token.expiresAt);
  if (!expiresAt.ok || now.getTime() >= expiresAt.value.getTime()) {
    return { ...token, status: 'expired' };
  }
  return token;
}

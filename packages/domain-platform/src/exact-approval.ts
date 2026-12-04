// SPDX-License-Identifier: Apache-2.0
// Exact approval: an accept is valid only against the base revision, the payload hash and the
// live code or schema state the reviewer saw. Every check is side-effect free.

import {
  appError,
  err,
  hashPayload,
  ok,
  PAYLOAD_HASH_PREFIX,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';

export type ExactApprovalSubject = {
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly groundTruthSha?: string;
};

export type LiveState = {
  readonly currentRev: number;
  readonly writtenPayload: unknown;
  readonly liveGroundTruthSha?: string;
};

export type ApprovalBindingInput = {
  readonly currentRev: number;
  readonly baseRev: number;
  readonly payload: unknown;
  readonly payloadHash: string;
  readonly groundTruthSha?: string;
  readonly liveGroundTruthSha?: string;
};

/** Hash over the sorted payload hashes, so batch order never matters. */
export function batchHash(payloadHashes: readonly string[]): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex([...payloadHashes].sort().join('\n'))}`;
}

export function verifyExactApprovalBinding(input: ApprovalBindingInput): Result<void, AppError> {
  if (input.currentRev !== input.baseRev) {
    return err(
      appError('base_revision_changed', 'the target changed since the proposal was written', {
        baseRev: input.baseRev,
        currentRev: input.currentRev,
      }),
    );
  }
  let computedHash: string;
  try {
    computedHash = hashPayload(input.payload);
  } catch {
    return err(
      appError('payload_hash_mismatch', 'the written payload cannot be hashed for comparison'),
    );
  }
  if (computedHash !== input.payloadHash) {
    return err(
      appError('payload_hash_mismatch', 'the written payload differs from the approved payload'),
    );
  }
  if (input.groundTruthSha !== undefined) {
    if (input.liveGroundTruthSha === undefined) {
      return err(
        appError(
          'ground_truth_changed',
          'the live ground truth is unavailable and cannot be checked',
        ),
      );
    }
    if (input.liveGroundTruthSha !== input.groundTruthSha) {
      return err(
        appError('ground_truth_changed', 'the code or schema state changed since the proposal', {
          expected: input.groundTruthSha,
          actual: input.liveGroundTruthSha,
        }),
      );
    }
  }
  return ok(undefined);
}

export function verifyExactApproval(
  subject: ExactApprovalSubject,
  live: LiveState,
): Result<void, AppError> {
  return verifyExactApprovalBinding({
    currentRev: live.currentRev,
    baseRev: subject.baseRev,
    payload: live.writtenPayload,
    payloadHash: subject.payloadHash,
    ...(subject.groundTruthSha !== undefined ? { groundTruthSha: subject.groundTruthSha } : {}),
    ...(live.liveGroundTruthSha !== undefined
      ? { liveGroundTruthSha: live.liveGroundTruthSha }
      : {}),
  });
}

/** Verifies a batch token: the hash over all items first, then each item in sorted hash order. */
export function verifyBatchApproval(
  tokenBatchHash: string,
  items: readonly ExactApprovalSubject[],
  live: readonly LiveState[],
): Result<void, AppError> {
  if (items.length !== live.length) {
    return err(
      appError('payload_hash_mismatch', 'the batch and the live states differ in length', {
        items: items.length,
        live: live.length,
      }),
    );
  }
  if (batchHash(items.map((item) => item.payloadHash)) !== tokenBatchHash) {
    return err(appError('payload_hash_mismatch', 'the batch differs from the approved batch'));
  }
  const paired = items.map((subject, index) => ({ subject, state: live[index] }));
  paired.sort((a, b) =>
    a.subject.payloadHash < b.subject.payloadHash
      ? -1
      : a.subject.payloadHash > b.subject.payloadHash
        ? 1
        : 0,
  );
  for (const { subject, state } of paired) {
    if (state === undefined) {
      return err(appError('payload_hash_mismatch', 'a batch item has no live state'));
    }
    const verdict = verifyExactApproval(subject, state);
    if (!verdict.ok) {
      return verdict;
    }
  }
  return ok(undefined);
}

// SPDX-License-Identifier: Apache-2.0
// Deterministic idempotency keys for external operations and operation-plan steps.

import { canonicalJson, invariant, sha256Hex } from '@ambrosio/kernel';

const IDEM_PREFIX = 'idem:' as const;

export interface IdempotencyKeyParts {
  readonly operation: string;
  readonly scope: string;
  readonly payloadHash: string;
  readonly step?: string;
}

/** Returns a stable key from canonical JSON of the parts; empty operation or scope is a programmer error. */
export function idempotencyKey(parts: IdempotencyKeyParts): string {
  invariant(parts.operation.length > 0, 'idempotency operation must be non-empty');
  invariant(parts.scope.length > 0, 'idempotency scope must be non-empty');
  return `${IDEM_PREFIX}${sha256Hex(canonicalJson(parts))}`;
}

/** Idempotency key for one step in an operation plan (retries reuse the same key). */
export function operationStepKey(
  planId: string,
  stepIndex: number,
  stepKind: string,
  payloadHash: string,
): string {
  return idempotencyKey({
    operation: 'operation-plan.step',
    scope: planId,
    payloadHash,
    step: `${stepIndex}:${stepKind}`,
  });
}

/** Returns true when two keys denote the same logical operation. */
export function isSameOperation(a: string, b: string): boolean {
  return a === b;
}

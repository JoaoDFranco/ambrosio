// SPDX-License-Identifier: Apache-2.0
// Deterministic rebase of a proposal onto the current revision of its target.

import {
  appError,
  canonicalJson,
  err,
  hashPayload,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalV2, ProposalValidation } from '@ambrosio/schemas';

export type RebaseTarget = {
  readonly rev: number;
  readonly statement: string;
  readonly payload: unknown;
  /** Payload at the proposal's base revision; absent means no field existed at that revision. */
  readonly baselinePayload?: unknown;
};

type Fields = Readonly<Record<string, unknown>>;

function asFields(value: unknown): Fields | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Fields;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return canonicalJson(a) === canonicalJson(b);
}

function fieldNames(...sources: readonly Fields[]): readonly string[] {
  return [...new Set(sources.flatMap((source) => Object.keys(source)))].sort();
}

/** Deterministic uuid-shaped id for the next version, so equal inputs rebase to equal output. */
function nextVersionId(previousId: string, version: number): string {
  const hex = sha256Hex(`${previousId}:${version}`);
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Applies the fields the proposal changed onto the current payload. A field the proposal changed
 * that the current revision also changed to a different value is a conflict; every other field
 * keeps its current value. The result is a new version that supersedes the old one and needs a
 * new approval.
 */
export function rebaseProposal(
  proposal: ProposalV2,
  current: RebaseTarget,
  validate: (proposal: ProposalV2) => ProposalValidation,
): Result<ProposalV2, AppError> {
  if (proposal.op === 'ADD') {
    return err(appError('invariant_violated', 'an ADD proposal has no base revision to rebase'));
  }
  const proposed = asFields(proposal.payload);
  const live = asFields(current.payload);
  const baseline = current.baselinePayload === undefined ? {} : asFields(current.baselinePayload);
  if (proposed === null || live === null || baseline === null) {
    return err(appError('validation_failed', 'rebase needs object payloads'));
  }

  const liveValue = (field: string): unknown =>
    field === 'statement' && !(field in live) ? current.statement : live[field];

  const merged: Record<string, unknown> = { ...live };
  const conflicts: string[] = [];
  try {
    for (const field of fieldNames(proposed)) {
      const proposedValue = proposed[field];
      if (sameValue(proposedValue, baseline[field])) {
        continue;
      }
      const currentValue = liveValue(field);
      const currentChanged = !sameValue(currentValue, baseline[field]);
      if (currentChanged && !sameValue(currentValue, proposedValue)) {
        conflicts.push(field);
        continue;
      }
      merged[field] = proposedValue;
    }
  } catch {
    return err(appError('validation_failed', 'proposal payload cannot be canonicalised'));
  }
  if (conflicts.length > 0) {
    return err(
      appError('conflict', 'the proposal and the current revision changed the same fields', {
        fields: conflicts,
      }),
    );
  }

  const rebased: ProposalV2 = {
    ...proposal,
    id: nextVersionId(proposal.id, proposal.version + 1),
    baseRev: current.rev,
    payload: merged,
    payloadHash: hashPayload(merged),
    version: proposal.version + 1,
    supersedesProposalId: proposal.id,
  };
  return ok({ ...rebased, validation: validate(rebased) });
}

// SPDX-License-Identifier: Apache-2.0
// Compact cited knowledge-unit blocks for step prompts.

import { appError, estimateTokens, err, isErr, ok, type Result } from '@ambrosio/kernel';
import type { Classification, KuStatus } from '@ambrosio/schemas';

/** Shown in compact unit blocks when no verification timestamp exists. */
export const UNVERIFIED_LABEL = 'never-verified' as const;

const VERIFIED_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const LINE_BREAK_PATTERN = /[\r\n\u0085\u2028\u2029]/;

const HEADER_FIELD_FORBIDDEN = /[|[\]]/;

const HEADER_LIKE_PATTERN = /^\s*\[\s*(?:KU|REF)\b/i;

/** Fields of one knowledge unit as they enter a step prompt. */
export type UnitBlockInput = {
  readonly key: string;
  readonly rev: number;
  readonly flavour: string;
  readonly humanConfirmed: boolean;
  readonly classification: Classification;
  readonly status: KuStatus;
  readonly statement: string;
  readonly why: string;
  readonly evidence: string;
  readonly verifiedAt: string | null;
};

/** A rendered unit block with its citation ref (`key@rN`) and estimated token count. */
export type UnitBlock = {
  readonly ref: string;
  readonly text: string;
  readonly tokens: number;
};

const BLOCKED_STATUSES: ReadonlySet<KuStatus> = new Set(['deprecated', 'superseded', 'rejected']);

function validateTextFields(input: UnitBlockInput): Result<void> {
  const fields = [input.key, input.flavour, input.statement, input.why, input.evidence];
  if (fields.some((value) => LINE_BREAK_PATTERN.test(value))) {
    return err(appError('validation_failed', 'knowledge unit text fields must be single lines'));
  }
  if (HEADER_FIELD_FORBIDDEN.test(input.key) || HEADER_FIELD_FORBIDDEN.test(input.flavour)) {
    return err(
      appError('validation_failed', 'knowledge unit key or flavour has header characters'),
    );
  }
  if (HEADER_LIKE_PATTERN.test(input.statement)) {
    return err(appError('validation_failed', 'knowledge unit statement looks like a block header'));
  }
  return ok(undefined);
}

/**
 * Renders one knowledge unit as a header line followed by single-line statement, why and
 * evidence. Returns `forbidden` for restricted units and `validation_failed` for blocked
 * statuses, malformed dates, multi-line text, header characters in the key or flavour, or a
 * statement that could be read as another block header.
 */
export function renderUnitBlock(input: UnitBlockInput): Result<UnitBlock> {
  if (input.classification === 'restricted') {
    return err(appError('forbidden', 'restricted knowledge units cannot appear in prompts'));
  }
  if (BLOCKED_STATUSES.has(input.status)) {
    return err(appError('validation_failed', 'knowledge unit status cannot be rendered'));
  }
  if (input.verifiedAt !== null && !VERIFIED_DATE_PATTERN.test(input.verifiedAt)) {
    return err(appError('validation_failed', 'verifiedAt must be an ISO calendar date'));
  }
  const fieldsValid = validateTextFields(input);
  if (isErr(fieldsValid)) {
    return fieldsValid;
  }

  const ref = `${input.key}@r${input.rev}`;
  const confirmationLabel = input.humanConfirmed ? 'human-confirmed' : 'unconfirmed';
  const verifiedLabel = input.verifiedAt ?? UNVERIFIED_LABEL;
  const lines: string[] = [
    `[KU ${ref} | ${input.flavour} | ${confirmationLabel} | verified ${verifiedLabel}]`,
    input.statement,
  ];
  if (input.why.length > 0) {
    lines.push(`Why: ${input.why}`);
  }
  if (input.evidence.length > 0) {
    lines.push(`Evidence: ${input.evidence}`);
  }

  const text = lines.join('\n');
  return ok({ ref, text, tokens: estimateTokens(text) });
}

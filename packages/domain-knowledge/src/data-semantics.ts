// SPDX-License-Identifier: Apache-2.0
// Data semantics completeness for metric definitions and data assets.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { DataSemantics } from '@ambrosio/schemas';

export type DataSemanticsPrompt = {
  readonly field: string;
  readonly column?: string;
  readonly question: string;
};

export type DataSemanticsInput = {
  readonly flavour: 'metric-definition' | 'data-asset';
  readonly isNewRevision: boolean;
  readonly semantics: DataSemantics;
  readonly isTimeSeries: boolean;
  readonly referencedNullableColumns: readonly string[];
};

const METRIC_QUESTIONS: readonly (readonly [keyof DataSemantics, string])[] = [
  ['unit', 'What unit is this metric measured in?'],
  ['timeGrain', 'At what time grain is this metric computed (for example day or month)?'],
  ['timeZone', 'Which time zone are the time buckets cut in?'],
  ['defaultFilters', 'Which filters apply by default (use an empty list if none)?'],
  ['canonicalSource', 'Which table or system is the canonical source for this metric?'],
];

/** Checks that a new revision states the semantics its flavour requires; existing ones pass. */
export function checkDataSemantics(input: DataSemanticsInput): Result<void, AppError> {
  if (!input.isNewRevision) {
    return ok(undefined);
  }
  const prompts: DataSemanticsPrompt[] = [];
  const { semantics } = input;
  switch (input.flavour) {
    case 'metric-definition':
      for (const [field, question] of METRIC_QUESTIONS) {
        if (semantics[field] === undefined) {
          prompts.push({ field, question });
        }
      }
      break;
    case 'data-asset':
      if (semantics.canonicalSource === undefined) {
        prompts.push({
          field: 'canonicalSource',
          question: 'Which table or system is the canonical source for this data asset?',
        });
      }
      if (input.isTimeSeries && semantics.timeGrain === undefined) {
        prompts.push({
          field: 'timeGrain',
          question: 'At what time grain are the rows of this time series recorded?',
        });
      }
      for (const column of input.referencedNullableColumns) {
        if (semantics.nullSemantics?.[column] === undefined) {
          prompts.push({
            field: 'nullSemantics',
            column,
            question: `What does a null value in column ${column} mean (unknown, not applicable, zero or excluded)?`,
          });
        }
      }
      break;
    default: {
      const unreachable: never = input.flavour;
      return err(appError('validation_failed', `unsupported flavour ${String(unreachable)}`));
    }
  }
  if (prompts.length === 0) {
    return ok(undefined);
  }
  return err(
    appError('validation_failed', `data semantics are incomplete for ${input.flavour}`, {
      prompts,
    }),
  );
}

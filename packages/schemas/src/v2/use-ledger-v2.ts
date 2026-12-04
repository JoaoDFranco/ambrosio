// SPDX-License-Identifier: Apache-2.0
// Use ledger: independent check results that count as outcome evidence for a unit.

import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const USE_CHECK_KINDS = ['test', 'ci', 'execution'] as const;
export type UseCheckKind = (typeof USE_CHECK_KINDS)[number];
export const UseCheckKindSchema = Type.Union(USE_CHECK_KINDS.map((v) => Type.Literal(v)));

export const UseLedgerEntrySchema = Type.Object(
  {
    unitId: UuidSchema,
    workItemId: UuidSchema,
    runId: UuidSchema,
    sha: GitShaSchema,
    passed: Type.Boolean(),
    checkKind: UseCheckKindSchema,
    recordedAt: Iso8601Schema,
  },
  objectOptions,
);
export type UseLedgerEntry = Static<typeof UseLedgerEntrySchema>;

// SPDX-License-Identifier: Apache-2.0
// Decodes stored ticket specs written before the provider-neutral target existed.

import { appError, err, type AppError, type Result } from '@ambrosio/kernel';
import { TicketSpec, validate } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';

const LEGACY_PROVIDER_ID = 'jira';

const LegacyStoredTarget = Type.Object({
  site: Type.String(),
  project: Type.String(),
  issueType: Type.String(),
  parent: Type.Optional(Type.String()),
  boardId: Type.Optional(Type.String()),
  sprint: Type.Optional(Type.String()),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Accepts the current spec shape or the stored shape that carried a vendor block and converts the
 * latter to a neutral target. The site address is dropped: connection details belong to adapter
 * configuration, never the spec.
 */
export function decodeStoredTicketSpec(raw: unknown): Result<TicketSpec, AppError> {
  if (!isRecord(raw)) {
    return err(appError('validation_failed', 'stored ticket spec must be an object'));
  }
  if (!('jira' in raw) || 'target' in raw) {
    return validate(TicketSpec, raw);
  }

  const { jira, ...rest } = raw;
  const legacy = validate(LegacyStoredTarget, jira);
  if (!legacy.ok) {
    return legacy;
  }
  const stored = legacy.value;
  return validate(TicketSpec, {
    ...rest,
    target: {
      provider: LEGACY_PROVIDER_ID,
      container: stored.project,
      kind: stored.issueType,
      ...(stored.parent === undefined ? {} : { parentKey: stored.parent }),
      ...(stored.boardId === undefined ? {} : { boardId: stored.boardId }),
      ...(stored.sprint === undefined ? {} : { iterationId: stored.sprint }),
    },
  });
}

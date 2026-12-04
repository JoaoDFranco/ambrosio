// SPDX-License-Identifier: Apache-2.0
// Branded identifiers and id generation port.

import { invariant } from './assert';
import { appError, type AppError } from './errors';
import { err, ok, type Result } from './result';

/** Nominal brand preventing accidental mixing of domain ids. */
export type Brand<T, B extends string> = T & { readonly __brand: B };

/**
 * Injectable id source; production implementations emit UUID v7 strings.
 */
export interface IdGenerator {
  next(): string;
}

/** Prefix of each id kind that is rendered as `<prefix>_<raw>`. */
export const ID_PREFIXES = {
  workspace: 'ws',
  project: 'prj',
  changeset: 'cs',
  contest: 'ctst',
  signal: 'sig',
  package: 'pkg',
  lease: 'lease',
} as const;

/** Kinds of prefixed ids. */
export type IdKind = keyof typeof ID_PREFIXES;

export type WorkspaceId = Brand<string, 'WorkspaceId'>;
export type ProjectId = Brand<string, 'ProjectId'>;
export type ChangesetId = Brand<string, 'ChangesetId'>;
export type ContestId = Brand<string, 'ContestId'>;
export type SignalId = Brand<string, 'SignalId'>;
export type PackageId = Brand<string, 'PackageId'>;
export type LeaseId = Brand<string, 'LeaseId'>;

const RAW_ID_PATTERN = /^[0-9a-f-]{8,64}$/;

/** Renders `<prefix>_<raw>`; a raw part that is not lower-case hex and dashes is a programmer error. */
export function formatPrefixedId(kind: IdKind, raw: string): string {
  invariant(RAW_ID_PATTERN.test(raw), `raw id for ${kind} must match ${RAW_ID_PATTERN.source}`);
  return `${ID_PREFIXES[kind]}_${raw}`;
}

/** Returns the raw part of a prefixed id, or `validation_failed` when the prefix or shape is wrong. */
export function parsePrefixedId(kind: IdKind, value: string): Result<string, AppError> {
  const prefix = `${ID_PREFIXES[kind]}_`;
  if (!value.startsWith(prefix)) {
    return err(
      appError('validation_failed', `expected a ${kind} id starting with ${prefix}`, {
        kind,
      }),
    );
  }
  const raw = value.slice(prefix.length);
  if (!RAW_ID_PATTERN.test(raw)) {
    return err(
      appError('validation_failed', `malformed ${kind} id after the ${prefix} prefix`, {
        kind,
      }),
    );
  }
  return ok(raw);
}

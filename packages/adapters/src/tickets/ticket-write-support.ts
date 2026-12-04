// SPDX-License-Identifier: Apache-2.0
// Rules shared by the ticket adapters that talk to a remote tracker: the write guard, the hidden
// idempotency marker, canonical payload shapes for approval hashing, revision checks and paging.

import type { TicketWriteContext } from '@ambrosio/app-tickets';
import {
  appError,
  err,
  hashPayload,
  isPayloadHash,
  ok,
  toIso,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { TicketPatch, TicketTransition, ToggleKey } from '@ambrosio/schemas';

export const TICKET_HTTP_MAX_RETRIES = 3;
export const TICKET_HTTP_MAX_RETRY_AFTER_MS = 60_000;
export const TICKET_MAX_PAGES = 50;
export const TICKET_REQUEST_TIMEOUT_MS = 30_000;
export const TICKET_WRITES_TOGGLE: ToggleKey = 'tickets.writes.enabled';
export const TICKET_BASE_REV_FIELD = 'baseRev';
export const TICKET_DEFAULT_PAGE_SIZE = 50;

const MARKER_PATTERN = /\n*<!-- ambrosio:idem:([^\s>]+) -->\s*$/;

export type TicketToggles = { isOn(key: ToggleKey): boolean };

/** Appends the hidden idempotency marker as the final line of a created body or comment. */
export function withIdempotencyMarker(bodyMd: string, key: string): string {
  const body = bodyMd.replace(/\s+$/, '');
  const marker = `<!-- ambrosio:idem:${key} -->`;
  return body === '' ? marker : `${body}\n\n${marker}`;
}

/** Splits a trailing idempotency marker off a body read from the tracker. */
export function splitIdempotencyMarker(text: string): {
  readonly body: string;
  readonly key: string | null;
} {
  const match = MARKER_PATTERN.exec(text);
  if (match === null) {
    return { body: text, key: null };
  }
  return { body: text.slice(0, match.index), key: match[1] ?? null };
}

export function revisionText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

/**
 * Checks, before any I/O, that writes are enabled and that the approval receipt covers exactly
 * this payload.
 */
export function guardTicketWrite(
  toggles: TicketToggles,
  write: TicketWriteContext,
  payloadHash: string,
): Result<void> {
  if (!toggles.isOn(TICKET_WRITES_TOGGLE)) {
    return err(
      appError('toggle_off', `toggle ${TICKET_WRITES_TOGGLE} is off`, {
        toggle: TICKET_WRITES_TOGGLE,
      }),
    );
  }
  const { receipt } = write;
  if (receipt.approvalId === '' || !isPayloadHash(receipt.payloadHash)) {
    return err(appError('approval_invalid', 'a consumed approval receipt is required'));
  }
  if (write.idempotencyKey === '') {
    return err(appError('validation_failed', 'a write needs an idempotency key'));
  }
  if (receipt.payloadHash !== payloadHash) {
    return err(
      appError('approval_invalid', 'the approval does not cover this payload', {
        expected: payloadHash,
      }),
    );
  }
  return ok(undefined);
}

export function missingBaseRevision(what: 'update' | 'transition', key: string): Result<never> {
  return err(
    appError(
      'validation_failed',
      `${what === 'update' ? 'an update' : 'a transition'} needs the base revision it was planned against`,
      { key },
    ),
  );
}

export function baseRevisionConflict(key: string, current: string): Result<never> {
  return err(
    appError('conflict', 'the issue changed since it was read', {
      reason: 'base_revision_changed',
      key,
      updated: current,
    }),
  );
}

export type UpdatePlan = {
  readonly baseRev: unknown;
  readonly planned: Readonly<Record<string, unknown>>;
  readonly payload: unknown;
};

/** Separates the base revision from the planned fields and builds the payload that is hashed. */
export function planUpdate(provider: string, key: string, patch: TicketPatch): UpdatePlan {
  const { [TICKET_BASE_REV_FIELD]: baseRev, ...planned } = patch.fields ?? {};
  const bodyOnly =
    patch.bodyMd !== undefined &&
    patch.title === undefined &&
    patch.labels === undefined &&
    patch.placement === undefined &&
    Object.keys(planned).length === 0;
  const payload = bodyOnly
    ? { kind: 'update', provider, externalKey: key, bodyMd: patch.bodyMd }
    : {
        kind: 'update',
        provider,
        externalKey: key,
        patch: {
          ...(patch.title === undefined ? {} : { title: patch.title }),
          ...(patch.bodyMd === undefined ? {} : { bodyMd: patch.bodyMd }),
          ...(patch.labels === undefined ? {} : { labels: patch.labels }),
          ...(Object.keys(planned).length === 0 ? {} : { fields: planned }),
          ...(patch.placement === undefined ? {} : { placement: patch.placement }),
        },
      };
  return { baseRev, planned, payload };
}

export function transitionPayloadHash(
  provider: string,
  key: string,
  transition: TicketTransition,
): string {
  return hashPayload({
    kind: 'transition',
    provider,
    externalKey: key,
    toCategory: transition.toCategory,
    providerTransitionId: transition.providerTransitionId ?? null,
  });
}

export function commentPayloadHash(provider: string, key: string, bodyMd: string): string {
  return hashPayload({ kind: 'comment', provider, externalKey: key, bodyMd });
}

export function placementPayloadHash(
  provider: string,
  iterationId: string | null,
  keys: readonly string[],
): string {
  return hashPayload(
    iterationId === null
      ? { kind: 'place', provider, backlog: true, keys: [...keys] }
      : { kind: 'place', provider, iterationId, keys: [...keys] },
  );
}

export type PageCursor = { readonly page: number; readonly token: string };

/** Cursors read `<page>` or `<page>:<token>`; the page number enforces the paging cap. */
export function parsePageCursor(cursor: string | null | undefined): Result<PageCursor> {
  if (cursor === null || cursor === undefined) {
    return ok({ page: 1, token: '' });
  }
  const separator = cursor.indexOf(':');
  const pageText = separator === -1 ? cursor : cursor.slice(0, separator);
  const page = Number(pageText);
  if (!/^[1-9]\d{0,5}$/.test(pageText) || !Number.isSafeInteger(page)) {
    return err(appError('validation_failed', 'the page cursor is not valid'));
  }
  return ok({ page, token: separator === -1 ? '' : cursor.slice(separator + 1) });
}

/** Computes the cursor of the following page; at the paging cap it stops and flags truncation. */
export function followingPage(
  current: number,
  token: string | null,
  hasMore: boolean,
): { readonly nextCursor: string | null; readonly truncated: boolean } {
  if (!hasMore) {
    return { nextCursor: null, truncated: false };
  }
  if (current >= TICKET_MAX_PAGES) {
    return { nextCursor: null, truncated: true };
  }
  const next = current + 1;
  return { nextCursor: token === null ? String(next) : `${next}:${token}`, truncated: false };
}

/** Parses an ISO-like timestamp into the canonical form, or fails with `schema_mismatch`. */
export function canonicalTimestamp(raw: string): Result<Iso8601> {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return err(appError('schema_mismatch', 'a timestamp in the response is not valid'));
  }
  return ok(toIso(new Date(ms)));
}

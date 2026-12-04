// SPDX-License-Identifier: Apache-2.0
// Provider-neutral ticket helpers: approval destinations, query normalisation, draft mapping and
// issue projections. Pure; provider adapters own every vendor-specific detail.

import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import type {
  CanonicalTicketQuery,
  TicketDraft,
  TicketFieldMap,
  TicketIssue,
  TicketSpec,
  TicketStatusCategory,
} from '@ambrosio/schemas';

import type { IssueProjection } from './drift';

export const DEFAULT_TICKET_QUERY_LIMIT = 50;

const AMBROSIO_LABEL = 'ambrosio';
const MAX_DRAFT_TITLE_LENGTH = 255;
const TITLE_SCHEMA_TYPE = 'title';
const BODY_SCHEMA_TYPE = 'body';

/** Approval destination for a create: the provider plus the container the issue lands in. */
export function ticketCreateDestination(provider: string, container: string): string {
  return `${provider}:${container}`;
}

/** Approval destination for a write on an existing issue: the provider plus the issue key. */
export function ticketIssueDestination(provider: string, externalKey: string): string {
  return `${provider}:${externalKey}`;
}

/** True for categories after which no further work is expected. */
export function isTerminalCategory(category: TicketStatusCategory): boolean {
  return category === 'done' || category === 'canceled';
}

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}

type QueryFilters = Omit<CanonicalTicketQuery, 'limit' | 'cursor'>;

function canonicalFilters(q: CanonicalTicketQuery): QueryFilters {
  const filters: QueryFilters = {};
  if (q.container !== undefined) {
    filters.container = q.container;
  }
  if (q.keys !== undefined && q.keys.length > 0) {
    filters.keys = sortedUnique(q.keys);
  }
  if (q.parentKey !== undefined) {
    filters.parentKey = q.parentKey;
  }
  if (q.statusCategories !== undefined && q.statusCategories.length > 0) {
    filters.statusCategories = sortedUnique(q.statusCategories);
  }
  if (q.labels !== undefined && q.labels.length > 0) {
    filters.labels = sortedUnique(q.labels);
  }
  const text = q.text?.trim();
  if (text !== undefined && text !== '') {
    filters.text = text;
  }
  if (q.updatedSince !== undefined) {
    filters.updatedSince = q.updatedSince;
  }
  if (q.iterationId !== undefined) {
    filters.iterationId = q.iterationId;
  }
  return filters;
}

/**
 * Trims text, sorts and dedupes keys, labels and categories, rejects a query without any filter
 * and applies the default page size.
 */
export function normaliseTicketQuery(
  q: CanonicalTicketQuery,
): Result<CanonicalTicketQuery & { readonly limit: number }, AppError> {
  const filters = canonicalFilters(q);
  if (Object.keys(filters).length === 0) {
    return err(appError('validation_failed', 'a ticket query needs at least one filter'));
  }
  return ok({
    ...filters,
    limit: q.limit ?? DEFAULT_TICKET_QUERY_LIMIT,
    ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
  });
}

/** Stable hash of a query's filters and page size; independent of ordering and paging cursor. */
export function ticketQueryHash(q: CanonicalTicketQuery): string {
  return hashPayload({ ...canonicalFilters(q), limit: q.limit ?? DEFAULT_TICKET_QUERY_LIMIT });
}

type SectionValue = TicketSpec['sections'][string];

function sectionText(section: SectionValue): string {
  const value =
    typeof section === 'object' && !Array.isArray(section) && 'sources' in section
      ? section.value
      : section;
  if (typeof value === 'string') {
    return value.trim();
  }
  return (value as readonly (string | { readonly text: string })[])
    .map((item) => (typeof item === 'string' ? item : item.text).trim())
    .filter((text) => text !== '')
    .join('\n');
}

/**
 * Maps a confirmed spec to a provider draft. Every required field of the container's field map
 * needs a value: the title or body for fields typed as such, otherwise the spec section whose key
 * equals the field id. Field ids are never assumed.
 */
export function ticketDraftFromSpec(
  spec: TicketSpec,
  renderedBodyMd: string,
  fieldMap: TicketFieldMap,
  opts: { readonly addAmbrosioLabel: boolean },
): Result<TicketDraft, AppError> {
  const title = spec.title.trim();
  if (title === '' || title.length > MAX_DRAFT_TITLE_LENGTH) {
    return err(
      appError('validation_failed', 'ticket title must be 1 to 255 characters', {
        length: title.length,
      }),
    );
  }

  const fields: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const field of fieldMap.fields) {
    const section = spec.sections[field.id];
    let value: string | undefined;
    if (field.schemaType === TITLE_SCHEMA_TYPE) {
      value = title;
    } else if (field.schemaType === BODY_SCHEMA_TYPE) {
      value = renderedBodyMd;
    } else if (section !== undefined) {
      value = sectionText(section);
    }
    if (value !== undefined && value !== '') {
      fields[field.id] = value;
    } else if (field.required) {
      missing.push(field.id);
    }
  }
  if (missing.length > 0) {
    return err(
      appError('validation_failed', 'required ticket fields have no value', {
        missing: missing.sort(),
      }),
    );
  }

  const { target } = spec;
  return ok({
    provider: target.provider,
    container: target.container,
    kind: target.kind,
    title,
    bodyMd: renderedBodyMd,
    labels: opts.addAmbrosioLabel ? [AMBROSIO_LABEL] : [],
    ...(target.parentKey === undefined ? {} : { parentKey: target.parentKey }),
    ...(target.iterationId === undefined ? {} : { iterationId: target.iterationId }),
    fields,
  });
}

/** Projects a live issue to the fields compared for drift. */
export function issueProjectionFromTicket(issue: TicketIssue): IssueProjection {
  return {
    provider: issue.provider,
    summary: issue.title,
    descriptionHash: hashPayload(issue.renderedBodyMd),
    issueType: issue.kind,
    parent: issue.parentKey,
    labels: sortedUnique(issue.labels),
    components: [],
  };
}

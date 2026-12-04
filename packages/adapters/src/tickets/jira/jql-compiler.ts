// SPDX-License-Identifier: Apache-2.0
// Compiles a provider-neutral ticket query to a JQL string. Pure: no I/O, deterministic output.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { CanonicalTicketQuery, TicketStatusCategory } from '@ambrosio/schemas';

export const JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
export const JIRA_PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]+$/;

const SPRINT_ID_PATTERN = /^\d{1,12}$/;

/**
 * Site-specific status names that the built-in status categories cannot express. `review`
 * statuses and `canceled` resolutions are configured per site; without them those categories
 * cannot be queried.
 */
export type JiraStatusMap = {
  readonly reviewStatuses: readonly string[];
  readonly canceledResolutions: readonly string[];
};

export const EMPTY_STATUS_MAP: JiraStatusMap = { reviewStatuses: [], canceledResolutions: [] };

/** Quotes a JQL string literal, escaping backslashes and double quotes and flattening newlines. */
export function quoteJql(value: string): string {
  const flattened = value.replace(/[\r\n\t]+/g, ' ');
  return `"${flattened.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function quoteList(values: readonly string[]): string {
  return values.map(quoteJql).join(', ');
}

function categoryClause(category: TicketStatusCategory, map: JiraStatusMap): Result<string> {
  switch (category) {
    case 'todo':
      return ok('statusCategory = "To Do"');
    case 'in_progress':
      return ok(
        map.reviewStatuses.length === 0
          ? 'statusCategory = "In Progress"'
          : `(statusCategory = "In Progress" AND status not in (${quoteList(map.reviewStatuses)}))`,
      );
    case 'review':
      if (map.reviewStatuses.length === 0) {
        return err(appError('unsupported', 'no review statuses are configured for this site'));
      }
      return ok(`status in (${quoteList(map.reviewStatuses)})`);
    case 'done':
      return ok(
        map.canceledResolutions.length === 0
          ? 'statusCategory = Done'
          : `(statusCategory = Done AND (resolution is EMPTY OR resolution not in (${quoteList(map.canceledResolutions)})))`,
      );
    case 'canceled':
      if (map.canceledResolutions.length === 0) {
        return err(appError('unsupported', 'no canceled resolutions are configured for this site'));
      }
      return ok(`resolution in (${quoteList(map.canceledResolutions)})`);
    default:
      return err(appError('unsupported', 'unknown status category'));
  }
}

/**
 * Builds the JQL for a neutral query. Keys, project keys and sprint ids are validated by
 * pattern; text and labels are quoted. Results are ordered by key so paging is stable.
 */
export function compileJql(query: CanonicalTicketQuery, statusMap: JiraStatusMap): Result<string> {
  const clauses: string[] = [];

  if (query.container !== undefined) {
    if (!JIRA_PROJECT_KEY_PATTERN.test(query.container)) {
      return err(
        appError('validation_failed', 'not a valid project key', { container: query.container }),
      );
    }
    clauses.push(`project = ${query.container}`);
  }

  if (query.keys !== undefined && query.keys.length > 0) {
    for (const key of query.keys) {
      if (!JIRA_ISSUE_KEY_PATTERN.test(key)) {
        return err(appError('validation_failed', 'not a valid issue key', { key }));
      }
    }
    clauses.push(`key in (${[...new Set(query.keys)].sort().join(', ')})`);
  }

  if (query.parentKey !== undefined) {
    if (!JIRA_ISSUE_KEY_PATTERN.test(query.parentKey)) {
      return err(appError('validation_failed', 'not a valid issue key', { key: query.parentKey }));
    }
    clauses.push(`parent = ${query.parentKey}`);
  }

  if (query.statusCategories !== undefined && query.statusCategories.length > 0) {
    const parts: string[] = [];
    for (const category of [...new Set(query.statusCategories)].sort()) {
      const clause = categoryClause(category, statusMap);
      if (!clause.ok) {
        return clause;
      }
      parts.push(clause.value);
    }
    clauses.push(parts.length === 1 ? (parts[0] ?? '') : `(${parts.join(' OR ')})`);
  }

  if (query.labels !== undefined) {
    for (const label of [...new Set(query.labels)].sort()) {
      clauses.push(`labels = ${quoteJql(label)}`);
    }
  }

  if (query.text !== undefined && query.text.trim() !== '') {
    clauses.push(`text ~ ${quoteJql(query.text.trim())}`);
  }

  if (query.updatedSince !== undefined) {
    const at = Date.parse(query.updatedSince);
    if (Number.isNaN(at)) {
      return err(
        appError('validation_failed', 'updatedSince is not a timestamp', {
          updatedSince: query.updatedSince,
        }),
      );
    }
    clauses.push(`updated >= ${at}`);
  }

  if (query.iterationId !== undefined) {
    if (!SPRINT_ID_PATTERN.test(query.iterationId)) {
      return err(
        appError('validation_failed', 'not a valid sprint id', { iterationId: query.iterationId }),
      );
    }
    clauses.push(`sprint = ${query.iterationId}`);
  }

  if (clauses.length === 0) {
    return err(appError('validation_failed', 'a ticket query needs at least one filter'));
  }
  return ok(`${clauses.join(' AND ')} ORDER BY key ASC`);
}

export type JiraBoardCondition =
  | { readonly kind: 'project'; readonly projectKey: string }
  | { readonly kind: 'component'; readonly componentId: string }
  | { readonly kind: 'label'; readonly label: string }
  | { readonly kind: 'unevaluable'; readonly description: string };

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return trimmed;
}

function singleValue(raw: string): string | null {
  const list = /^\(\s*([^,()]+?)\s*\)$/.exec(raw.trim());
  const value = unquote(list?.[1] ?? raw);
  return value === '' || /[\s()=,]/.test(value) ? null : value;
}

/**
 * Reads a board's saved filter into the conditions a new issue must satisfy. Only conjunctions of
 * single-value project, label and component clauses are understood; every other clause becomes an
 * `unevaluable` condition so callers fail closed.
 */
export function parseBoardFilterJql(jql: string): JiraBoardCondition[] {
  const withoutOrder = jql.replace(/\s+ORDER\s+BY\s+.*$/is, '').trim();
  if (withoutOrder === '') {
    return [];
  }
  const clauses = withoutOrder.split(/\s+AND\s+/i);
  return clauses.map((clause): JiraBoardCondition => {
    const match = /^(project|labels?|component)\s*(?:=|in)\s*(.+)$/i.exec(clause.trim());
    const field = match?.[1]?.toLowerCase();
    const value = match?.[2] === undefined ? null : singleValue(match[2]);
    if (field === undefined || value === null || /\sOR\s/i.test(clause)) {
      return { kind: 'unevaluable', description: clause.trim() };
    }
    if (field === 'project') {
      return { kind: 'project', projectKey: value };
    }
    if (field === 'component') {
      return { kind: 'component', componentId: value };
    }
    return { kind: 'label', label: value };
  });
}

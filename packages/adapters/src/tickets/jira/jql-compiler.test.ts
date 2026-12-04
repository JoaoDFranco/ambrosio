// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  compileJql,
  EMPTY_STATUS_MAP,
  parseBoardFilterJql,
  quoteJql,
  type JiraStatusMap,
} from './jql-compiler';

const configured: JiraStatusMap = {
  reviewStatuses: ['In Review'],
  canceledResolutions: ["Won't Do"],
};

describe('compileJql', () => {
  it('compiles every filter into one deterministic ordered query', () => {
    const result = compileJql(
      {
        container: 'DEMO',
        parentKey: 'DEMO-1',
        labels: ['b', 'a'],
        text: 'login bug',
        statusCategories: ['todo', 'in_progress'],
        iterationId: '42',
        updatedSince: '2026-01-15T12:00:00.000Z',
      },
      EMPTY_STATUS_MAP,
    );
    expect(result).toEqual({
      ok: true,
      value:
        'project = DEMO AND parent = DEMO-1 AND (statusCategory = "In Progress" OR statusCategory = "To Do") AND labels = "a" AND labels = "b" AND text ~ "login bug" AND updated >= 1768478400000 AND sprint = 42 ORDER BY key ASC',
    });
  });

  it('produces the same output for reordered input', () => {
    const a = compileJql({ keys: ['DEMO-2', 'DEMO-1'], labels: ['y', 'x'] }, EMPTY_STATUS_MAP);
    const b = compileJql({ labels: ['x', 'y'], keys: ['DEMO-1', 'DEMO-2'] }, EMPTY_STATUS_MAP);
    expect(a).toEqual(b);
    expect(a.ok && a.value).toBe(
      'key in (DEMO-1, DEMO-2) AND labels = "x" AND labels = "y" ORDER BY key ASC',
    );
  });

  it('escapes quotes and backslashes in text and flattens newlines', () => {
    expect(quoteJql('say "hi" \\ now\nnext')).toBe('"say \\"hi\\" \\\\ now next"');
    const result = compileJql({ text: 'a" OR project = SECRET' }, EMPTY_STATUS_MAP);
    expect(result.ok && result.value).toBe('text ~ "a\\" OR project = SECRET" ORDER BY key ASC');
  });

  it('rejects malformed keys and project keys', () => {
    for (const query of [
      { keys: ['demo-1'] },
      { parentKey: 'DEMO-1 OR 1=1' },
      { container: 'ex" OR' },
      { iterationId: '1 OR 2' },
    ]) {
      const result = compileJql(query, EMPTY_STATUS_MAP);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });

  it('maps review and canceled through the configured status map', () => {
    const result = compileJql({ statusCategories: ['review'] }, configured);
    expect(result.ok && result.value).toBe('status in ("In Review") ORDER BY key ASC');
    const canceled = compileJql({ statusCategories: ['canceled'] }, configured);
    expect(canceled.ok && canceled.value).toBe('resolution in ("Won\'t Do") ORDER BY key ASC');
    const done = compileJql({ statusCategories: ['done'] }, configured);
    expect(done.ok && done.value).toContain('resolution not in ("Won\'t Do")');
  });

  it('reports an unsupported filter when the site has no mapping for a category', () => {
    const result = compileJql({ statusCategories: ['review'] }, EMPTY_STATUS_MAP);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unsupported');
    }
  });

  it('rejects a query without any filter', () => {
    const result = compileJql({ limit: 10 }, EMPTY_STATUS_MAP);
    expect(result.ok === false && result.error.code).toBe('validation_failed');
  });
});

describe('parseBoardFilterJql', () => {
  it('reads project, label and component clauses and marks the rest unevaluable', () => {
    expect(
      parseBoardFilterJql(
        'project = DEMO AND labels in ("ambrosio") AND component = 12 AND sprint is not EMPTY ORDER BY Rank ASC',
      ),
    ).toEqual([
      { kind: 'project', projectKey: 'DEMO' },
      { kind: 'label', label: 'ambrosio' },
      { kind: 'component', componentId: '12' },
      { kind: 'unevaluable', description: 'sprint is not EMPTY' },
    ]);
  });

  it('treats alternatives as unevaluable', () => {
    expect(parseBoardFilterJql('project in (DEMO, OTHER)')).toEqual([
      { kind: 'unevaluable', description: 'project in (DEMO, OTHER)' },
    ]);
  });
});

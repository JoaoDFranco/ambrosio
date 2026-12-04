// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import {
  evaluate,
  findViolations,
  isCorePath,
  main,
  splitIdentifierTokens,
} from './check-zero-jira-core.mjs';

const tokensIn = (text) => findViolations('apps/x/src/a.ts', text).map((hit) => hit.token);

describe('check-zero-jira-core', () => {
  it('splits camelCase, PascalCase and acronym boundaries', () => {
    expect(splitIdentifierTokens('JiraIssue')).toEqual(['jira', 'issue']);
    expect(splitIdentifierTokens('parseJQL')).toEqual(['parse', 'jql']);
    expect(splitIdentifierTokens('ADFNode')).toEqual(['adf', 'node']);
    expect(splitIdentifierTokens('--jira-site')).toEqual(['jira', 'site']);
    expect(splitIdentifierTokens('jira2')).toEqual(['jira', '2']);
  });

  it('flags forbidden identifiers in code, keys, flags and strings', () => {
    expect(tokensIn('const x: JiraIssue = 1;')).toEqual(['jira']);
    expect(tokensIn('function parseJql() {}')).toEqual(['jql']);
    expect(tokensIn('jira_site: example')).toEqual(['jira']);
    expect(tokensIn("program.option('--jql <query>')")).toEqual(['jql']);
    expect(tokensIn("const host = 'atlassian.net';")).toEqual(['atlassian']);
  });

  it('reports line and column of a violation', () => {
    expect(findViolations('apps/x/src/a.ts', 'a\n  JiraIssue')).toEqual([
      { path: 'apps/x/src/a.ts', line: 2, column: 3, token: 'jira' },
    ]);
  });

  it('flags a forbidden token in a path segment', () => {
    const hits = findViolations('apps/web/src/jira-panel.tsx', 'export {};');
    expect(hits).toEqual([
      { path: 'apps/web/src/jira-panel.tsx', line: 0, column: 0, token: 'jira' },
    ]);
  });

  it('does not match tokens that merely contain a forbidden word', () => {
    expect(tokensIn('readFile adfs jirafe')).toEqual([]);
  });

  const run = (files) =>
    evaluate({ files: Object.keys(files), readFile: (path) => files[path] ?? null });

  it('ignores files inside the adapter wall and outside core roots', () => {
    const report = run({
      'packages/adapters/src/tickets/jira/x.ts': 'jira',
      'docs/a.md': 'jira',
    });
    expect(report.violations).toEqual([]);
  });

  it('scans the migrations directory as a core root', () => {
    expect(isCorePath('db/migrations/V001__baseline.sql')).toBe(true);
    expect(
      run({ 'db/migrations/V001__baseline.sql': 'create table jira_x ();' }).violations,
    ).toHaveLength(1);
  });

  it('fails every core file with a forbidden token because no allowlist exists', () => {
    expect(run({ 'packages/a/src/x.ts': 'jira' }).violations).toHaveLength(1);
    expect(run({ 'packages/a/src/x.ts': 'ok' }).violations).toEqual([]);
  });

  it('skips binary and oversized files and reports them', () => {
    const report = run({
      'packages/a/src/bin.dat': Buffer.from([0x6a, 0, 0x6a]),
      'packages/a/src/big.txt': 'x'.repeat(1024 * 1024 + 1),
    });
    expect(report.skipped.map((s) => s.path)).toEqual([
      'packages/a/src/bin.dat',
      'packages/a/src/big.txt',
    ]);
  });

  it('exits 1 with a violation line and 0 when clean', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const options = {
      files: ['packages/a/src/x.ts'],
      readFile: () => 'JiraIssue',
    };
    expect(main([], options)).toBe(1);
    expect(errors).toHaveBeenCalledWith('packages/a/src/x.ts:1:1 token "jira"');
    expect(main([], { ...options, readFile: () => 'ok' })).toBe(0);
    errors.mockRestore();
  });
});

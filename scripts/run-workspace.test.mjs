// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  defaultConcurrency,
  hasMeaningfulOutput,
  listWorkspacePackages,
  main,
  mapWithConcurrency,
  parseArgs,
  shouldRunPackageScript,
} from './run-workspace.mjs';

const repoRoot = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const kernel = `${repoRoot}/packages/kernel`;
const web = `${repoRoot}/apps/web`;

describe('run-workspace', () => {
  it('skips lint when src has no TypeScript files', () => {
    expect(shouldRunPackageScript('lint', '/tmp/pkg-empty')).toBe(false);
  });

  it('runs lint and typecheck when src contains a .ts file', () => {
    expect(shouldRunPackageScript('lint', kernel)).toBe(true);
    expect(shouldRunPackageScript('typecheck', kernel)).toBe(true);
  });

  it('rejects scripts other than lint and typecheck', () => {
    expect(shouldRunPackageScript('test', kernel)).toBe(false);
    expect(parseArgs(['test'])).toEqual({
      ok: false,
      message: 'run-workspace: expected lint or typecheck',
    });
  });

  it('parses concurrency and package filters from flags and the environment', () => {
    expect(parseArgs(['lint', '-j', '2', '--only', 'packages/a,apps/b'])).toEqual({
      ok: true,
      scriptName: 'lint',
      concurrency: 2,
      only: ['packages/a', 'apps/b'],
    });
    expect(parseArgs(['typecheck'], { AMBROSIO_WORKSPACE_CONCURRENCY: '3' })).toMatchObject({
      ok: true,
      concurrency: 3,
    });
    expect(parseArgs(['typecheck', '--concurrency=0'])).toMatchObject({ ok: false });
    expect(parseArgs(['typecheck', '--bogus'])).toMatchObject({ ok: false });
  });

  it('defaults to half the cores capped at four and never below one', () => {
    expect(defaultConcurrency(1)).toBe(1);
    expect(defaultConcurrency(6)).toBe(3);
    expect(defaultConcurrency(32)).toBe(4);
  });

  it('never runs more workers at once than the concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return n * 2;
    });
    expect(results).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBe(2);
  });

  it('returns non-zero when a package script fails and prints its output', async () => {
    const lines = [];
    const code = await main(
      ['lint'],
      {},
      {
        root: repoRoot,
        packages: [web, kernel],
        runner: async (_cmd, args) =>
          args[1] === web
            ? { status: 1, output: 'lint error in web\n' }
            : { status: 0, output: '' },
        log: (line) => lines.push(line),
      },
    );
    expect(code).toBe(1);
    expect(lines).toContain('lint error in web');
    expect(lines.at(-1)).toMatch(/lint failed in apps\/web/);
  });

  it('runs only the packages named by --only', async () => {
    const calls = [];
    const code = await main(
      ['typecheck', '--only', 'packages/kernel'],
      {},
      {
        root: repoRoot,
        packages: [web, kernel],
        runner: async (_cmd, args) => {
          calls.push(args[1]);
          return { status: 0, output: '> banner\n' };
        },
        log: () => {},
      },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([kernel]);
  });

  it('skips packages without runnable work and exits zero', async () => {
    const calls = [];
    const code = await main(
      ['typecheck'],
      {},
      {
        root: '/repo',
        packages: ['/repo/packages/a'],
        runner: async (...args) => {
          calls.push(args);
          return { status: 0, output: '' };
        },
        log: () => {},
      },
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('treats pnpm banners as empty output but keeps real diagnostics', () => {
    expect(hasMeaningfulOutput('\n> @ambrosio/kernel@ lint /x\n> eslint .\n\n')).toBe(false);
    expect(hasMeaningfulOutput('> eslint .\n  1:1  warning  Unused\n')).toBe(true);
  });

  it('lists workspace packages under packages and apps', () => {
    const pkgs = listWorkspacePackages(repoRoot);
    expect(pkgs.some((p) => p.endsWith('/packages/kernel'))).toBe(true);
    expect(pkgs.some((p) => p.endsWith('/apps/server'))).toBe(true);
  });
});

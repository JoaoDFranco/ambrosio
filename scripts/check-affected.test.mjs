// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  buildPlan,
  diffChangesImports,
  escalations,
  groupSteps,
  isPublicSurface,
  mergeChanges,
  parseArgs,
  parseNameStatus,
  resolveBase,
  rootDependenciesChanged,
  typecheckTargets,
} from './check-affected.mjs';

const workspace = [
  {
    dir: 'packages/kernel',
    name: '@x/kernel',
    deps: [],
    exportTargets: ['packages/kernel/src/index.ts'],
  },
  {
    dir: 'packages/app-kit',
    name: '@x/app-kit',
    deps: ['@x/kernel'],
    exportTargets: ['packages/app-kit/src/index.ts', 'packages/app-kit/src/testing/index.ts'],
  },
  {
    dir: 'packages/app-work',
    name: '@x/app-work',
    deps: ['@x/kernel', '@x/app-kit'],
    exportTargets: ['packages/app-work/src/index.ts'],
  },
  {
    dir: 'apps/server',
    name: '@x/server',
    deps: ['@x/kernel', '@x/app-kit', '@x/app-work'],
    exportTargets: [],
  },
  { dir: 'apps/web', name: '@x/web', deps: ['@x/kernel'], exportTargets: [] },
];

const modified = (...paths) => paths.map((path) => ({ path, status: 'modified' }));

function plan(changes, overrides = {}) {
  return buildPlan({
    changes,
    workspace,
    baseRef: 'origin/main',
    full: false,
    rootDepsChanged: false,
    importsChanged: false,
    skipDb: false,
    ...overrides,
  });
}

const stepNames = (result) => result.steps.map((step) => step.name);
const step = (result, name) => result.steps.find((s) => s.name === name);

describe('check-affected argument and git parsing', () => {
  it('parses base, full, plan, skip-db and jobs flags and rejects unknown ones', () => {
    expect(parseArgs(['--base', 'HEAD~2', '--full', '--plan', '--skip-db', '-j', '3'])).toEqual({
      ok: true,
      base: 'HEAD~2',
      full: true,
      plan: true,
      verbose: false,
      skipDb: true,
      jobs: 3,
    });
    expect(parseArgs(['--base'])).toMatchObject({ ok: false });
    expect(parseArgs(['--jobs', '0'])).toMatchObject({ ok: false });
    expect(parseArgs(['--nope'])).toMatchObject({ ok: false });
  });

  it('reads added, modified and deleted paths from NUL-separated name-status output', () => {
    expect(parseNameStatus('A\0new.ts\0M\0old.ts\0D\0gone.ts\0T\0link\0')).toEqual([
      { path: 'new.ts', status: 'added' },
      { path: 'old.ts', status: 'modified' },
      { path: 'gone.ts', status: 'deleted' },
      { path: 'link', status: 'modified' },
    ]);
  });

  it('adds untracked files as added and drops everything under .dev/', () => {
    const merged = mergeChanges(
      [
        { path: 'packages/kernel/src/a.ts', status: 'modified' },
        { path: '.dev/queue.json', status: 'modified' },
      ],
      ['packages/kernel/src/b.ts', '.dev/state/scratch.txt', 'packages/kernel/src/a.ts'],
    );
    expect(merged).toEqual([
      { path: 'packages/kernel/src/a.ts', status: 'modified' },
      { path: 'packages/kernel/src/b.ts', status: 'added' },
    ]);
  });

  it('prefers origin/main, falls back to HEAD~1, and fails for a missing explicit base', () => {
    const known = new Set(['HEAD~1^{commit}']);
    const runGit = (args) => {
      if (args[0] === 'rev-parse') return { ok: known.has(args[3]), stdout: '' };
      return { ok: true, stdout: 'abc123\n' };
    };
    expect(resolveBase(undefined, runGit)).toEqual({
      ok: true,
      baseRef: 'HEAD~1',
      mergeBase: 'abc123',
    });
    known.add('origin/main^{commit}');
    expect(resolveBase(undefined, runGit)).toMatchObject({ baseRef: 'origin/main' });
    expect(resolveBase('missing', runGit)).toMatchObject({ ok: false });
  });
});

describe('check-affected typecheck scoping', () => {
  it('checks touched packages and direct dependents but skips the server for internal changes', () => {
    const result = typecheckTargets(modified('packages/app-kit/src/internal.ts'), workspace);
    expect(result.touched).toEqual(['packages/app-kit']);
    expect(result.targets).toEqual(['packages/app-kit', 'packages/app-work']);
    expect(result.serverSkipped).toBe(true);
  });

  it('includes the server when a touched package changes an exports target, a port or package.json', () => {
    for (const path of [
      'packages/app-kit/src/index.ts',
      'packages/app-kit/src/testing/index.ts',
      'packages/app-work/src/ports/queue.ts',
      'packages/kernel/package.json',
    ]) {
      const result = typecheckTargets(modified(path), workspace);
      expect(result.targets).toContain('apps/server');
      expect(result.publicChange).toBe(true);
    }
  });

  it('always includes the server when the server itself changed', () => {
    const result = typecheckTargets(modified('apps/server/src/main.ts'), workspace);
    expect(result.targets).toEqual(['apps/server']);
    expect(result.serverSkipped).toBe(false);
  });

  it('recognises public surface files only within their own package', () => {
    const kernel = workspace[0];
    expect(isPublicSurface('packages/kernel/src/index.ts', kernel)).toBe(true);
    expect(isPublicSurface('packages/kernel/src/ports/clock.ts', kernel)).toBe(true);
    expect(isPublicSurface('packages/kernel/src/result.ts', kernel)).toBe(false);
  });
});

describe('check-affected change detection', () => {
  it('detects added or removed import, export-from, dynamic import and require lines', () => {
    expect(diffChangesImports("+import { a } from './a.js';")).toBe(true);
    expect(diffChangesImports("-} from '@x/kernel';")).toBe(true);
    expect(diffChangesImports("+export * from './b.js';")).toBe(true);
    expect(diffChangesImports("+const m = await import('./m.js');")).toBe(true);
    expect(diffChangesImports("+import './side-effect.js';")).toBe(true);
    expect(diffChangesImports('+++ b/x.ts\n+const value = 1;\n- return from;')).toBe(false);
  });

  it('treats root package.json as a dependency change only when dependency fields differ', () => {
    const before = { scripts: { a: '1' }, devDependencies: { x: '1' } };
    expect(rootDependenciesChanged(before, { ...before, scripts: { a: '2' } })).toBe(false);
    expect(rootDependenciesChanged(before, { ...before, devDependencies: { x: '2' } })).toBe(true);
    expect(rootDependenciesChanged(undefined, before)).toBe(true);
  });

  it('escalates only the parts of the suite a root configuration file affects', () => {
    expect(escalations(modified('eslint.config.js'), { rootDepsChanged: false })).toMatchObject({
      lint: 'eslint.config.js changed',
      typecheck: null,
      test: null,
    });
    expect(escalations(modified('pnpm-lock.yaml'), { rootDepsChanged: false })).toMatchObject({
      lint: 'lockfile changed',
      typecheck: 'lockfile changed',
      test: 'lockfile changed',
      depcruise: true,
    });
    expect(escalations(modified('package.json'), { rootDepsChanged: false })).toMatchObject({
      lint: null,
      typecheck: null,
      test: null,
    });
  });
});

describe('check-affected plan', () => {
  it('lints only existing changed JS and TS files and runs related tests for workspace files', () => {
    const result = plan([
      { path: 'packages/kernel/src/a.ts', status: 'modified' },
      { path: 'packages/kernel/src/gone.ts', status: 'deleted' },
      { path: 'docs/readme.md', status: 'modified' },
    ]);
    expect(step(result, 'lint')?.args.slice(-2)).toEqual(['--', 'packages/kernel/src/a.ts']);
    expect(step(result, 'test:related')?.args).toContain('packages/kernel/src/a.ts');
    expect(step(result, 'test:related')?.args).not.toContain('docs/readme.md');
    expect(stepNames(result)).not.toContain('test:db');
    expect(result.skipped.map((s) => s.name)).toContain('depcruise');
  });

  it('runs database tests whenever db/ or the postgres adapter changed, and they need the database', () => {
    for (const path of ['db/migrations/V010__x.sql', 'packages/adapters/src/postgres/db.ts']) {
      const result = plan(modified(path));
      expect(step(result, 'test:db')).toMatchObject({ needsDatabase: true, serialGroup: 'vitest' });
    }
    const skipped = plan(modified('db/migrations/V010__x.sql'), { skipDb: true });
    expect(stepNames(skipped)).not.toContain('test:db');
    expect(skipped.skipped.map((s) => s.name)).toContain('test:db');
  });

  it('typechecks db/migrations TypeScript only when it changed', () => {
    expect(stepNames(plan(modified('db/migrations/V001__platform.test.ts')))).toContain(
      'typecheck:db-migrations',
    );
    expect(stepNames(plan(modified('db/migrations/V001__platform.sql')))).not.toContain(
      'typecheck:db-migrations',
    );
  });

  it('runs whole vitest projects only for touched scripts, core pack and org pack directories', () => {
    const result = plan(modified('scripts/check-stubs.mjs', 'packs/core/pack.yaml'));
    expect(step(result, 'test:projects')?.args).toEqual([
      'node_modules/vitest/vitest.mjs',
      'run',
      '--project',
      'root-scripts',
      '--project',
      'packs-core',
    ]);
    expect(stepNames(plan(modified('docs/a.md')))).not.toContain('test:projects');
  });

  it('runs depcruise when imports changed and always runs the repository guards with the base ref', () => {
    const result = plan(modified('packages/kernel/src/a.ts'), { importsChanged: true });
    expect(stepNames(result)).toContain('depcruise');
    expect(step(result, 'check:migrations')?.args).toEqual([
      'scripts/lint-migrations.mjs',
      '--base',
      'origin/main',
    ]);
    for (const name of [
      'check:identifiers',
      'check:stubs',
      'check:references',
      'check:spdx',
      'check:zero-jira-core',
      'check:oss-licenses',
    ]) {
      expect(stepNames(result)).toContain(name);
    }
    expect(step(result, 'check:zero-jira-core')?.args).toEqual([
      'scripts/check-zero-jira-core.mjs',
      '--base',
      'origin/main',
    ]);
  });

  it('runs the complete package scripts in full mode', () => {
    const result = plan([], { full: true });
    expect(stepNames(result).slice(0, 4)).toEqual(['lint', 'typecheck', 'test', 'depcruise']);
    expect(step(result, 'test')).toMatchObject({ command: 'pnpm', needsDatabase: true });
  });

  it('runs the schema-qualification lint in full mode and when adapters or migrations changed', () => {
    expect(step(plan([], { full: true }), 'check:qualified-sql')).toMatchObject({
      command: 'node',
      args: ['scripts/check-qualified-sql.mjs'],
      reason: '--full',
    });
    for (const path of [
      'packages/adapters/src/secrets/keychain.ts',
      'packages/adapters/src/postgres/role-pools.ts',
      'db/migrations/R__roles_and_grants.sql',
      'db/migrations/V016__learning_card_revision_binding.sql',
      'scripts/check-qualified-sql.mjs',
    ]) {
      expect(stepNames(plan(modified(path)))).toContain('check:qualified-sql');
    }
  });

  it('skips the schema-qualification lint when neither adapters nor migrations changed', () => {
    expect(stepNames(plan(modified('packages/kernel/src/a.ts', 'docs/a.md')))).not.toContain(
      'check:qualified-sql',
    );
  });

  it('runs the barrel and graph steps for tools, barrels and adapter subpath barrels', () => {
    const expected = ['check:barrels', 'test:tools', 'check:graph'];
    for (const path of [
      'tools/barrels.py',
      'tools/other_tool.py',
      'packages/kernel/src/index.ts',
      'packages/app-work/src/testing/index.ts',
      'packages/adapters/src/postgres/index.ts',
      'packages/kernel/package.json',
    ]) {
      expect(stepNames(plan(modified(path)))).toEqual(expect.arrayContaining(expected));
    }
  });

  it('skips the barrel and graph steps for unrelated changes unless the run is full', () => {
    const names = stepNames(plan(modified('packages/kernel/src/a.ts', 'docs/a.md')));
    for (const name of ['check:barrels', 'test:tools', 'check:graph']) {
      expect(names).not.toContain(name);
    }
    expect(stepNames(plan(modified('docs/a.md'), { full: true }))).toEqual(
      expect.arrayContaining(['check:barrels', 'test:tools', 'check:graph']),
    );
  });

  it('groups serial steps into one task and schedules heavy tasks first', () => {
    const tasks = groupSteps([
      { name: 'guard', command: 'node', args: [], reason: '' },
      { name: 'a', command: 'node', args: [], heavy: true, serialGroup: 'vitest', reason: '' },
      { name: 'lint', command: 'node', args: [], heavy: true, reason: '' },
      { name: 'b', command: 'node', args: [], serialGroup: 'vitest', reason: '' },
    ]);
    expect(tasks.map((task) => task.map((s) => s.name))).toEqual([['a', 'b'], ['lint'], ['guard']]);
  });
});

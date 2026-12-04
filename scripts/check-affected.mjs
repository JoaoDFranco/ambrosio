// SPDX-License-Identifier: Apache-2.0
// Scoped verification for the files changed since a base ref: lint the changed files, typecheck
// the touched packages and their direct dependents, run the related tests, and run the fast
// repository-wide guards. `--full` runs the complete pre-handoff suite instead.
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';

import { listWorkspacePackages, mapWithConcurrency, spawnBuffered } from './run-workspace.mjs';

const EXCLUDED_PREFIXES = ['.dev/'];
const LINT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.tsx'];
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DB_PREFIXES = ['db/', 'docker/postgres/', 'packages/adapters/src/postgres/'];
// Paths whose SQL the schema-qualification lint reads: adapter sources and migrations.
const QUALIFIED_SQL_PREFIXES = ['packages/adapters/', 'db/migrations/'];
const QUALIFIED_SQL_SCRIPT = 'scripts/check-qualified-sql.mjs';
const SERVER_DIR = 'apps/server';
// Root package.json fields whose change alters installed dependencies or the toolchain.
const ROOT_DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'pnpm',
  'packageManager',
  'engines',
];
// Vitest projects that only run as a whole, and only when their directory changes.
const PROJECT_DIRS = [
  { project: 'root-scripts', prefix: 'scripts/' },
  { project: 'packs-core', prefix: 'packs/core/' },
];
const RELATED_PROJECTS = ['packages', 'apps', 'apps-web'];
const DEPENDENCY_LINE = /(?:\bfrom\s*['"]|\bimport\s*['"(]|\brequire\s*\()/;

/**
 * @typedef {{ path: string, status: 'added' | 'modified' | 'deleted' }} ChangedFile
 * @typedef {{ dir: string, name: string, deps: string[], exportTargets: string[] }} WorkspacePackage
 * @typedef {{ name: string, command: string, args: string[], heavy?: boolean, needsDatabase?: boolean, serialGroup?: string, reason: string }} Step
 * @typedef {{ name: string, reason: string }} SkippedStep
 */

/**
 * @param {string[]} argv
 * @returns {{ ok: true, base: string | undefined, full: boolean, plan: boolean, verbose: boolean, skipDb: boolean, jobs: number | undefined } | { ok: false, message: string }}
 */
export function parseArgs(argv) {
  const out = {
    base: undefined,
    full: false,
    plan: false,
    verbose: false,
    skipDb: false,
    jobs: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base') {
      const value = argv[++i];
      if (!value) return { ok: false, message: 'check-affected: --base needs a ref' };
      out.base = value;
    } else if (arg?.startsWith('--base=')) {
      out.base = arg.slice('--base='.length);
    } else if (arg === '--full') {
      out.full = true;
    } else if (arg === '--plan') {
      out.plan = true;
    } else if (arg === '--verbose' || arg === '-v') {
      out.verbose = true;
    } else if (arg === '--skip-db') {
      out.skipDb = true;
    } else if (arg === '--jobs' || arg === '-j') {
      out.jobs = Number(argv[++i]);
      if (!Number.isInteger(out.jobs) || out.jobs < 1) {
        return { ok: false, message: 'check-affected: --jobs must be a positive integer' };
      }
    } else {
      return { ok: false, message: `check-affected: unknown argument ${arg}` };
    }
  }
  return { ok: true, ...out };
}

/** @param {string} path */
export function isExcludedPath(path) {
  return EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Parses `git diff --name-status -z --no-renames` output.
 * @param {string} text
 * @returns {ChangedFile[]}
 */
export function parseNameStatus(text) {
  const parts = text.split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i]?.[0];
    const path = parts[i + 1];
    if (!path) continue;
    const status = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    out.push({ path, status });
  }
  return out;
}

/**
 * Merges tracked changes with untracked files, dropping excluded paths and duplicates.
 * @param {ChangedFile[]} tracked
 * @param {string[]} untracked
 * @returns {ChangedFile[]}
 */
export function mergeChanges(tracked, untracked) {
  const byPath = new Map();
  for (const change of tracked) byPath.set(change.path, change);
  for (const path of untracked) if (!byPath.has(path)) byPath.set(path, { path, status: 'added' });
  return [...byPath.values()]
    .filter((change) => !isExcludedPath(change.path))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * @param {string} root
 * @returns {WorkspacePackage[]}
 */
export function readWorkspace(root) {
  return listWorkspacePackages(root).map((absDir) => {
    const dir = absDir.slice(root.length + 1);
    const manifest = JSON.parse(readFileSync(join(absDir, 'package.json'), 'utf8'));
    const deps = Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    });
    const exportTargets = collectExportTargets(manifest.exports).map(
      (target) => `${dir}/${target.replace(/^\.\//, '')}`,
    );
    return { dir, name: manifest.name ?? dir, deps, exportTargets };
  });
}

/** @param {unknown} exportsField */
function collectExportTargets(exportsField) {
  if (typeof exportsField === 'string') return [exportsField];
  if (!exportsField || typeof exportsField !== 'object') return [];
  return Object.values(exportsField).flatMap((value) => collectExportTargets(value));
}

/**
 * @param {string} path
 * @param {WorkspacePackage[]} workspace
 */
export function packageForPath(path, workspace) {
  return workspace.find((pkg) => path.startsWith(`${pkg.dir}/`));
}

/**
 * True when a change alters what other packages can import: package.json, an `exports` target
 * or a file under `src/ports/`.
 * @param {string} path
 * @param {WorkspacePackage} pkg
 */
export function isPublicSurface(path, pkg) {
  if (path === `${pkg.dir}/package.json`) return true;
  if (pkg.exportTargets.includes(path)) return true;
  return path.startsWith(`${pkg.dir}/src/ports/`);
}

/**
 * Touched packages plus their direct workspace dependents. `apps/server` is dropped unless it
 * was touched itself or a touched package changed its public surface.
 * @param {ChangedFile[]} changes
 * @param {WorkspacePackage[]} workspace
 * @returns {{ touched: string[], targets: string[], publicChange: boolean, serverSkipped: boolean }}
 */
export function typecheckTargets(changes, workspace) {
  const touched = new Set();
  let publicChange = false;
  for (const change of changes) {
    const pkg = packageForPath(change.path, workspace);
    if (!pkg) continue;
    touched.add(pkg.dir);
    if (isPublicSurface(change.path, pkg)) publicChange = true;
  }
  const targets = new Set(touched);
  const touchedNames = new Set(
    workspace.filter((pkg) => touched.has(pkg.dir)).map((pkg) => pkg.name),
  );
  for (const pkg of workspace) {
    if (pkg.deps.some((dep) => touchedNames.has(dep))) targets.add(pkg.dir);
  }
  let serverSkipped = false;
  if (!touched.has(SERVER_DIR) && !publicChange && targets.has(SERVER_DIR)) {
    targets.delete(SERVER_DIR);
    serverSkipped = true;
  }
  return {
    touched: [...touched].sort(),
    targets: [...targets].sort(),
    publicChange,
    serverSkipped,
  };
}

/**
 * True when a unified diff adds or removes an import, export-from or require line.
 * @param {string} diff
 */
export function diffChangesImports(diff) {
  return diff
    .split('\n')
    .some(
      (line) =>
        (line.startsWith('+') || line.startsWith('-')) &&
        !line.startsWith('+++') &&
        !line.startsWith('---') &&
        DEPENDENCY_LINE.test(line),
    );
}

/**
 * @param {Record<string, unknown> | undefined} before
 * @param {Record<string, unknown> | undefined} after
 */
export function rootDependenciesChanged(before, after) {
  if (!before || !after) return true;
  return ROOT_DEPENDENCY_FIELDS.some(
    (field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null),
  );
}

/**
 * Decides which parts of the suite a root configuration change forces to run in full.
 * @param {ChangedFile[]} changes
 * @param {{ rootDepsChanged: boolean }} facts
 * @returns {{ lint: string | null, typecheck: string | null, test: string | null, rootTsc: boolean, depcruise: boolean }}
 */
export function escalations(changes, facts) {
  const paths = new Set(changes.map((change) => change.path));
  const lockfile = paths.has('pnpm-lock.yaml') || paths.has('pnpm-workspace.yaml');
  const deps = paths.has('package.json') && facts.rootDepsChanged;
  const why = (...reasons) => reasons.filter(Boolean).join(', ') || null;
  return {
    lint: why(
      paths.has('eslint.config.js') && 'eslint.config.js changed',
      lockfile && 'lockfile changed',
    ),
    typecheck: why(
      paths.has('tsconfig.base.json') && 'tsconfig.base.json changed',
      lockfile && 'lockfile changed',
      deps && 'root dependencies changed',
    ),
    test: why(
      paths.has('vitest.config.ts') && 'vitest.config.ts changed',
      lockfile && 'lockfile changed',
      deps && 'root dependencies changed',
    ),
    rootTsc: paths.has('tsconfig.json') || paths.has('vitest.config.ts'),
    depcruise: paths.has('.dependency-cruiser.cjs') || lockfile,
  };
}

const BARREL_PATH =
  /^packages\/[^/]+\/src\/(index|testing\/index)\.ts$|^packages\/adapters\/src\/[a-z-]+\/index\.ts$|^packages\/[^/]+\/package\.json$/;

/**
 * Barrel and monorepo graph checks when barrel files, package exports, or the tools changed.
 * @param {ChangedFile[]} changes
 * @param {boolean} full
 * @returns {Step[]}
 */
function barrelsAndGraphSteps(changes, full) {
  const touched = changes.some(
    (change) =>
      change.path.startsWith('tools/') ||
      change.path === 'scripts/verify-v2-monorepo-graph.mjs' ||
      change.path === 'scripts/verify-v2-monorepo-graph.test.mjs' ||
      BARREL_PATH.test(change.path),
  );
  if (!full && !touched) return [];
  const why = full ? '--full' : 'barrels, package exports, or graph tooling changed';
  return [
    {
      name: 'check:barrels',
      command: 'pnpm',
      args: ['run', '--silent', 'check:barrels'],
      reason: why,
    },
    {
      name: 'test:tools',
      command: 'pnpm',
      args: ['run', '--silent', 'test:tools'],
      reason: why,
    },
    {
      name: 'check:graph',
      command: 'pnpm',
      args: ['run', '--silent', 'check:graph'],
      heavy: true,
      serialGroup: 'static',
      reason: why,
    },
  ];
}

/**
 * The schema-qualification lint runs in full mode and whenever adapter sources, migrations or the
 * lint itself changed.
 * @param {ChangedFile[]} changes
 * @param {boolean} full
 * @returns {Step[]}
 */
function qualifiedSqlSteps(changes, full) {
  const touched = changes.some(
    (change) =>
      change.path === QUALIFIED_SQL_SCRIPT ||
      QUALIFIED_SQL_PREFIXES.some((prefix) => change.path.startsWith(prefix)),
  );
  if (!full && !touched) return [];
  return [
    {
      name: 'check:qualified-sql',
      command: 'node',
      args: [QUALIFIED_SQL_SCRIPT],
      reason: full ? '--full' : 'adapter sources or database migrations changed',
    },
  ];
}

/**
 * Builds the ordered step list from the change set. Pure: all repository facts are passed in.
 * @param {{
 *   changes: ChangedFile[],
 *   workspace: WorkspacePackage[],
 *   baseRef: string,
 *   full: boolean,
 *   rootDepsChanged: boolean,
 *   importsChanged: boolean,
 *   skipDb: boolean,
 * }} input
 * @returns {{ steps: Step[], skipped: SkippedStep[], notes: string[] }}
 */
export function buildPlan(input) {
  const { changes, workspace, baseRef, full, skipDb } = input;
  const steps = [];
  const skipped = [];
  const notes = [];
  const pnpm = (name, script, reason, extra = {}) =>
    steps.push({
      name,
      command: 'pnpm',
      args: ['run', '--silent', script],
      heavy: true,
      reason,
      ...extra,
    });
  const vitest = ['node_modules/vitest/vitest.mjs'];

  if (full) {
    pnpm('lint', 'lint', '--full', { serialGroup: 'static' });
    pnpm('typecheck', 'typecheck', '--full', { serialGroup: 'static' });
    pnpm('test', 'test', '--full', { needsDatabase: !skipDb });
    pnpm('depcruise', 'depcruise', '--full');
  } else {
    const esc = escalations(changes, { rootDepsChanged: input.rootDepsChanged });
    const existing = changes.filter((change) => change.status !== 'deleted');

    const lintFiles = existing
      .map((change) => change.path)
      .filter((path) => LINT_EXTENSIONS.some((ext) => path.endsWith(ext)));
    if (esc.lint) pnpm('lint', 'lint', esc.lint);
    else if (lintFiles.length > 0) {
      steps.push({
        name: 'lint',
        command: 'node',
        args: ['node_modules/eslint/bin/eslint.js', '--no-warn-ignored', '--', ...lintFiles],
        heavy: true,
        reason: `${lintFiles.length} changed file(s)`,
      });
    } else skipped.push({ name: 'lint', reason: 'no changed JS/TS files' });

    if (esc.typecheck) pnpm('typecheck', 'typecheck', esc.typecheck);
    else {
      const tc = typecheckTargets(changes, workspace);
      if (tc.serverSkipped) {
        notes.push(
          `${SERVER_DIR} typecheck skipped: not touched and no public package surface changed`,
        );
      }
      if (tc.targets.length > 0) {
        steps.push({
          name: 'typecheck',
          command: 'node',
          args: ['scripts/run-workspace.mjs', 'typecheck', '--only', tc.targets.join(',')],
          heavy: true,
          reason: `touched ${tc.touched.length} package(s), checking ${tc.targets.length} with direct dependents`,
        });
      } else skipped.push({ name: 'typecheck', reason: 'no workspace package touched' });
      if (esc.rootTsc) {
        steps.push({
          name: 'typecheck:root',
          command: 'node',
          args: ['node_modules/typescript/bin/tsc', '--noEmit'],
          reason: 'root tsconfig.json or vitest.config.ts changed',
        });
      }
      if (
        existing.some(
          (change) =>
            /^db\/migrations\/.+\.ts$/.test(change.path) ||
            change.path === 'db/migrations/tsconfig.json',
        )
      ) {
        steps.push({
          name: 'typecheck:db-migrations',
          command: 'node',
          args: [
            'node_modules/typescript/bin/tsc',
            '--noEmit',
            '-p',
            'db/migrations/tsconfig.json',
            '--incremental',
            '--tsBuildInfoFile',
            'node_modules/.cache/tsbuildinfo/db-migrations.tsbuildinfo',
          ],
          reason: 'db/migrations TypeScript changed',
        });
      }
    }

    if (esc.test) pnpm('test', 'test', esc.test, { needsDatabase: !skipDb });
    else {
      const related = existing
        .map((change) => change.path)
        .filter((path) => path !== 'package.json')
        .filter((path) => workspace.some((pkg) => path.startsWith(`${pkg.dir}/`)));
      if (related.length > 0) {
        steps.push({
          name: 'test:related',
          command: 'node',
          args: [
            ...vitest,
            'related',
            '--run',
            '--passWithNoTests',
            ...RELATED_PROJECTS.flatMap((project) => ['--project', project]),
            ...related,
          ],
          heavy: true,
          serialGroup: 'vitest',
          reason: `tests importing ${related.length} changed workspace file(s)`,
        });
      } else skipped.push({ name: 'test:related', reason: 'no workspace package files changed' });

      const projects = PROJECT_DIRS.filter(({ prefix }) =>
        changes.some((change) => change.path.startsWith(prefix)),
      ).map(({ project }) => project);
      if (projects.length > 0) {
        steps.push({
          name: 'test:projects',
          command: 'node',
          args: [...vitest, 'run', ...projects.flatMap((project) => ['--project', project])],
          serialGroup: 'vitest',
          reason: `touched ${projects.join(', ')}`,
        });
      }

      const dbTouched = changes.some((change) =>
        DB_PREFIXES.some((prefix) => change.path.startsWith(prefix)),
      );
      if (dbTouched && skipDb) {
        skipped.push({ name: 'test:db', reason: 'database paths changed but --skip-db was given' });
      } else if (dbTouched) {
        steps.push({
          name: 'test:db',
          command: 'node',
          args: [
            ...vitest,
            'run',
            '--project',
            'db-migrations',
            '--project',
            'packages',
            'db/migrations',
            'packages/adapters/src/postgres',
          ],
          heavy: true,
          needsDatabase: true,
          serialGroup: 'vitest',
          reason: 'database migrations or the postgres adapter changed',
        });
      }
    }

    const depcruiseWhy = esc.depcruise
      ? 'dependency rules or lockfile changed'
      : input.importsChanged
        ? 'imports or files changed under packages/ or apps/'
        : null;
    if (depcruiseWhy) {
      steps.push({
        name: 'depcruise',
        command: 'node',
        args: [
          'node_modules/dependency-cruiser/bin/dependency-cruise.mjs',
          '--config',
          '.dependency-cruiser.cjs',
          'packages',
          'apps',
        ],
        reason: depcruiseWhy,
      });
    } else
      skipped.push({
        name: 'depcruise',
        reason: 'no import lines or files changed under packages/ or apps/',
      });
  }

  steps.push(
    {
      name: 'check:identifiers',
      command: 'node',
      args: ['scripts/check-identifiers.mjs'],
      reason: 'always',
    },
    {
      name: 'check:migrations',
      command: 'node',
      args: ['scripts/lint-migrations.mjs', '--base', baseRef],
      reason: 'always',
    },
    ...qualifiedSqlSteps(changes, full),
    ...barrelsAndGraphSteps(changes, full),
    {
      name: 'check:stubs',
      command: 'node',
      args: ['scripts/check-no-stubs.mjs'],
      reason: 'always',
    },
    {
      name: 'check:references',
      command: 'node',
      args: ['scripts/check-references.mjs'],
      reason: 'always',
    },
    {
      name: 'check:spdx',
      command: 'node',
      args: ['scripts/check-spdx-headers.mjs'],
      reason: 'always',
    },
    {
      name: 'check:zero-jira-core',
      command: 'node',
      args: ['scripts/check-zero-jira-core.mjs', '--base', baseRef],
      reason: 'always',
    },
    {
      name: 'check:oss-licenses',
      command: 'node',
      args: ['scripts/check-oss-licenses.mjs'],
      reason: 'always',
    },
  );
  return { steps, skipped, notes };
}

/**
 * @param {string[]} args
 * @param {string} cwd
 * @returns {{ ok: boolean, stdout: string }}
 */
function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, stdout: result.stdout ?? '' };
}

/**
 * Resolves the base ref and the merge base the diff is taken against.
 * @param {string | undefined} requested
 * @param {(args: string[]) => { ok: boolean, stdout: string }} runGit
 * @returns {{ ok: true, baseRef: string, mergeBase: string } | { ok: false, message: string }}
 */
export function resolveBase(requested, runGit) {
  const candidates = requested ? [requested] : ['origin/main', 'HEAD~1'];
  for (const ref of candidates) {
    if (!runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) continue;
    const mergeBase = runGit(['merge-base', 'HEAD', ref]);
    return { ok: true, baseRef: ref, mergeBase: mergeBase.ok ? mergeBase.stdout.trim() : ref };
  }
  if (requested) return { ok: false, message: `check-affected: base ref ${requested} not found` };
  return { ok: true, baseRef: 'HEAD', mergeBase: EMPTY_TREE };
}

/**
 * Reads `.env` into a plain object without touching `process.env`.
 * @param {string} root
 */
export function readDotEnv(root) {
  const file = join(root, '.env');
  if (!existsSync(file)) return {};
  return parseEnv(readFileSync(file, 'utf8'));
}

/**
 * Groups steps into tasks for the worker pool: steps sharing a serialGroup run one after
 * another in a single task; heavy tasks are scheduled first.
 * @param {Step[]} steps
 * @returns {Step[][]}
 */
export function groupSteps(steps) {
  const groups = new Map();
  const tasks = [];
  for (const step of steps) {
    if (step.serialGroup) {
      const existing = groups.get(step.serialGroup);
      if (existing) {
        existing.push(step);
        continue;
      }
      const group = [step];
      groups.set(step.serialGroup, group);
      tasks.push(group);
    } else {
      tasks.push([step]);
    }
  }
  const heavy = (task) => task.some((step) => step.heavy);
  return [...tasks.filter(heavy), ...tasks.filter((task) => !heavy(task))];
}

/** @param {number} ms */
function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @param {{ root?: string, runner?: typeof spawnBuffered, log?: (line: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function main(argv = [], env = process.env, options = {}) {
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const runner = options.runner ?? spawnBuffered;
  const root = options.root ?? process.cwd();
  const started = Date.now();
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    log(parsed.message);
    return 2;
  }
  const runGit = (args) => git(args, root);
  const base = resolveBase(parsed.base, runGit);
  if (!base.ok) {
    log(base.message);
    return 2;
  }

  const diff = runGit(['diff', '--name-status', '-z', '--no-renames', base.mergeBase]);
  const untracked = runGit(['ls-files', '--others', '--exclude-standard', '-z']);
  if (!diff.ok || !untracked.ok) {
    log('check-affected: git could not list changed files');
    return 2;
  }
  const changes = mergeChanges(
    parseNameStatus(diff.stdout),
    untracked.stdout.split('\0').filter(Boolean),
  );
  const workspace = readWorkspace(root);

  let rootDepsChanged = false;
  if (changes.some((change) => change.path === 'package.json')) {
    const before = runGit(['show', `${base.mergeBase}:package.json`]);
    rootDepsChanged = rootDependenciesChanged(
      before.ok ? JSON.parse(before.stdout) : undefined,
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')),
    );
  }

  const workspaceTs = changes.filter((change) =>
    /^(?:packages|apps)\/[^/]+\/.+\.(?:ts|tsx)$/.test(change.path),
  );
  let importsChanged =
    workspaceTs.some((change) => change.status !== 'modified') ||
    changes.some((change) => /^(?:packages|apps)\/[^/]+\/package\.json$/.test(change.path));
  if (!importsChanged) {
    const modified = workspaceTs.map((change) => change.path);
    if (modified.length > 0) {
      const patch = runGit(['diff', '-U0', base.mergeBase, '--', ...modified]);
      importsChanged = !patch.ok || diffChangesImports(patch.stdout);
    }
  }

  const plan = buildPlan({
    changes,
    workspace,
    baseRef: base.baseRef,
    full: parsed.full,
    rootDepsChanged,
    importsChanged,
    skipDb: parsed.skipDb,
  });

  log(
    `check-affected: base ${base.baseRef} (merge base ${base.mergeBase.slice(0, 12)}), ` +
      `${changes.length} changed file(s) outside .dev/${parsed.full ? ', full mode' : ''}`,
  );
  for (const note of plan.notes) log(`check-affected: ${note}`);
  for (const step of plan.steps) log(`  plan  ${step.name.padEnd(24)} ${step.reason}`);
  for (const step of plan.skipped) log(`  skip  ${step.name.padEnd(24)} ${step.reason}`);
  if (parsed.plan) return 0;

  const childEnv = { ...readDotEnv(root), ...env };
  const jobs = parsed.jobs ?? Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)));
  const runStep = async (step) => {
    const t0 = Date.now();
    if (step.needsDatabase && !childEnv.AMBROSIO_TEST_DATABASE_URL) {
      const output =
        'AMBROSIO_TEST_DATABASE_URL is not set in the environment or .env; run ' +
        '.cursor/cloud-agent-start.sh to provision the local test database, or pass --skip-db.';
      log(`\n--- ${step.name} FAILED (0.0s)\n${output}`);
      return { step, status: 1, ms: 0 };
    }
    const result = await runner(step.command, step.args, { env: childEnv });
    const ms = Date.now() - t0;
    const verdict = result.status === 0 ? 'passed' : `FAILED (exit ${result.status})`;
    if (result.status !== 0 || parsed.verbose) {
      log(`\n--- ${step.name} ${verdict} (${seconds(ms)})\n${result.output.trimEnd()}`);
    } else {
      log(`check-affected: ${step.name} passed (${seconds(ms)})`);
    }
    return { step, status: result.status, ms };
  };
  const results = (
    await mapWithConcurrency(groupSteps(plan.steps), jobs, async (group) => {
      const out = [];
      for (const step of group) out.push(await runStep(step));
      return out;
    })
  ).flat();

  const byName = new Map(results.map((r) => [r.step.name, r]));
  log('\ncheck-affected summary');
  for (const step of plan.steps) {
    const r = byName.get(step.name);
    if (!r) continue;
    log(
      `  ${(r.status === 0 ? 'PASS' : 'FAIL').padEnd(5)} ${step.name.padEnd(24)} ${seconds(r.ms).padStart(7)}`,
    );
  }
  for (const step of plan.skipped)
    log(`  SKIP  ${step.name.padEnd(24)} ${'-'.padStart(7)}  ${step.reason}`);
  const failed = results.filter((r) => r.status !== 0);
  log(
    `  total wall time ${seconds(Date.now() - started)}${failed.length ? `, ${failed.length} failed` : ''}`,
  );
  return failed.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}

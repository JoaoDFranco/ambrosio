// SPDX-License-Identifier: Apache-2.0
// Run a package script (lint or typecheck) across workspace packages that have sources to check.
// Packages run concurrently with bounded parallelism; each package's output is buffered and
// printed as one block so parallel logs stay readable.
import { pathToFileURL } from 'node:url';
import { readdirSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const WORKSPACE_ROOTS = ['packages', 'apps'];
const SCRIPTS = ['lint', 'typecheck'];
// Default chosen: half the cores, at most four, keeps typed ESLint and tsc within memory limits.
const MAX_DEFAULT_CONCURRENCY = 4;

/**
 * @param {string} scriptName
 * @param {string} packageDir
 */
export function shouldRunPackageScript(scriptName, packageDir) {
  if (!SCRIPTS.includes(scriptName)) return false;
  const srcDir = join(packageDir, 'src');
  if (!statSync(srcDir, { throwIfNoEntry: false })?.isDirectory()) return false;
  return hasMatchingFile(srcDir, (name) => name.endsWith('.ts') || name.endsWith('.tsx'));
}

function hasMatchingFile(dir, predicate) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (hasMatchingFile(path, predicate)) return true;
    } else if (predicate(entry.name)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} root
 * @param {(dir: string) => boolean} hasPackageJson
 */
export function listWorkspacePackages(
  root,
  hasPackageJson = (dir) =>
    statSync(join(dir, 'package.json'), { throwIfNoEntry: false })?.isFile(),
) {
  const out = [];
  for (const top of WORKSPACE_ROOTS) {
    const base = join(root, top);
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const name of readdirSync(base)) {
      const dir = join(base, name);
      if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() && hasPackageJson(dir)) {
        out.push(dir);
      }
    }
  }
  return out.sort();
}

/** @param {number} cpus */
export function defaultConcurrency(cpus = availableParallelism()) {
  return Math.max(1, Math.min(MAX_DEFAULT_CONCURRENCY, Math.floor(cpus / 2)));
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ ok: true, scriptName: string, concurrency: number | undefined, only: string[] } | { ok: false, message: string }}
 */
export function parseArgs(argv, env = {}) {
  const [scriptName, ...rest] = argv;
  if (!scriptName || !SCRIPTS.includes(scriptName)) {
    return { ok: false, message: 'run-workspace: expected lint or typecheck' };
  }
  let concurrency = env.AMBROSIO_WORKSPACE_CONCURRENCY
    ? Number(env.AMBROSIO_WORKSPACE_CONCURRENCY)
    : undefined;
  const only = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--concurrency' || arg === '-j') {
      concurrency = Number(rest[++i]);
    } else if (arg?.startsWith('--concurrency=')) {
      concurrency = Number(arg.slice('--concurrency='.length));
    } else if (arg === '--only') {
      only.push(...(rest[++i] ?? '').split(',').filter(Boolean));
    } else if (arg?.startsWith('--only=')) {
      only.push(...arg.slice('--only='.length).split(',').filter(Boolean));
    } else {
      return { ok: false, message: `run-workspace: unknown argument ${arg}` };
    }
  }
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    return { ok: false, message: 'run-workspace: --concurrency must be a positive integer' };
  }
  return { ok: true, scriptName, concurrency, only };
}

/**
 * Spawns `pnpm --dir <dir> run <script>` and resolves with its exit status and combined output.
 * @param {string} command
 * @param {string[]} args
 * @param {{ env: NodeJS.ProcessEnv }} options
 * @returns {Promise<{ status: number, output: string }>}
 */
export function spawnBuffered(command, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (error) => {
      chunks.push(Buffer.from(`${error.message}\n`));
      resolvePromise({ status: 1, output: Buffer.concat(chunks).toString('utf8') });
    });
    child.on('close', (code) => {
      resolvePromise({ status: code ?? 1, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

/**
 * True when output contains more than pnpm's `> package script` banner.
 * @param {string} output
 */
export function hasMeaningfulOutput(output) {
  return output.split('\n').some((line) => line.trim() !== '' && !line.startsWith('> '));
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(/** @type {T} */ (items[index]));
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @param {{ root?: string, runner?: typeof spawnBuffered, packages?: string[], log?: (line: string) => void, cpus?: number }} [options]
 * @returns {Promise<number>}
 */
export async function main(argv = [], env = process.env, options = {}) {
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const parsed = parseArgs(argv, env);
  if (!parsed.ok) {
    log(parsed.message);
    return 2;
  }
  const { scriptName } = parsed;
  const root = options.root ?? env.INIT_CWD ?? process.cwd();
  const runner = options.runner ?? spawnBuffered;
  const concurrency = parsed.concurrency ?? defaultConcurrency(options.cpus);
  let packages = options.packages ?? listWorkspacePackages(root);
  if (parsed.only.length > 0) {
    const wanted = new Set(parsed.only.map((dir) => resolve(root, dir)));
    packages = packages.filter((dir) => wanted.has(resolve(root, dir)));
  }

  const runnable = [];
  for (const dir of packages) {
    if (shouldRunPackageScript(scriptName, dir)) runnable.push(dir);
    else log(`run-workspace: skip ${relative(root, dir) || dir} (${scriptName})`);
  }
  if (runnable.length === 0) {
    log(`run-workspace: no packages ran ${scriptName}`);
    return 0;
  }
  log(`run-workspace: ${scriptName} ${runnable.length} package(s), concurrency ${concurrency}`);

  const started = Date.now();
  const results = await mapWithConcurrency(runnable, concurrency, async (dir) => {
    const t0 = Date.now();
    const result = await runner('pnpm', ['--dir', dir, 'run', scriptName], { env });
    const seconds = ((Date.now() - t0) / 1000).toFixed(1);
    const label = relative(root, dir) || dir;
    const verdict = result.status === 0 ? 'ok' : `FAILED (exit ${result.status})`;
    if (result.status !== 0 || hasMeaningfulOutput(result.output)) log(result.output.trimEnd());
    log(`run-workspace: ${verdict} ${label} (${scriptName}, ${seconds}s)`);
    return { label, status: result.status };
  });

  const failed = results.filter((r) => r.status !== 0);
  const total = ((Date.now() - started) / 1000).toFixed(1);
  if (failed.length > 0) {
    log(
      `run-workspace: ${scriptName} failed in ${failed.map((r) => r.label).join(', ')} (${total}s)`,
    );
    return 1;
  }
  log(`run-workspace: ${scriptName} passed for ${results.length} package(s) in ${total}s`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}

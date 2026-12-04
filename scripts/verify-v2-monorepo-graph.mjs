// SPDX-License-Identifier: Apache-2.0
// Whole-monorepo import resolution: every `@ambrosio/*` import must name a package root or a
// declared subpath, every imported name must be exported there (types through `import type`), no
// import may reach into another package's `src/`, and the layer rules hold. The repository
// typecheck runs afterwards. Exit codes: 0 clean, 1 findings, 2 the check could not run.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EXIT_CLEAN = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_CANNOT_RUN = 2;

const WALK_ROOTS = ['packages', 'apps', 'packs/core'];
const PACKAGE_ROOTS = ['packages', 'apps'];
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mjs'];
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
]);
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.mjs', '/index.ts', '/index.tsx', '/index.mjs'];
const AMBROSIO_SCOPE = '@ambrosio/';

const PURE_PACKAGES = new Set([
  'kernel',
  'schemas',
  'book-compiler',
  'temporal-algebra',
  'sensor-dsl',
  'harnesses',
]);
const BROWSER_APPS = new Set(['web', 'mcp-server', 'vscode-ext']);

/**
 * @typedef {{ kind: string, file: string, line: number, message: string }} Finding
 * @typedef {{ name: string, dir: string, exports: Record<string, string>, manifest: string }} WorkspacePackage
 */

function toPosix(path) {
  return path.split(sep).join('/');
}

function isDirectory(path) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Packages of `packages/` and `apps/` keyed by name, each with its declared `exports` entries.
 * @param {string} root
 * @returns {Map<string, WorkspacePackage>}
 */
export function discoverPackages(root) {
  /** @type {Map<string, WorkspacePackage>} */
  const found = new Map();
  for (const top of PACKAGE_ROOTS) {
    const base = join(root, top);
    if (!isDirectory(base)) continue;
    for (const entry of readdirSync(base).sort()) {
      const dir = join(base, entry);
      const manifest = join(dir, 'package.json');
      if (!isDirectory(dir) || !isFile(manifest)) continue;
      const data = JSON.parse(readFileSync(manifest, 'utf8'));
      if (typeof data.name !== 'string') continue;
      const declared = data.exports;
      /** @type {Record<string, string>} */
      const exportsMap = {};
      if (declared !== null && typeof declared === 'object') {
        for (const [key, target] of Object.entries(declared)) {
          if (typeof target === 'string') exportsMap[key] = target;
        }
      } else if (typeof declared === 'string') {
        exportsMap['.'] = declared;
      }
      found.set(data.name, { name: data.name, dir, exports: exportsMap, manifest });
    }
  }
  return found;
}

/**
 * Source files below the walked roots, without build output and dependencies.
 * @param {string} root
 * @returns {string[]}
 */
export function listSourceFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(join(dir, entry.name));
      } else if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        files.push(join(dir, entry.name));
      }
    }
  };
  for (const top of WALK_ROOTS) {
    const base = join(root, top);
    if (isDirectory(base)) visit(base);
  }
  return files.sort();
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (_match, lead) => lead);
}

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function parseClause(clause) {
  const names = [];
  for (const raw of clause.split(',')) {
    let text = raw.trim();
    if (text.length === 0) continue;
    let typeOnly = false;
    if (/^type\s+/.test(text)) {
      typeOnly = true;
      text = text.replace(/^type\s+/, '');
    }
    const [imported, exported] = text.split(/\s+as\s+/);
    names.push({ name: imported.trim(), exported: (exported ?? imported).trim(), typeOnly });
  }
  return names;
}

/**
 * Import and re-export statements of a module that name an `@ambrosio/*` specifier.
 * @param {string} source
 * @returns {{ specifier: string, line: number, typeOnlyStatement: boolean, names: { name: string, typeOnly: boolean }[] }[]}
 */
export function scanAmbrosioImports(source) {
  const cleaned = stripComments(source);
  const found = [];
  const statement =
    /\b(?:import|export)\s+(type\s+)?([\w$\s,{}*]*?)\s*from\s*(['"])(@ambrosio\/[^'"]+)\3/g;
  for (const match of cleaned.matchAll(statement)) {
    const clause = match[2] ?? '';
    const braces = /\{([^}]*)\}/.exec(clause);
    found.push({
      specifier: match[4],
      line: lineOf(cleaned, match.index ?? 0),
      typeOnlyStatement: match[1] !== undefined,
      names:
        braces === null
          ? []
          : parseClause(braces[1]).map(({ name, typeOnly }) => ({ name, typeOnly })),
    });
  }
  const bare =
    /\bimport\s*(['"])(@ambrosio\/[^'"]+)\1|\bimport\s*\(\s*(['"])(@ambrosio\/[^'"]+)\3\s*\)/g;
  for (const match of cleaned.matchAll(bare)) {
    found.push({
      specifier: match[2] ?? match[4],
      line: lineOf(cleaned, match.index ?? 0),
      typeOnlyStatement: false,
      names: [],
    });
  }
  return found;
}

function resolveModule(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier.replace(/\.(?:js|mjs)$/, ''));
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (isFile(candidate)) return candidate;
  }
  const direct = resolve(dirname(fromFile), specifier);
  return isFile(direct) ? direct : undefined;
}

/**
 * Names a module exports with their kind ('value', 'type' or 'both'), following re-exports.
 * @param {string} file
 * @param {Map<string, Map<string, string>>} cache
 * @param {Set<string>} [active]
 * @returns {Map<string, string>}
 */
export function exportedNames(file, cache, active = new Set()) {
  const cached = cache.get(file);
  if (cached !== undefined) return cached;
  /** @type {Map<string, string>} */
  const names = new Map();
  if (active.has(file) || !/\.(?:ts|tsx|mjs)$/.test(file)) return names;
  active.add(file);
  const add = (name, kind) => {
    const existing = names.get(name);
    names.set(name, existing === undefined || existing === kind ? kind : 'both');
  };
  const source = stripComments(readFileSync(file, 'utf8'));

  const declarations = [
    [/^\s*export\s+(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/gm, 'value'],
    [/^\s*export\s+(?:declare\s+)?(?:abstract\s+)?class\s+([\w$]+)/gm, 'value'],
    [/^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+([\w$]+)/gm, 'value'],
    [/^\s*export\s+(?:declare\s+)?(?:const\s+)?enum\s+([\w$]+)/gm, 'value'],
    [/^\s*export\s+(?:declare\s+)?namespace\s+([\w$]+)/gm, 'value'],
    [/^\s*export\s+(?:declare\s+)?type\s+([\w$]+)/gm, 'type'],
    [/^\s*export\s+(?:declare\s+)?interface\s+([\w$]+)/gm, 'type'],
  ];
  for (const [pattern, kind] of declarations) {
    for (const match of source.matchAll(pattern)) add(match[1], kind);
  }

  const blocks = /^\s*export\s+(type\s+)?\{([^}]*)\}\s*(?:from\s*(['"])([^'"]+)\3)?/gm;
  for (const match of source.matchAll(blocks)) {
    const target = match[4] === undefined ? undefined : resolveModule(file, match[4]);
    const targetNames = target === undefined ? undefined : exportedNames(target, cache, active);
    for (const item of parseClause(match[2])) {
      let kind = match[1] !== undefined || item.typeOnly ? 'type' : 'value';
      if (kind === 'value' && targetNames !== undefined) {
        const original = targetNames.get(item.name);
        if (original === 'type') kind = 'type';
        else if (original === 'both') kind = 'both';
      }
      add(item.exported, kind);
    }
  }

  const star = /^\s*export\s*\*\s*(?:as\s+([\w$]+)\s*)?from\s*(['"])([^'"]+)\2/gm;
  for (const match of source.matchAll(star)) {
    if (match[1] !== undefined) {
      add(match[1], 'value');
      continue;
    }
    const target = resolveModule(file, match[3]);
    if (target === undefined) continue;
    for (const [name, kind] of exportedNames(target, cache, active)) add(name, kind);
  }

  active.delete(file);
  cache.set(file, names);
  return names;
}

function splitSpecifier(specifier) {
  const rest = specifier.slice(AMBROSIO_SCOPE.length);
  const slash = rest.indexOf('/');
  return slash === -1
    ? { name: specifier, key: '.' }
    : { name: `${AMBROSIO_SCOPE}${rest.slice(0, slash)}`, key: `./${rest.slice(slash + 1)}` };
}

/**
 * Layer of a source file: the package or app that owns it, and whether it is test support.
 * @param {string} root
 * @param {string} file
 */
function ownerOf(root, file) {
  const parts = toPosix(relative(root, file)).split('/');
  const isTest =
    parts.includes('test') ||
    parts.includes('testing') ||
    parts.includes('e2e') ||
    /\.test\.(?:ts|tsx|mjs)$/.test(parts.at(-1) ?? '');
  if ((parts[0] === 'packages' || parts[0] === 'apps') && parts[1] !== undefined) {
    return { top: parts[0], name: parts[1], isTest };
  }
  return { top: parts[0] ?? '', name: parts[1] ?? '', isTest };
}

function layerViolation(owner, targetName, key) {
  if (owner.isTest) return undefined;
  const target = targetName.slice(AMBROSIO_SCOPE.length);
  const targetIsApp = target.startsWith('app-');
  const targetIsAdapters = target === 'adapters';
  if (owner.top === 'packages') {
    const pure = PURE_PACKAGES.has(owner.name) || owner.name.startsWith('domain-');
    if (pure && (targetIsApp || targetIsAdapters || isAppPackage(target))) {
      return `${owner.name} is a pure package and may not import ${targetName}`;
    }
    if (owner.name.startsWith('app-') && owner.name !== 'app-kit' && targetIsAdapters) {
      return `${owner.name} is an application package and may not import ${targetName}`;
    }
    if (owner.name === 'app-kit' && (targetIsAdapters || targetIsApp)) {
      return `app-kit may not import ${targetName}`;
    }
  }
  if (owner.top === 'apps' && (BROWSER_APPS.has(owner.name) || owner.name === 'cli')) {
    const allowedSecrets = owner.name === 'cli' && targetIsAdapters && key === './secrets';
    if (!['kernel', 'schemas'].includes(target) && !allowedSecrets) {
      return `apps/${owner.name} may import only kernel and schemas, not ${targetName}${key === '.' ? '' : key.slice(1)}`;
    }
  }
  return undefined;
}

function isAppPackage(name) {
  return ['web', 'cli', 'server', 'mcp-server', 'vscode-ext'].includes(name);
}

/**
 * Resolves every `@ambrosio/*` import of the repository and reports what does not hold.
 * @param {string} root
 * @returns {Finding[]}
 */
export function checkImports(root) {
  /** @type {Finding[]} */
  const findings = [];
  const packages = discoverPackages(root);
  const cache = new Map();
  const rel = (file) => toPosix(relative(root, file));

  for (const pkg of packages.values()) {
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (!target.startsWith('./')) continue;
      if (!isFile(resolve(pkg.dir, target))) {
        findings.push({
          kind: 'orphan-export-entry',
          file: rel(pkg.manifest),
          line: 1,
          message: `${pkg.name} exports ${key} -> ${target}, which does not exist`,
        });
      }
    }
  }

  for (const file of listSourceFiles(root)) {
    const source = readFileSync(file, 'utf8');
    if (!source.includes(AMBROSIO_SCOPE)) continue;
    const owner = ownerOf(root, file);
    for (const entry of scanAmbrosioImports(source)) {
      const { name, key } = splitSpecifier(entry.specifier);
      const report = (kind, message) =>
        findings.push({ kind, file: rel(file), line: entry.line, message });
      const pkg = packages.get(name);
      if (pkg === undefined) {
        report('unknown-package', `${entry.specifier} names no workspace package`);
        continue;
      }
      if (/(?:^|\/)(?:src|dist)(?:\/|$)/.test(key)) {
        report('deep-import', `${entry.specifier} reaches into ${name} internals`);
        continue;
      }
      const target = pkg.exports[key];
      if (target === undefined) {
        report('undeclared-subpath', `${name} declares no export ${key}`);
        continue;
      }
      const violation = layerViolation(owner, name, key);
      if (violation !== undefined) report('layer-violation', violation);
      if (entry.names.length === 0) continue;
      const entryFile = resolve(pkg.dir, target);
      if (!isFile(entryFile)) continue;
      const available = exportedNames(entryFile, cache);
      for (const imported of entry.names) {
        const kind = available.get(imported.name);
        if (kind === undefined) {
          report('missing-export', `${entry.specifier} does not export ${imported.name}`);
        } else if (kind === 'type' && !entry.typeOnlyStatement && !imported.typeOnly) {
          report(
            'type-needs-import-type',
            `${imported.name} from ${entry.specifier} is a type and must be imported with import type`,
          );
        }
      }
    }
  }
  return findings;
}

/**
 * Typecheck commands run from the repository root; the first failing command stops the run.
 * @param {string} root
 */
export function defaultTypecheckCommands(root) {
  return [
    { command: process.execPath, args: [join(root, 'scripts', 'run-workspace.mjs'), 'typecheck'] },
    { command: join(root, 'node_modules', '.bin', 'tsc'), args: ['--noEmit'] },
  ];
}

/**
 * @param {string} root
 * @param {{ command: string, args: string[] }[]} commands
 * @returns {{ status: 'passed' } | { status: 'failed', command: string, output: string } | { status: 'cannot-run', reason: string }}
 */
export function runTypecheck(root, commands) {
  for (const { command, args } of commands) {
    const result = spawnSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error !== undefined) {
      return { status: 'cannot-run', reason: `${command}: ${result.error.message}` };
    }
    if (result.status !== 0) {
      return {
        status: 'failed',
        command: [command, ...args].join(' '),
        output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
      };
    }
  }
  return { status: 'passed' };
}

/**
 * @param {{ root: string, typecheckCommands?: { command: string, args: string[] }[] | null }} options
 *   `typecheckCommands: null` skips the typecheck; tests use it with fixture trees.
 * @returns {{ code: number, findings: Finding[], messages: string[] }}
 */
export function verifyGraph(options) {
  const { root } = options;
  if (!isDirectory(join(root, 'packages'))) {
    return {
      code: EXIT_CANNOT_RUN,
      findings: [],
      messages: [`${root} has no packages/ directory`],
    };
  }
  let findings;
  try {
    findings = checkImports(root);
  } catch (error) {
    return {
      code: EXIT_CANNOT_RUN,
      findings: [],
      messages: [
        `could not read the import graph: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const messages = findings.map(
    (finding) => `${finding.file}:${finding.line}: ${finding.kind}: ${finding.message}`,
  );
  if (options.typecheckCommands === null) {
    return { code: findings.length === 0 ? EXIT_CLEAN : EXIT_FINDINGS, findings, messages };
  }
  const outcome = runTypecheck(root, options.typecheckCommands ?? defaultTypecheckCommands(root));
  if (outcome.status === 'cannot-run') {
    return {
      code: EXIT_CANNOT_RUN,
      findings,
      messages: [...messages, `typecheck could not run: ${outcome.reason}`],
    };
  }
  if (outcome.status === 'failed') {
    const failure = { kind: 'typecheck-failed', file: '', line: 0, message: outcome.command };
    return {
      code: EXIT_FINDINGS,
      findings: [...findings, failure],
      messages: [...messages, `typecheck failed: ${outcome.command}`, outcome.output],
    };
  }
  return { code: findings.length === 0 ? EXIT_CLEAN : EXIT_FINDINGS, findings, messages };
}

/**
 * @param {string[]} argv
 * @param {string} defaultRoot
 */
export function main(argv, defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  let root = defaultRoot;
  let skipTypecheck = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') {
      const value = argv[++i];
      if (value === undefined) {
        console.error('verify-v2-monorepo-graph: --root needs a directory');
        return EXIT_CANNOT_RUN;
      }
      root = resolve(value);
    } else if (argv[i] === '--imports-only') {
      skipTypecheck = true;
    } else {
      console.error(`verify-v2-monorepo-graph: unknown argument ${argv[i]}`);
      return EXIT_CANNOT_RUN;
    }
  }
  const result = verifyGraph({ root, typecheckCommands: skipTypecheck ? null : undefined });
  for (const message of result.messages) console.error(message);
  if (result.code === EXIT_CLEAN)
    console.log('verify-v2-monorepo-graph: the import graph is clean');
  return result.code;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

// SPDX-License-Identifier: Apache-2.0
// Organisation-identifier boundary scan: core code, packs and docs stay organisation-neutral.
// Scans git-tracked text files with generic defaults plus optional patterns from AMBROSIO_IDENTIFIER_PATTERNS.
import { lstatSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Default chosen: generic hosted-service patterns only. Keep these generic; org patterns are supplied separately.
const atlassianHost = [
  '(?:https?:\\/\\/)?[a-z0-9-]+\\.',
  ['atlassian', 'net'].join('\\.'),
  '\\b',
].join('');
// Vendor service hosts (API, webhooks, docs, status) are not workspace hostnames and stay allowed.
const vendorHosts = '(?<![a-z0-9.-])(?!(?:api|hooks|files|app|status|docs|www|slack-edge)\\.)';
const slackHost = [
  '(?:https?:\\/\\/)?',
  vendorHosts,
  '[a-z0-9-]+\\.',
  ['slack', 'com'].join('\\.'),
  '\\b',
].join('');
const slabHost = [
  '(?:https?:\\/\\/)?',
  vendorHosts,
  '[a-z0-9-]+\\.',
  ['slab', 'com'].join('\\.'),
  '\\b',
].join('');
const corporateEmail = String.raw`\b[A-Z0-9._%+-]+@(?!(?:example\.com|example\.org|example\.invalid)(?![A-Z0-9.-]))[A-Z0-9.-]+\.[A-Z]{2,}\b`;

/** Generic workspace-host and corporate-email patterns; org-specific patterns live in the private org pack. */
export const DEFAULT_IDENTIFIER_PATTERNS = Object.freeze([
  { id: 'atlassian-host', regex: atlassianHost },
  { id: 'slack-host', regex: slackHost },
  { id: 'slab-host', regex: slabHost },
  { id: 'corporate-email', regex: corporateEmail },
]);

const SKIP_SEGMENTS = new Set(['node_modules', 'dist', 'coverage']);
/** The `.dev/` build workspace, whose notes may quote organisation context. */
const SKIP_PREFIXES = ['.dev/'];
const TEXT_FILENAMES = new Set([
  '.dockerignore',
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.gitmodules',
  '.mailmap',
  '.npmrc',
  '.nvmrc',
  '.prettierignore',
  '.prettierrc',
  'Dockerfile',
  'LICENSE',
  'Makefile',
  'NOTICE',
  'README',
]);
const TEXT_EXTENSIONS = new Set([
  '.c',
  '.cc',
  '.cfg',
  '.cjs',
  '.conf',
  '.cpp',
  '.cs',
  '.css',
  '.csv',
  '.go',
  '.h',
  '.hpp',
  '.html',
  '.ini',
  '.java',
  '.js',
  '.json',
  '.jsonl',
  '.jsx',
  '.kt',
  '.lock',
  '.md',
  '.mjs',
  '.properties',
  '.py',
  '.rb',
  '.rs',
  '.sh',
  '.sql',
  '.svg',
  '.toml',
  '.ts',
  '.tsx',
  '.txt',
  '.xml',
  '.yaml',
  '.yml',
]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function validatePatterns(value) {
  if (!Array.isArray(value)) throw new Error('patterns must be an array');
  const ids = new Set();
  return value.map((item, index) => {
    if (!item || typeof item.id !== 'string' || !ID_PATTERN.test(item.id)) {
      throw new Error(`pattern ${index + 1} has an invalid id`);
    }
    if (ids.has(item.id)) throw new Error(`duplicate pattern id ${item.id}`);
    ids.add(item.id);
    if (typeof item.regex !== 'string' || item.regex.length === 0) {
      throw new Error(`pattern ${item.id} has no regex`);
    }
    try {
      new RegExp(item.regex);
    } catch {
      throw new Error(`pattern ${item.id} has an invalid regex`);
    }
    return { id: item.id, regex: item.regex };
  });
}

function yamlScalar(value, line) {
  const text = value.trim();
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`line ${line}: invalid double-quoted YAML string`);
    }
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'")) throw new Error(`line ${line}: unterminated YAML string`);
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (/[[\]{}]/.test(text) || /^[|>&*!]/.test(text) || /^[-?:](?:\s|$)/.test(text)) {
    throw new Error(`line ${line}: quote YAML scalars containing collection or block indicators`);
  }
  return text.replace(/\s+#.*$/, '').trim();
}

function parsePatternYaml(text) {
  // Deliberately minimal YAML: one top-level sequence, scalar id/regex/kind/description fields,
  // no nesting, aliases, block scalars, or implicit complex values.
  const rows = [];
  const allowed = new Set(['id', 'regex', 'kind', 'description']);
  let current;
  const addField = (row, key, value, line) => {
    if (!allowed.has(key)) throw new Error(`line ${line}: unsupported field ${key}`);
    if (Object.hasOwn(row, key)) throw new Error(`line ${line}: duplicate ${key}`);
    row[key] = yamlScalar(value, line);
  };
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const item = raw.match(/^\s*-\s+([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    const field = raw.match(/^\s{2,}([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (item) {
      current = {};
      rows.push(current);
      addField(current, item[1], item[2], index + 1);
      continue;
    }
    if (!field || !current) throw new Error(`line ${index + 1}: unsupported YAML pattern syntax`);
    addField(current, field[1], field[2], index + 1);
  }
  if (!rows.length) throw new Error('YAML patterns must be a non-empty sequence');
  return rows;
}

/** Load extra patterns from a JSON array or identifiers.yaml-shaped file; throws on any invalid input. */
export function loadPatterns(filePath) {
  const source = readFileSync(filePath, 'utf8');
  let parsed;
  if (filePath.endsWith('.json') || source.trimStart().startsWith('[')) {
    // Never echo parser messages: they can quote the (possibly secret-sourced) file contents.
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error('patterns file is not valid JSON');
    }
  } else {
    parsed = parsePatternYaml(source);
  }
  return validatePatterns(parsed);
}

/** Return `{ line, patternId }` for every pattern hit; never returns the matched text. */
export function scanText(text, patterns) {
  const findings = [];
  const compiled = validatePatterns(patterns).map((pattern) => ({
    id: pattern.id,
    regex: new RegExp(pattern.regex, 'gi'),
  }));
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    for (const pattern of compiled) {
      pattern.regex.lastIndex = 0;
      if (pattern.regex.test(line)) findings.push({ line: index + 1, patternId: pattern.id });
    }
  }
  return findings;
}

function shouldSkip(file) {
  const normalized = file.replaceAll('\\', '/');
  if (normalized === 'pnpm-lock.yaml' || normalized.endsWith('/pnpm-lock.yaml')) return true;
  if (SKIP_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  const parts = normalized.split('/');
  return parts.some((part) => SKIP_SEGMENTS.has(part));
}

/** True when git ls-files lists a symlink or non-file path that must not be read as text. */
export function shouldSkipTrackedPath(file, lstat = lstatSync) {
  const st = lstat(file);
  if (st.isSymbolicLink()) return true;
  return !st.isFile();
}

/** CLI entry: 0 clean, 1 on any hit (printed as path:line:patternId), 2 when input cannot be trusted. */
export function main(_argv = [], env = process.env, options = {}) {
  const runGit =
    options.runGit ??
    ((args) => {
      const result = spawnSync('git', args, {
        encoding: 'buffer',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: result.status, stdout: result.stdout };
    });
  const readFile = options.readFile ?? readFileSync;
  const lstat =
    options.lstat ??
    ((file) => {
      try {
        return lstatSync(file);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw error;
      }
    });
  try {
    const configured = env.AMBROSIO_IDENTIFIER_PATTERNS;
    if (configured !== undefined && configured.trim() === '') {
      throw new Error('AMBROSIO_IDENTIFIER_PATTERNS is set but empty');
    }
    const extra = configured !== undefined ? loadPatterns(configured) : [];
    const patterns = validatePatterns([...DEFAULT_IDENTIFIER_PATTERNS, ...extra]);
    const tracked =
      options.files ??
      (() => {
        const result = runGit(['ls-files', '-z']);
        if (result.status !== 0) throw new Error('git ls-files failed');
        return Buffer.from(result.stdout ?? '')
          .toString('utf8')
          .split('\0')
          .filter(Boolean);
      })();
    const findings = [];
    for (const file of tracked) {
      if (shouldSkip(file)) continue;
      if (shouldSkipTrackedPath(file, lstat)) continue;
      let bytes;
      try {
        bytes = readFile(file);
      } catch (error) {
        throw new Error(`cannot read tracked file ${file}: ${error.message}`);
      }
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
      const normalizedPath = file.replaceAll('\\', '/');
      const basename = normalizedPath.split('/').at(-1);
      const extension = basename.includes('.')
        ? basename.slice(basename.lastIndexOf('.')).toLowerCase()
        : '';
      if (data.includes(0)) {
        if (TEXT_EXTENSIONS.has(extension) || TEXT_FILENAMES.has(basename)) {
          throw new Error(`NUL byte in tracked text file ${file}`);
        }
        continue;
      }
      for (const hit of scanText(data.toString('utf8'), patterns)) {
        findings.push({ file, ...hit });
      }
    }
    for (const hit of findings) console.error(`${hit.file}:${hit.line}:${hit.patternId}`);
    if (findings.length === 0) console.log('No prohibited identifiers found.');
    return findings.length ? 1 : 0;
  } catch (error) {
    console.error(`check-identifiers: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

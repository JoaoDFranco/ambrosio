// SPDX-License-Identifier: Apache-2.0
// Guard: ticket-vendor terms stay out of core paths; there is no allowlist.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const FORBIDDEN_TOKENS = Object.freeze(['jira', 'jql', 'atlassian', 'adf']);
export const CORE_ROOTS = Object.freeze([
  'packages/',
  'apps/',
  'packs/core/',
  'packs/oss-starter/',
  'db/migrations/',
]);
export const ADAPTER_WALL = Object.freeze(['packages/adapters/src/tickets/']);
export const MAX_FILE_BYTES = 1024 * 1024;

const SKIPPED_SEGMENTS = new Set(['node_modules', 'dist']);
const WORD_PARTS = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
const ALNUM_RUN = /[A-Za-z0-9]+/g;

function normalize(path) {
  return String(path).replaceAll('\\', '/');
}

function* tokensWithOffsets(text) {
  for (const run of String(text).matchAll(ALNUM_RUN)) {
    for (const part of run[0].matchAll(WORD_PARTS)) {
      yield { token: part[0].toLowerCase(), offset: run.index + part.index };
    }
  }
}

/** Lower-cased identifier tokens: non-alphanumeric splits, then camelCase and letter/digit boundaries. */
export function splitIdentifierTokens(text) {
  return [...tokensWithOffsets(text)].map((entry) => entry.token);
}

/** Every forbidden token in a path (line 0) and in the file text (1-based line and column). */
export function findViolations(path, text) {
  const violations = [];
  for (const { token } of tokensWithOffsets(normalize(path))) {
    if (FORBIDDEN_TOKENS.includes(token)) violations.push({ path, line: 0, column: 0, token });
  }
  String(text)
    .split(/\r?\n/)
    .forEach((line, index) => {
      for (const { token, offset } of tokensWithOffsets(line)) {
        if (FORBIDDEN_TOKENS.includes(token)) {
          violations.push({ path, line: index + 1, column: offset + 1, token });
        }
      }
    });
  return violations;
}

/** True when the path is scanned: under a core root, outside the adapter wall and build outputs. */
export function isCorePath(path) {
  const normalized = normalize(path);
  if (!CORE_ROOTS.some((root) => normalized.startsWith(root))) return false;
  if (ADAPTER_WALL.some((root) => normalized.startsWith(root))) return false;
  return !normalized.split('/').some((segment) => SKIPPED_SEGMENTS.has(segment));
}

function isBinary(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  return bytes.subarray(0, 8192).includes(0);
}

/** Scans the tracked files and reports violations, plus files skipped as binary or oversized. */
export function evaluate({ files, readFile }) {
  const violations = [];
  const skipped = [];
  for (const file of files.map(normalize)) {
    if (!isCorePath(file)) continue;
    const data = readFile(file);
    if (data === null) continue;
    const size = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data));
    if (size > MAX_FILE_BYTES) {
      skipped.push({ path: file, reason: 'larger than 1 MiB' });
      continue;
    }
    if (isBinary(data)) {
      skipped.push({ path: file, reason: 'binary' });
      continue;
    }
    violations.push(
      ...findViolations(file, Buffer.isBuffer(data) ? data.toString('utf8') : String(data)),
    );
  }
  return { violations, skipped };
}

function listTracked() {
  const result = spawnSync('git', ['ls-files', '-z'], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error('git ls-files failed');
  return Buffer.from(result.stdout).toString('utf8').split('\0').filter(Boolean);
}

function readTracked(file) {
  try {
    return readFileSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** CLI entry: 0 clean, 1 on any violation, 2 when the scan cannot run. */
export function main(argv = [], options = {}) {
  const json = argv.includes('--json');
  const listOnly = argv.includes('--list-violations');
  try {
    const files = options.files ?? listTracked();
    const readFile = options.readFile ?? readTracked;
    const report = evaluate({ files, readFile });
    if (listOnly) {
      const paths = [...new Set(report.violations.map((hit) => hit.path))].sort();
      console.log(json ? JSON.stringify(paths, null, 2) : paths.join('\n'));
      return 0;
    }
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const hit of report.violations) {
        console.error(`${hit.path}:${hit.line}:${hit.column} token "${hit.token}"`);
      }
      for (const hit of report.skipped) console.log(`${hit.path}: skipped (${hit.reason})`);
    }
    return report.violations.length ? 1 : 0;
  } catch (error) {
    console.error(`check-zero-jira-core: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

// SPDX-License-Identifier: Apache-2.0
// Every tracked source file carries the Apache-2.0 SPDX tag in its first five lines; --fix inserts it.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SPDX_TAG = 'SPDX-License-Identifier: Apache-2.0';
export const SPDX_EXTENSIONS = Object.freeze([
  '.ts',
  '.tsx',
  '.js',
  '.cjs',
  '.mjs',
  '.py',
  '.sql',
  '.sh',
]);
export const SCANNED_ROOTS = Object.freeze([
  'packages/',
  'apps/',
  'scripts/',
  'db/',
  'docker/',
  'packs/',
  'tools/',
]);
/** Released versioned migrations up to this number keep their original bytes (Flyway checksum). */
export const RELEASED_MIGRATION_CEILING = 0;

const HEADER_WINDOW = 5;
const SKIPPED_SEGMENTS = new Set(['node_modules', 'dist']);

function normalize(path) {
  return String(path).replaceAll('\\', '/');
}

function extensionOf(path) {
  const name = normalize(path).split('/').at(-1);
  return name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
}

/** Comment line carrying the tag for the file's syntax. */
export function headerLineFor(path) {
  const extension = extensionOf(path);
  if (['.ts', '.tsx', '.js', '.cjs', '.mjs'].includes(extension)) return `// ${SPDX_TAG}`;
  if (extension === '.sql') return `-- ${SPDX_TAG}`;
  if (extension === '.sh' || extension === '.py') return `# ${SPDX_TAG}`;
  throw new Error(`no SPDX comment syntax for ${path}`);
}

/** True when the tag appears within the first five lines. */
export function hasSpdxHeader(text) {
  return String(text)
    .split(/\r?\n/)
    .slice(0, HEADER_WINDOW)
    .some((line) => line.includes(SPDX_TAG));
}

/** Returns the text with the header inserted after a shebang when present, otherwise first. */
export function insertSpdxHeader(path, text) {
  const source = String(text);
  if (hasSpdxHeader(source)) return source;
  const header = headerLineFor(path);
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  if (source.startsWith('#!')) {
    const end = source.indexOf('\n');
    if (end === -1) return `${source}${newline}${header}`;
    return `${source.slice(0, end + 1)}${header}${newline}${source.slice(end + 1)}`;
  }
  return `${header}${newline}${source}`;
}

/** True when the path is a scanned source file that must carry the header. */
export function isScanned(path) {
  const normalized = normalize(path);
  if (!SCANNED_ROOTS.some((root) => normalized.startsWith(root))) return false;
  if (!SPDX_EXTENSIONS.includes(extensionOf(normalized))) return false;
  const segments = normalized.split('/');
  if (segments.some((segment) => SKIPPED_SEGMENTS.has(segment))) return false;
  if (normalized.endsWith('.d.ts')) return false;
  if (normalized.startsWith('packages/schemas/json/')) return false;
  const migration = normalized.match(/^db\/migrations\/V(\d{3})__[^/]*\.sql$/);
  if (migration && Number(migration[1]) <= RELEASED_MIGRATION_CEILING) return false;
  return true;
}

/** Scanned files whose header is missing. */
export function findMissingHeaders(files, readFile) {
  return files.filter((file) => isScanned(file) && !hasSpdxHeader(readFile(file)));
}

function listTracked() {
  const result = spawnSync('git', ['ls-files', '-z'], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error('git ls-files failed');
  return Buffer.from(result.stdout).toString('utf8').split('\0').filter(Boolean);
}

/** CLI entry: 0 when every header is present (or fixed), 1 when any is missing, 2 on failure. */
export async function main(argv = [], options = {}) {
  const readFile = options.readFile ?? ((file) => readFileSync(file, 'utf8'));
  const writeFile = options.writeFile ?? ((file, text) => writeFileSync(file, text));
  try {
    const files = (options.files ?? listTracked()).map(normalize);
    const missing = findMissingHeaders(files, readFile);
    if (argv.includes('--fix')) {
      for (const file of missing) writeFile(file, insertSpdxHeader(file, readFile(file)));
      console.log(`Inserted SPDX headers in ${missing.length} file(s).`);
      return 0;
    }
    for (const file of missing) console.error(`${file}: missing SPDX header`);
    return missing.length ? 1 : 0;
  } catch (error) {
    console.error(`check-spdx-headers: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}

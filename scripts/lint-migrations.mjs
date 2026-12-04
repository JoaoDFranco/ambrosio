// SPDX-License-Identifier: Apache-2.0
// Flyway migration naming and forward-only lint against the merge base; released migrations are never edited.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const VERSIONED = /^V(\d{3})__([a-z][a-z0-9]*(?:_[a-z0-9]+)*)\.sql$/;
const REPEATABLE = /^R__([a-z][a-z0-9]*(?:_[a-z0-9]+)*)\.sql$/;

/** Latest expected Flyway schema version. */
export const EXPECTED_SCHEMA_VERSION = '001';

function basename(path) {
  return String(path).replaceAll('\\', '/').split('/').at(-1);
}

function isSqlMigrationFile(path) {
  return basename(path).endsWith('.sql');
}

/** True when version is 001–999 and uses three-digit zero padding. */
export function validPaddedVersion(version) {
  if (!/^\d{3}$/.test(version)) return false;
  const n = Number(version);
  return n >= 1 && n <= 999 && version === String(n).padStart(3, '0');
}

function versionOf(path) {
  if (!isSqlMigrationFile(path)) return null;
  const match = basename(path).match(VERSIONED);
  if (!match || !validPaddedVersion(match[1])) return null;
  return match[1];
}

export function versionNumberOf(path) {
  const version = versionOf(path);
  return version === null ? null : Number(version);
}

/** Validate names: V<nnn>__lower_snake.sql or R__lower_snake.sql, no duplicate versions. */
export function checkMigrationNames(files) {
  const violations = [];
  const seen = new Set();
  for (const file of files) {
    if (!isSqlMigrationFile(file)) continue;
    const name = basename(file);
    const version = versionOf(name);
    if (version) {
      if (seen.has(version)) violations.push({ file, rule: 'duplicate version' });
      seen.add(version);
    } else if (!REPEATABLE.test(name)) {
      violations.push({
        file,
        rule: 'invalid migration name; expected V<nnn>__lower_snake.sql or R__lower_snake.sql',
      });
    }
  }
  return violations;
}

export const BASELINE_FILE = 'db/migrations/V001__baseline.sql';

function normalizePath(path) {
  return String(path ?? '').replaceAll('\\', '/');
}

function isVersionedPath(path) {
  const normalized = normalizePath(path);
  return normalized.startsWith('db/migrations/') && versionOf(normalized) !== null;
}

function isRepeatablePath(path) {
  const normalized = normalizePath(path);
  return normalized.startsWith('db/migrations/') && REPEATABLE.test(basename(normalized));
}

/**
 * True when the change set is the one-time pre-release baseline reset: every versioned migration
 * on the base side is deleted, exactly the baseline file is added, nothing else versioned changes,
 * and the expected schema version is the baseline version.
 */
export function isBaselineReset(changes, baseFiles, schemaVersion = EXPECTED_SCHEMA_VERSION) {
  if (schemaVersion !== '001') return false;
  const baseVersioned = new Set(baseFiles.map(normalizePath).filter(isVersionedPath));
  if (baseVersioned.size === 0) return false;
  const deleted = new Set();
  const added = [];
  for (const change of changes) {
    const status = String(change.status ?? '');
    const oldPath = normalizePath(change.oldPath ?? change.path);
    const newPath = normalizePath(change.newPath ?? change.path);
    if (status === 'D' && isVersionedPath(oldPath)) deleted.add(oldPath);
    else if (status === 'A' && isVersionedPath(newPath)) added.push(newPath);
    else if (isVersionedPath(oldPath) || isVersionedPath(newPath)) return false;
  }
  if (added.length !== 1 || added[0] !== BASELINE_FILE) return false;
  if (deleted.size !== baseVersioned.size) return false;
  return [...baseVersioned].every((file) => deleted.has(file));
}

/**
 * Reject modify, delete, rename, copy-over or type change of a released versioned migration.
 * The one-time baseline reset (see isBaselineReset) is allowed, provided it leaves repeatable
 * migrations untouched.
 */
export function checkReleasedUnchanged(
  changes,
  { baseFiles = [], schemaVersion = EXPECTED_SCHEMA_VERSION } = {},
) {
  const violations = [];
  if (isBaselineReset(changes, baseFiles, schemaVersion)) {
    for (const change of changes) {
      const oldPath = change.oldPath ?? change.path ?? '';
      const newPath = change.newPath ?? '';
      if (isRepeatablePath(oldPath) || isRepeatablePath(newPath)) {
        violations.push({
          file: oldPath || newPath,
          rule: 'a baseline reset cannot change repeatable migrations',
        });
      }
    }
    return violations;
  }
  for (const change of changes) {
    const status = String(change.status ?? '');
    const oldPath = change.oldPath ?? change.path ?? '';
    const newPath = change.newPath ?? '';
    // A file is released when its pre-change path is a versioned migration on the base side.
    if (isVersionedPath(oldPath) && /^[MDRCT]/.test(status)) {
      violations.push({
        file: oldPath || newPath,
        rule: 'released versioned migration cannot be modified, deleted, copied over, or renamed',
      });
    }
  }
  return violations;
}

function parseNameStatus(output) {
  const fields = Buffer.from(output ?? '')
    .toString('utf8')
    .split('\0');
  if (fields.at(-1) === '') fields.pop();
  const changes = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (/^[RC]\d+$/.test(status)) {
      const oldPath = fields[i++];
      const newPath = fields[i++];
      if (!oldPath || !newPath) throw new Error('malformed git diff name-status output');
      changes.push({ status, oldPath, newPath });
    } else {
      if (!/^[AMDTUXB]$/.test(status)) throw new Error('malformed git diff name-status status');
      const path = fields[i++];
      if (!path) throw new Error('malformed git diff name-status output');
      changes.push({ status, path, oldPath: path, newPath: path });
    }
  }
  return changes;
}

function runGit(args, runner) {
  const result = runner('git', args, { encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`git command failed: ${args[0]}`);
  return Buffer.from(result.stdout ?? '');
}

/** CLI entry: 0 valid, 1 on violations, 2 when git or the base ref is unavailable (fail closed). */
export function main(argv = [], env = process.env, options = {}) {
  const runner = options.runner ?? spawnSync;
  try {
    const args = [...argv];
    let baseRef;
    if (args[0] === '--base' && args[1]) baseRef = args[1];
    else if (env.GITHUB_EVENT_NAME === 'pull_request' && env.GITHUB_BASE_REF)
      baseRef = `origin/${env.GITHUB_BASE_REF}`;
    else if (env.GITHUB_EVENT_BEFORE && !/^0+$/.test(env.GITHUB_EVENT_BEFORE))
      baseRef = env.GITHUB_EVENT_BEFORE;
    if (!baseRef) throw new Error('base ref is unavailable');

    const mergeBase = runGit(['merge-base', 'HEAD', baseRef], runner).toString('utf8').trim();
    if (!mergeBase) throw new Error('merge base is unavailable');
    const baseFiles = runGit(
      ['ls-tree', '-r', '--name-only', '-z', mergeBase, '--', 'db/migrations'],
      runner,
    )
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    const trackedCurrent = runGit(['ls-files', '-z', '--', 'db/migrations'], runner)
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    const untrackedCurrent = runGit(
      ['ls-files', '--others', '--exclude-standard', '-z', '--', 'db/migrations'],
      runner,
    )
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    const currentFiles = [...new Set([...trackedCurrent, ...untrackedCurrent])];
    const changes = parseNameStatus(
      runGit(
        ['diff', '--name-status', '-z', '--find-renames', mergeBase, 'HEAD', '--', 'db/migrations'],
        runner,
      ),
    );

    const violations = [
      ...checkMigrationNames(currentFiles),
      ...checkReleasedUnchanged(changes, { baseFiles }),
    ];
    const reset = isBaselineReset(changes, baseFiles);
    const baseSet = new Set(baseFiles);
    const baselineNumbers = baseFiles.map(versionNumberOf).filter((n) => n !== null);
    const latestBaseNumber = baselineNumbers.length ? Math.max(...baselineNumbers) : null;
    for (const file of currentFiles) {
      const version = versionOf(file);
      const versionNumber = versionNumberOf(file);
      if (
        version &&
        versionNumber !== null &&
        !baseSet.has(file) &&
        latestBaseNumber !== null &&
        !reset &&
        versionNumber <= latestBaseNumber
      ) {
        violations.push({
          file,
          rule: `new version ${version} must be later than base version ${String(latestBaseNumber).padStart(3, '0')}`,
        });
      }
    }
    for (const item of violations) console.error(`${item.file}: ${item.rule}`);
    if (violations.length === 0) console.log('Migration names and forward-only rules are valid.');
    return violations.length ? 1 : 0;
  } catch (error) {
    console.error(`lint-migrations: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

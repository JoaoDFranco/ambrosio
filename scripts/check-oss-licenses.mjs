// SPDX-License-Identifier: Apache-2.0
// Every installed dependency must carry an allowlisted permissive licence or an exact-version exception.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const ALLOWED = Object.freeze([
  'Apache-2.0',
  'MIT',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'CC0-1.0',
  'BlueOak-1.0.0',
]);
const DENIED_PREFIXES = Object.freeze(['GPL', 'AGPL', 'LGPL', 'SSPL', 'BUSL', 'FSL']);
const EXCEPTIONS_PATH = 'scripts/oss-license-exceptions.json';

function isDeniedId(id) {
  const upper = id.toUpperCase();
  return upper === 'UNLICENSED' || DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function tokenize(expression) {
  return String(expression)
    .replaceAll('(', ' ( ')
    .replaceAll(')', ' ) ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Evaluates an SPDX expression: `A OR B` passes when either side is allowed, `A AND B` only when
 * both are, and AND binds tighter than OR. Unparseable expressions are not allowed.
 */
export function isAllowedExpression(expression, allowed = ALLOWED) {
  const tokens = tokenize(expression);
  if (!tokens.length) return false;
  let position = 0;
  const parseOr = () => {
    let result = parseAnd();
    while (tokens[position]?.toUpperCase() === 'OR') {
      position += 1;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  };
  const parseAnd = () => {
    let result = parseAtom();
    while (tokens[position]?.toUpperCase() === 'AND') {
      position += 1;
      const right = parseAtom();
      result = result && right;
    }
    return result;
  };
  const parseAtom = () => {
    const token = tokens[position];
    if (token === undefined) throw new Error('unexpected end of expression');
    position += 1;
    if (token === '(') {
      const inner = parseOr();
      if (tokens[position] !== ')') throw new Error('unbalanced parentheses');
      position += 1;
      return inner;
    }
    if (token === ')' || ['AND', 'OR'].includes(token.toUpperCase())) {
      throw new Error(`unexpected token ${token}`);
    }
    return allowed.includes(token) && !isDeniedId(token);
  };
  try {
    const result = parseOr();
    return position === tokens.length ? result : false;
  } catch {
    return false;
  }
}

/** Flattens `pnpm licenses list --json` output into one row per name and version. */
export function parseLicenseRows(raw) {
  const data = JSON.parse(raw);
  const rows = [];
  const groups = Array.isArray(data) ? [['', data]] : Object.entries(data);
  for (const [group, entries] of groups) {
    for (const entry of entries) {
      const license = String(entry.license ?? entry.licenses ?? group).trim();
      for (const version of entry.versions ?? [entry.version ?? '']) {
        rows.push({ name: String(entry.name), version: String(version), license });
      }
    }
  }
  return rows;
}

/** Validates the exceptions file shape and returns its entries. */
export function parseExceptions(text) {
  const data = JSON.parse(text);
  if (data?.version !== 1 || !Array.isArray(data.entries)) {
    throw new Error('exceptions file must be { version: 1, entries: [...] }');
  }
  for (const entry of data.entries) {
    for (const key of ['name', 'version', 'license', 'reason']) {
      if (typeof entry?.[key] !== 'string' || !entry[key].trim()) {
        throw new Error(`exception entry needs a non-empty ${key}`);
      }
    }
    if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(entry.version)) {
      throw new Error(`exception for ${entry.name} must name an exact version`);
    }
  }
  return data.entries;
}

/** Returns one violation per row whose licence is neither allowed nor excepted. */
export function evaluateRows(rows, exceptions) {
  const violations = [];
  for (const row of rows) {
    const license = row.license;
    if (!license || license.toLowerCase() === 'unknown') {
      violations.push({ ...row, reason: 'missing or unknown licence' });
      continue;
    }
    if (tokenize(license).some((token) => isDeniedId(token)) && !isAllowedExpression(license)) {
      violations.push({ ...row, reason: 'denied licence' });
      continue;
    }
    if (isAllowedExpression(license)) continue;
    const excepted = exceptions.some(
      (entry) =>
        entry.name === row.name && entry.version === row.version && entry.license === license,
    );
    if (!excepted) violations.push({ ...row, reason: 'licence not on the allowlist' });
  }
  return violations;
}

function listLicenses(scope) {
  const result = spawnSync('pnpm', ['licenses', 'list', `--${scope}`, '--json', '-r'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error(`pnpm licenses list --${scope} failed`);
  }
  return result.stdout;
}

/** CLI entry: 0 clean, 1 on any violation, 2 when licences cannot be listed. */
export function main(argv = [], options = {}) {
  const list = options.list ?? listLicenses;
  const readExceptions = options.readExceptions ?? (() => readFileSync(EXCEPTIONS_PATH, 'utf8'));
  try {
    const exceptions = parseExceptions(readExceptions());
    const scopes = argv.includes('--include-dev') ? ['prod', 'dev'] : ['prod'];
    const rows = scopes.flatMap((scope) => parseLicenseRows(list(scope)));
    const violations = evaluateRows(rows, exceptions);
    for (const hit of violations) {
      console.error(`${hit.name}@${hit.version}: ${hit.reason} (${hit.license || 'none'})`);
    }
    if (!violations.length) console.log(`Checked ${rows.length} dependency licences.`);
    return violations.length ? 1 : 0;
  } catch (error) {
    console.error(`check-oss-licenses: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

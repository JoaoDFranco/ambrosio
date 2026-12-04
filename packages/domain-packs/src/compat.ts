// SPDX-License-Identifier: Apache-2.0
// Core version compatibility for pack manifests.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { PackManifest } from '@ambrosio/schemas';

import type { LintIssue } from './pack';

/** Parsed semantic version components. */
export type SemVer = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
};

/** Installed pack identity used to resolve dependsOn ranges. */
export type InstalledPack = {
  readonly id: string;
  readonly version: string;
};

const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function parsePrerelease(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.length === 0) {
    return [];
  }
  return Object.freeze(raw.split('.'));
}

function parseBuild(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.length === 0) {
    return [];
  }
  return Object.freeze(raw.split('.'));
}

/** Parses a strict semver string; rejects loose or partial forms. */
export function parseSemver(text: string): Result<SemVer, AppError> {
  const match = VERSION_PATTERN.exec(text);
  if (match === null) {
    return err(appError('unsupported', 'Unrecognized semver', { value: text }));
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return ok(
    Object.freeze({
      major,
      minor,
      patch,
      prerelease: parsePrerelease(match[4]),
      build: parseBuild(match[5]),
    }),
  );
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    return Number(left) - Number(right);
  }
  if (leftNumeric) {
    return -1;
  }
  if (rightNumeric) {
    return 1;
  }
  return left.localeCompare(right);
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  const max = Math.max(left.length, right.length);
  for (let index = 0; index < max; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) {
      return -1;
    }
    if (rightPart === undefined) {
      return 1;
    }
    const delta = compareIdentifiers(leftPart, rightPart);
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

function compareSemver(left: SemVer, right: SemVer): number {
  if (left.major !== right.major) {
    return left.major - right.major;
  }
  if (left.minor !== right.minor) {
    return left.minor - right.minor;
  }
  if (left.patch !== right.patch) {
    return left.patch - right.patch;
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) {
    return 0;
  }
  if (left.prerelease.length === 0) {
    return 1;
  }
  if (right.prerelease.length === 0) {
    return -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

type Comparator = {
  readonly op: '>' | '>=' | '<' | '<=' | '=';
  readonly version: SemVer;
};

function comparatorMatches(comparator: Comparator, version: SemVer): boolean {
  const delta = compareSemver(version, comparator.version);
  switch (comparator.op) {
    case '>':
      return delta > 0;
    case '>=':
      return delta >= 0;
    case '<':
      return delta < 0;
    case '<=':
      return delta <= 0;
    case '=':
      return delta === 0;
    default: {
      const exhaustive: never = comparator.op;
      return exhaustive;
    }
  }
}

function parseComparatorToken(token: string): Result<Comparator, AppError> {
  const operators = ['>=', '<=', '>', '<', '='] as const;
  for (const op of operators) {
    if (token.startsWith(op)) {
      const rest = token.slice(op.length).trim();
      const parsed = parseSemver(rest);
      if (!parsed.ok) {
        return parsed;
      }
      return ok({ op, version: parsed.value });
    }
  }
  const exact = parseSemver(token);
  if (!exact.ok) {
    return exact;
  }
  return ok({ op: '=', version: exact.value });
}

const NUMERIC_COMPONENT_PATTERN = /^(0|[1-9]\d*)$/;

function parseNumericRangeComponents(
  rest: string,
  label: string,
  token: string,
): Result<readonly number[], AppError> {
  if (rest.length === 0) {
    return err(appError('unsupported', `Invalid ${label} range`, { token }));
  }
  const rawParts = rest.split('.');
  if (rawParts.length === 0 || rawParts.length > 3) {
    return err(appError('unsupported', `Invalid ${label} range`, { token }));
  }
  const parts: number[] = [];
  for (const raw of rawParts) {
    if (raw.length === 0) {
      return err(appError('unsupported', `Invalid ${label} range`, { token }));
    }
    if (!NUMERIC_COMPONENT_PATTERN.test(raw)) {
      return err(appError('unsupported', `Invalid ${label} range`, { token }));
    }
    parts.push(Number(raw));
  }
  return ok(Object.freeze(parts));
}

function parseCaret(token: string): Result<readonly Comparator[], AppError> {
  if (!token.startsWith('^')) {
    return err(appError('unsupported', 'Expected caret range', { token }));
  }
  const rest = token.slice(1).trim();
  const partsResult = parseNumericRangeComponents(rest, 'caret', token);
  if (!partsResult.ok) {
    return partsResult;
  }
  const parts = partsResult.value;
  const major = parts[0] ?? 0;
  const minor = parts[1];
  const patch = parts[2];
  if (major > 0) {
    const lower = parseSemver(`${major}.${minor ?? 0}.${patch ?? 0}`);
    const upper = parseSemver(`${major + 1}.0.0`);
    if (!lower.ok || !upper.ok) {
      return err(appError('unsupported', 'Invalid caret range', { token }));
    }
    return ok([
      { op: '>=', version: lower.value },
      { op: '<', version: upper.value },
    ]);
  }
  const minorValue = parts[1] ?? 0;
  if (parts.length >= 2 && minorValue > 0) {
    const lower = parseSemver(`0.${minorValue}.${patch ?? 0}`);
    const upper = parseSemver(`0.${minorValue + 1}.0`);
    if (!lower.ok || !upper.ok) {
      return err(appError('unsupported', 'Invalid caret range', { token }));
    }
    return ok([
      { op: '>=', version: lower.value },
      { op: '<', version: upper.value },
    ]);
  }
  if (parts.length === 1) {
    const lower = parseSemver('0.0.0');
    const upper = parseSemver('1.0.0');
    if (!lower.ok || !upper.ok) {
      return err(appError('unsupported', 'Invalid caret range', { token }));
    }
    return ok([
      { op: '>=', version: lower.value },
      { op: '<', version: upper.value },
    ]);
  }
  if (parts.length === 2) {
    const lower = parseSemver('0.0.0');
    const upper = parseSemver('0.1.0');
    if (!lower.ok || !upper.ok) {
      return err(appError('unsupported', 'Invalid caret range', { token }));
    }
    return ok([
      { op: '>=', version: lower.value },
      { op: '<', version: upper.value },
    ]);
  }
  const lowerPatch = patch ?? 0;
  const lower = parseSemver(`0.0.${lowerPatch}`);
  const upper = parseSemver(`0.0.${lowerPatch + 1}`);
  if (!lower.ok || !upper.ok) {
    return err(appError('unsupported', 'Invalid caret range', { token }));
  }
  return ok([
    { op: '>=', version: lower.value },
    { op: '<', version: upper.value },
  ]);
}

function parseTilde(token: string): Result<readonly Comparator[], AppError> {
  if (!token.startsWith('~')) {
    return err(appError('unsupported', 'Expected tilde range', { token }));
  }
  const rest = token.slice(1).trim();
  const partsResult = parseNumericRangeComponents(rest, 'tilde', token);
  if (!partsResult.ok) {
    return partsResult;
  }
  const parts = partsResult.value;
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  let lowerText: string;
  let upperText: string;
  if (parts.length === 1) {
    lowerText = `${major}.0.0`;
    upperText = `${major + 1}.0.0`;
  } else if (parts.length === 2) {
    lowerText = `${major}.${minor}.0`;
    upperText = `${major}.${minor + 1}.0`;
  } else {
    lowerText = `${major}.${minor}.${patch}`;
    upperText = `${major}.${minor + 1}.0`;
  }
  const lower = parseSemver(lowerText);
  const upper = parseSemver(upperText);
  if (!lower.ok || !upper.ok) {
    return err(appError('unsupported', 'Invalid tilde range', { token }));
  }
  return ok([
    { op: '>=', version: lower.value },
    { op: '<', version: upper.value },
  ]);
}

function versionAllowedWithPrerelease(
  version: SemVer,
  comparators: readonly Comparator[],
): boolean {
  if (version.prerelease.length === 0) {
    return true;
  }
  for (const comparator of comparators) {
    const candidate = comparator.version;
    if (
      candidate.major === version.major &&
      candidate.minor === version.minor &&
      candidate.patch === version.patch &&
      candidate.prerelease.length > 0
    ) {
      return true;
    }
  }
  return false;
}

function parseRangeClause(clause: string): Result<readonly Comparator[], AppError> {
  const trimmed = clause.trim();
  if (trimmed.length === 0) {
    return err(appError('unsupported', 'Empty range clause', {}));
  }
  if (trimmed.startsWith('^')) {
    return parseCaret(trimmed);
  }
  if (trimmed.startsWith('~')) {
    return parseTilde(trimmed);
  }
  const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0);
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    const parsed = parseComparatorToken(token);
    if (!parsed.ok) {
      return parsed;
    }
    comparators.push(parsed.value);
  }
  return ok(comparators);
}

function alternativeMatches(
  clauses: readonly string[],
  version: SemVer,
): Result<boolean, AppError> {
  const comparators: Comparator[] = [];
  for (const clause of clauses) {
    const parsed = parseRangeClause(clause);
    if (!parsed.ok) {
      return parsed;
    }
    comparators.push(...parsed.value);
  }
  if (!versionAllowedWithPrerelease(version, comparators)) {
    return ok(false);
  }
  return ok(comparators.every((comparator) => comparatorMatches(comparator, version)));
}

/** Returns whether `version` satisfies an npm-style semver range string. */
export function satisfies(versionText: string, rangeText: string): Result<boolean, AppError> {
  const versionResult = parseSemver(versionText);
  if (!versionResult.ok) {
    return versionResult;
  }
  const trimmedRange = rangeText.trim();
  if (trimmedRange.length === 0) {
    return err(appError('unsupported', 'Empty range', { range: rangeText }));
  }
  const version = versionResult.value;
  const alternatives = rangeText.split('||').map((part) => part.trim());
  if (alternatives.some((alternative) => alternative.length === 0)) {
    return err(appError('unsupported', 'Empty range alternative', { range: rangeText }));
  }
  let matched = false;
  for (const alternative of alternatives) {
    const tokenized = tokenizeAlternative(alternative);
    if (!tokenized.ok) {
      return tokenized;
    }
    const match = alternativeMatches(tokenized.value, version);
    if (!match.ok) {
      return match;
    }
    if (match.value) {
      matched = true;
    }
  }
  return ok(matched);
}

function tokenizeAlternative(alternative: string): Result<readonly string[], AppError> {
  const tokens: string[] = [];
  let rest = alternative.trim();
  if (rest.length === 0) {
    return err(appError('unsupported', 'Empty range alternative', { alternative }));
  }
  while (rest.length > 0) {
    if (rest.startsWith('^') || rest.startsWith('~')) {
      const spaceIndex = rest.indexOf(' ');
      const token = spaceIndex === -1 ? rest : rest.slice(0, spaceIndex);
      const parsed = parseRangeClause(token);
      if (!parsed.ok) {
        return parsed;
      }
      tokens.push(token);
      if (spaceIndex === -1) {
        rest = '';
      } else {
        rest = rest.slice(spaceIndex + 1).trim();
      }
      continue;
    }
    const operatorMatch = rest.match(/^(>=|<=|>|<|=)/);
    if (operatorMatch !== null) {
      const operator = operatorMatch[1] ?? '';
      rest = rest.slice(operator.length).trim();
      const versionToken = readVersionToken(rest);
      if (versionToken === undefined) {
        return err(appError('unsupported', 'Incomplete comparator', { rest }));
      }
      tokens.push(`${operator}${versionToken}`);
      rest = rest.slice(versionToken.length).trim();
      continue;
    }
    const versionToken = readVersionToken(rest);
    if (versionToken === undefined) {
      return err(appError('unsupported', 'Unrecognized range token', { rest }));
    }
    tokens.push(versionToken);
    rest = rest.slice(versionToken.length).trim();
  }
  return ok(Object.freeze(tokens));
}

function readVersionToken(text: string): string | undefined {
  const match = text.match(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/);
  return match?.[1];
}

const DEPENDS_ON_PATTERN = /^([^@]+)@(.+)$/;

function installedMatches(
  installed: readonly InstalledPack[],
  packId: string,
  range: string,
): Result<boolean, AppError> {
  for (const pack of installed) {
    if (pack.id !== packId) {
      continue;
    }
    return satisfies(pack.version, range);
  }
  return ok(false);
}

/**
 * Emits compatibility lint issues for core support and pack dependencies. The core range is
 * checked only when the running core version is supplied; dependencies are always resolved.
 */
export function checkPackCompat(
  manifest: PackManifest,
  coreVersion: string | undefined,
  installed: readonly InstalledPack[],
): readonly LintIssue[] {
  const issues: LintIssue[] = [];
  const packId = manifest.metadata.id;
  const ambrosioRange = manifest.spec.requires.ambrosio;
  const coreMatch: Result<boolean, AppError> =
    coreVersion === undefined ? ok(true) : satisfies(coreVersion, ambrosioRange);
  if (!coreMatch.ok) {
    issues.push({
      rule: 'incompatible-core',
      severity: 'error',
      packId,
      file: 'pack.yaml',
      path: 'spec/requires/ambrosio',
      message: coreMatch.error.message,
    });
  } else if (!coreMatch.value && coreVersion !== undefined) {
    issues.push({
      rule: 'incompatible-core',
      severity: 'error',
      packId,
      file: 'pack.yaml',
      path: 'spec/requires/ambrosio',
      message: `Core version ${coreVersion} does not satisfy ${ambrosioRange}`,
    });
  }
  manifest.spec.dependsOn.forEach((entry, index) => {
    const match = DEPENDS_ON_PATTERN.exec(entry);
    if (match === null) {
      issues.push({
        rule: 'unresolved-dependency',
        severity: 'error',
        packId,
        file: 'pack.yaml',
        path: `spec/dependsOn/${index}`,
        message: `Malformed dependency ${entry}`,
      });
      return;
    }
    const dependencyId = match[1] ?? '';
    const dependencyRange = match[2] ?? '';
    const satisfied = installedMatches(installed, dependencyId, dependencyRange);
    if (!satisfied.ok) {
      issues.push({
        rule: 'unresolved-dependency',
        severity: 'error',
        packId,
        file: 'pack.yaml',
        path: `spec/dependsOn/${index}`,
        message: satisfied.error.message,
      });
      return;
    }
    if (!satisfied.value) {
      issues.push({
        rule: 'unresolved-dependency',
        severity: 'error',
        packId,
        file: 'pack.yaml',
        path: `spec/dependsOn/${index}`,
        message: `No installed pack satisfies ${entry}`,
      });
    }
  });
  return issues;
}

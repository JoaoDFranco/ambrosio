// SPDX-License-Identifier: Apache-2.0
/** Reads and compares the flavour overlay text edited in the agent detail screen. */

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { PutPackageFlavourRequest } from '@ambrosio/schemas';

type Scalar = string | number | boolean;
type OverlayValue = Scalar | Record<string, Scalar>;

function parseScalar(raw: string): Scalar {
  const text = raw.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    return text.slice(1, -1);
  }
  if (text === 'true') {
    return true;
  }
  if (text === 'false') {
    return false;
  }
  return text;
}

/** Builds the starting overlay text for a package that has no overlay yet. */
export function defaultFlavourText(key: string, version: string): string {
  return [
    'apiVersion: ambrosio/v2',
    'kind: PackageFlavour',
    `key: ${key}-flavour`,
    'basePackage:',
    `  key: ${key}`,
    `  versionRange: ^${version}`,
    'tone: neutral',
    '',
  ].join('\n');
}

/**
 * Parses the overlay text: top-level `name: value` lines and one level of two-space indented
 * mappings. The server validates the result against the overlay schema.
 */
export function parseFlavourText(text: string): Result<PutPackageFlavourRequest> {
  const root: Record<string, OverlayValue> = {};
  let nested: Record<string, Scalar> | null = null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      continue;
    }
    const indented = /^\s+/.test(line);
    const separator = line.indexOf(':');
    if (separator <= 0) {
      return err(appError('validation_failed', `Line ${index + 1} needs a "name: value" pair.`));
    }
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1);
    if (indented) {
      if (nested === null) {
        return err(
          appError('validation_failed', `Line ${index + 1} is indented without a parent.`),
        );
      }
      nested[name] = parseScalar(value);
      continue;
    }
    if (value.trim() === '') {
      nested = {};
      root[name] = nested;
    } else {
      nested = null;
      root[name] = parseScalar(value);
    }
  }
  if (root['apiVersion'] === undefined || root['kind'] === undefined) {
    return err(appError('validation_failed', 'The overlay needs apiVersion and kind.'));
  }
  return ok(root as unknown as PutPackageFlavourRequest);
}

function longestCommonSubsequence(before: readonly string[], after: readonly string[]): number[][] {
  const table: number[][] = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      const row = table[i] as number[];
      const below = table[i + 1] as number[];
      row[j] =
        before[i] === after[j]
          ? (below[j + 1] as number) + 1
          : Math.max(below[j] as number, row[j + 1] as number);
    }
  }
  return table;
}

/** Builds a unified diff of the overlay text, or null when nothing changed. */
export function buildFlavourDiff(before: string, after: string): string | null {
  if (before === after) {
    return null;
  }
  const oldLines = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const newLines = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  const table = longestCommonSubsequence(oldLines, newLines);
  const body: string[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      body.push(` ${oldLines[i]}`);
      i += 1;
      j += 1;
    } else if (
      j >= newLines.length ||
      (i < oldLines.length &&
        ((table[i + 1] as number[])[j] as number) >= ((table[i] as number[])[j + 1] as number))
    ) {
      body.push(`-${oldLines[i]}`);
      i += 1;
    } else {
      body.push(`+${newLines[j]}`);
      j += 1;
    }
  }
  return [
    'diff --git a/flavour.yaml b/flavour.yaml',
    '--- a/flavour.yaml',
    '+++ b/flavour.yaml',
    `@@ -${oldLines.length === 0 ? 0 : 1},${oldLines.length} +${newLines.length === 0 ? 0 : 1},${newLines.length} @@`,
    ...body,
    '',
  ].join('\n');
}

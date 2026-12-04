// SPDX-License-Identifier: Apache-2.0
// Organisation identifier scanning for public pack content.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

/** Caller-supplied pattern with a stable id for reporting. */
export type IdentifierPattern = {
  readonly id: string;
  readonly regex: string;
};

/** Location of a pattern match with masked text. */
export type IdentifierFinding = {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly patternId: string;
  readonly masked: string;
};

/** Generic examples only; real lists are supplied by the caller at scan time. */
export const GENERIC_IDENTIFIER_PATTERNS: readonly IdentifierPattern[] = Object.freeze([
  { id: 'example.internal-host', regex: String.raw`[a-z0-9-]+\.example\.internal` },
  { id: 'example.project-key', regex: String.raw`EXAMPLE-\d+` },
]);

function maskMatch(text: string): string {
  if (text.length <= 2) {
    return '*'.repeat(text.length);
  }
  const middle = '*'.repeat(text.length - 2);
  return `${text[0]}${middle}${text[text.length - 1]}`;
}

function compilePattern(pattern: IdentifierPattern): Result<RegExp, AppError> {
  try {
    return ok(new RegExp(pattern.regex, 'g'));
  } catch {
    return err(
      appError('validation_failed', 'Invalid identifier pattern regex', {
        patternId: pattern.id,
        issues: [{ path: 'regex', message: 'Invalid regular expression' }],
      }),
    );
  }
}

/** Scans text files for configured identifier patterns; matches are masked in output. */
export function scanIdentifiers(
  files: readonly { readonly path: string; readonly text: string }[],
  patterns: readonly IdentifierPattern[],
): Result<readonly IdentifierFinding[], AppError> {
  const compiled: Array<{ readonly id: string; readonly regex: RegExp }> = [];
  for (const pattern of patterns) {
    const result = compilePattern(pattern);
    if (!result.ok) {
      return result;
    }
    compiled.push({ id: pattern.id, regex: result.value });
  }
  const findings: IdentifierFinding[] = [];
  for (const file of files) {
    const lines = file.text.split('\n');
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex] ?? '';
      for (const { id, regex } of compiled) {
        regex.lastIndex = 0;
        let match = regex.exec(line);
        while (match !== null) {
          const matched = match[0];
          if (matched.length > 0) {
            findings.push(
              Object.freeze({
                path: file.path,
                line: lineIndex + 1,
                column: (match.index ?? 0) + 1,
                patternId: id,
                masked: maskMatch(matched),
              }),
            );
          }
          if (matched.length === 0) {
            regex.lastIndex += 1;
          }
          match = regex.exec(line);
        }
      }
    }
  }
  return ok(Object.freeze(findings));
}

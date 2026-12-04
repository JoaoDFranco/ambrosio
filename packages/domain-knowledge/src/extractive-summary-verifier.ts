// SPDX-License-Identifier: Apache-2.0
// Extractive check for generated summaries: every sentence cites children and may only state numbers
// and unit keys that appear verbatim in what it cites.

import { appError, err, ok, sha256Hex, type AppError, type Result } from '@ambrosio/kernel';

export type SummarySentence = { readonly text: string; readonly citedUnitIds: readonly string[] };
export type SummaryChild = { readonly text: string; readonly key: string };

// Tokens that contain at least one digit: optional letter prefix/suffix, spec-style numeric core.
const NUMERIC_TOKEN_PATTERN =
  /(?<![A-Za-z0-9_-])(?:[A-Za-z]+)?-?\d+(?:[.,:\-\u2013]\d+)*%?(?:[A-Za-z]+)?(?![A-Za-z0-9_-])/g;
const KEY_PATTERN = /[A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)+/g;

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

/** True when `token` occurs in `haystack` not embedded in a longer alphanumeric run. */
function containsVerbatim(haystack: string, token: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(token, from);
    if (at < 0) {
      return false;
    }
    const before = haystack[at - 1];
    const after = haystack[at + token.length];
    const beforeOk = !isWordChar(before);
    const afterOk = !isWordChar(after);
    if (beforeOk && afterOk) {
      return true;
    }
    from = at + 1;
  }
}

/** Verifies every sentence against its cited children; the first offending sentence and token is reported. */
export function verifySummary(
  summary: { readonly sentences: readonly SummarySentence[] },
  children: Readonly<Record<string, SummaryChild>>,
): Result<void, AppError> {
  if (summary.sentences.length === 0) {
    return err(appError('validation_failed', 'summary has no sentences'));
  }
  for (const [index, sentence] of summary.sentences.entries()) {
    if (sentence.citedUnitIds.length === 0) {
      return err(
        appError('validation_failed', `sentence ${index} cites no child`, { sentence: index }),
      );
    }
    const cited: SummaryChild[] = [];
    for (const id of sentence.citedUnitIds) {
      const child = Object.hasOwn(children, id) ? children[id] : undefined;
      if (child === undefined) {
        return err(
          appError('validation_failed', `sentence ${index} cites unknown child ${id}`, {
            sentence: index,
            token: id,
          }),
        );
      }
      cited.push(child);
    }
    const tokens = new Set<string>([
      ...(sentence.text.match(NUMERIC_TOKEN_PATTERN) ?? []),
      ...(sentence.text.match(KEY_PATTERN) ?? []),
    ]);
    for (const child of Object.values(children)) {
      if (child.key.length > 0 && sentence.text.includes(child.key)) {
        tokens.add(child.key);
      }
    }
    for (const token of tokens) {
      const supported = cited.some(
        (child) => containsVerbatim(child.text, token) || containsVerbatim(child.key, token),
      );
      if (!supported) {
        return err(
          appError(
            'validation_failed',
            `sentence ${index} states ${token}, which no cited child contains`,
            { sentence: index, token },
          ),
        );
      }
    }
  }
  return ok(undefined);
}

/** Stable id of a summary: the scope plus the sorted child revisions it was built from. */
export function summaryId(scope: string, childUnitRevs: readonly string[]): string {
  return sha256Hex(scope + [...childUnitRevs].sort().join(','));
}

export function needsRegeneration(
  previousId: string,
  scope: string,
  revs: readonly string[],
): boolean {
  return previousId !== summaryId(scope, revs);
}

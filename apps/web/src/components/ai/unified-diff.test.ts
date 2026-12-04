// SPDX-License-Identifier: Apache-2.0
import { isErr, isOk } from '@ambrosio/kernel';
import type { ReviewFinding } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { anchorFindings, lineAnchorId, parseUnifiedDiff } from './unified-diff.js';

const headSha = 'a'.repeat(40);
const staleSha = 'b'.repeat(40);
const fingerprint = `sha256:${'c'.repeat(64)}`;

function makeFinding(
  overrides: Partial<ReviewFinding> & Pick<ReviewFinding, 'headSha' | 'location'>,
): ReviewFinding {
  return {
    fingerprint,
    round: 1,
    policyVersion: 'rubrics@1.0.0',
    dimension: 'correctness',
    severity: 'important',
    class: 'example',
    claim: 'Claim text',
    scenario: 'Scenario text',
    references: [{ kind: 'ku', ref: 'topic/example@r1' }],
    humanVerdict: null,
    status: 'open',
    ...overrides,
  } as ReviewFinding;
}

describe('parseUnifiedDiff', () => {
  it('parses multi-file diff with rename, new, deleted and binary files', () => {
    const text = [
      'diff --git a/old/name.ts b/new/name.ts',
      'similarity index 90%',
      'rename from old/name.ts',
      'rename to new/name.ts',
      '--- a/old/name.ts',
      '+++ b/new/name.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git a/added.ts b/added.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/added.ts',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+two',
      'diff --git a/removed.ts b/removed.ts',
      'deleted file mode 100644',
      '--- a/removed.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-gone',
      '-also',
      'diff --git a/image.png b/image.png',
      'Binary files a/image.png and b/image.png differ',
      '',
    ].join('\n');

    const result = parseUnifiedDiff(text);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files).toHaveLength(4);
    expect(result.value.files[0]?.status).toBe('renamed');
    expect(result.value.files[0]?.oldPath).toBe('old/name.ts');
    expect(result.value.files[0]?.newPath).toBe('new/name.ts');
    expect(result.value.files[1]?.status).toBe('added');
    expect(result.value.files[2]?.status).toBe('deleted');
    expect(result.value.files[3]?.binary).toBe(true);
    expect(result.value.files[3]?.hunks).toHaveLength(0);
  });

  it('parses quoted paths, copy headers, binary patches and nulls paths for new or deleted files', () => {
    const text = [
      'diff --git a/"sp ace.ts" b/"sp ace.ts"',
      '--- a/"sp ace.ts"',
      '+++ b/"sp ace.ts"',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git a/from.ts b/to.ts',
      'copy from from.ts',
      'copy to to.ts',
      '--- a/from.ts',
      '+++ b/to.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/empty-add.ts b/empty-add.ts',
      'new file mode 100644',
      'diff --git a/empty-del.ts b/empty-del.ts',
      'deleted file mode 100644',
      'diff --git a/bin.dat b/bin.dat',
      'GIT binary patch',
      'literal 0',
      'zcmpl',
      '',
    ].join('\n');

    const result = parseUnifiedDiff(text);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files[0]?.oldPath).toBe('sp ace.ts');
    expect(result.value.files[1]?.oldPath).toBe('from.ts');
    expect(result.value.files[1]?.newPath).toBe('to.ts');
    expect(result.value.files[2]?.status).toBe('added');
    expect(result.value.files[2]?.oldPath).toBeNull();
    expect(result.value.files[3]?.status).toBe('deleted');
    expect(result.value.files[3]?.newPath).toBeNull();
    expect(result.value.files[4]?.binary).toBe(true);
  });

  it('hunk line numbers and the no-newline marker are correct', () => {
    const text = [
      'diff --git a/file.ts b/file.ts',
      '--- a/file.ts',
      '+++ b/file.ts',
      '@@ -2,2 +2,3 @@',
      ' context',
      '-removed',
      '+added',
      '+tail',
      '\\ No newline at end of file',
      '',
    ].join('\n');

    const result = parseUnifiedDiff(text);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const lines = result.value.files[0]?.hunks[0]?.lines ?? [];
    expect(lines).toEqual([
      { kind: 'context', oldLine: 2, newLine: 2, text: 'context', noNewlineAtEof: false },
      { kind: 'del', oldLine: 3, newLine: null, text: 'removed', noNewlineAtEof: false },
      { kind: 'add', oldLine: null, newLine: 3, text: 'added', noNewlineAtEof: false },
      { kind: 'add', oldLine: null, newLine: 4, text: 'tail', noNewlineAtEof: true },
    ]);
  });

  it('treats a stripped blank context line inside a hunk as empty context', () => {
    const text = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +1,3 @@',
      ' line1',
      '',
      ' line3',
      '',
    ].join('\n');

    const result = parseUnifiedDiff(text);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const lines = result.value.files[0]?.hunks[0]?.lines ?? [];
    expect(lines).toEqual([
      { kind: 'context', oldLine: 1, newLine: 1, text: 'line1', noNewlineAtEof: false },
      { kind: 'context', oldLine: 2, newLine: 2, text: '', noNewlineAtEof: false },
      { kind: 'context', oldLine: 3, newLine: 3, text: 'line3', noNewlineAtEof: false },
    ]);
  });

  it('malformed hunk header or count mismatch returns validation_failed', () => {
    const badHeader = parseUnifiedDiff(
      ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ not a hunk @@', '+x', ''].join(
        '\n',
      ),
    );
    expect(isErr(badHeader)).toBe(true);
    if (!isErr(badHeader)) {
      return;
    }
    expect(badHeader.error.code).toBe('validation_failed');

    const badCounts = parseUnifiedDiff(
      [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,2 +1,1 @@',
        '-only-one',
        '',
      ].join('\n'),
    );
    expect(isErr(badCounts)).toBe(true);
    if (!isErr(badCounts)) {
      return;
    }
    expect(badCounts.error.code).toBe('validation_failed');
  });

  it('returns validation_failed when non-blank input has no file headers', () => {
    const result = parseUnifiedDiff('not a diff');
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('parses unquoted git headers when paths contain spaces', () => {
    const text = [
      'diff --git a/My Image.png b/My Image.png',
      'Binary files a/My Image.png and b/My Image.png differ',
      'diff --git a/mode-only.ts b/mode-only.ts',
      'old mode 100644',
      'new mode 100755',
      '',
    ].join('\n');

    const result = parseUnifiedDiff(text);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files).toHaveLength(2);
    expect(result.value.files[0]?.status).toBe('modified');
    expect(result.value.files[0]?.oldPath).toBe('My Image.png');
    expect(result.value.files[0]?.newPath).toBe('My Image.png');
    expect(result.value.files[0]?.binary).toBe(true);
    expect(result.value.files[1]?.status).toBe('modified');
    expect(result.value.files[1]?.oldPath).toBe('mode-only.ts');
    expect(result.value.files[1]?.newPath).toBe('mode-only.ts');
  });

  it('parses quoted diff headers and --- lines with UTF-8 octal escapes', () => {
    const café = 'caf\u00e9.ts';
    const text = [
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      '@@ -0,0 +1,1 @@',
      '+line',
      '',
    ].join('\n');

    const result = parseUnifiedDiff(text);
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files[0]?.oldPath).toBe(café);
    expect(result.value.files[0]?.newPath).toBe(café);
  });
});

describe('anchorFindings', () => {
  it('maps findings to endLine anchors on the new side', () => {
    const diffText = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -0,0 +1,3 @@',
      '+added line',
      '+second',
      '+third',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diffText);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const finding = makeFinding({
      headSha,
      location: { path: 'src/a.ts', startLine: 2, endLine: 2 },
    });
    const anchored = anchorFindings(parsed.value, headSha, [finding]);
    expect(anchored[0]?.kind).toBe('anchored');
    if (anchored[0]?.kind !== 'anchored') {
      return;
    }
    expect(anchored[0].anchorId).toBe(lineAnchorId('src/a.ts', 'new', 2));
  });

  it('lists stale and outside-diff findings separately', () => {
    const diffText = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -0,0 +1,1 @@',
      '+line',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diffText);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const stale = makeFinding({
      headSha: staleSha,
      location: { path: 'src/a.ts', startLine: 1, endLine: 1 },
    });
    const outside = makeFinding({
      headSha,
      location: { path: 'src/missing.ts', startLine: 1, endLine: 1 },
    });

    const results = anchorFindings(parsed.value, headSha, [stale, outside]);
    expect(results.find((item) => item.finding === stale)?.kind).toBe('stale');
    expect(results.find((item) => item.finding === outside)?.kind).toBe('outside_diff');
  });

  it('treats findings with status stale as stale even when headSha matches', () => {
    const diffText = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -0,0 +1,1 @@',
      '+line',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diffText);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const finding = makeFinding({
      headSha,
      status: 'stale',
      location: { path: 'src/a.ts', startLine: 1, endLine: 1 },
    });
    const results = anchorFindings(parsed.value, headSha, [finding]);
    expect(results[0]?.kind).toBe('stale');
  });

  it('anchors findings on non-ASCII paths from quoted git headers', () => {
    const café = 'caf\u00e9.ts';
    const diffText = [
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      '@@ -0,0 +1,1 @@',
      '+line',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diffText);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const finding = makeFinding({
      headSha,
      location: { path: café, startLine: 1, endLine: 1 },
    });
    const anchored = anchorFindings(parsed.value, headSha, [finding]);
    expect(anchored[0]?.kind).toBe('anchored');
  });
});

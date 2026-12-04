// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { buildSweepSummary, detectSweepHits, matchGlob, parseNameStatus } from './sweep';
import type { CodeAnchor } from './anchors';

describe('parseNameStatus', () => {
  it('parses add, modify, delete, rename and copy lines', () => {
    const parsed = parseNameStatus(
      [
        'A\tsrc/a.ts',
        'M\tsrc/b.ts',
        'D\tsrc/c.ts',
        'R100\tsrc/old.ts\tsrc/new.ts',
        'C75\tsrc/x.ts\tsrc/y.ts',
      ].join('\n'),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toEqual([
        { status: 'A', path: 'src/a.ts' },
        { status: 'M', path: 'src/b.ts' },
        { status: 'D', path: 'src/c.ts' },
        { status: 'R', score: 100, oldPath: 'src/old.ts', newPath: 'src/new.ts' },
        { status: 'C', score: 75, oldPath: 'src/x.ts', newPath: 'src/y.ts' },
      ]);
    }
  });

  it('rejects extra fields, a bare rename token and an out-of-range score', () => {
    for (const line of [
      'M\tsrc/a.ts\textra',
      'R100\tsrc/a.ts\tsrc/b.ts\textra',
      'R\tsrc/a.ts\tsrc/b.ts',
      'R100\tsrc/a.ts',
      'R101\tsrc/a.ts\tsrc/b.ts',
    ]) {
      expect(parseNameStatus(line).ok).toBe(false);
    }
  });

  it('parses a type change and keeps trailing spaces in a path', () => {
    const parsed = parseNameStatus('T\tsrc/a.ts\nM\tsrc/b .ts \r\n');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toEqual([
        { status: 'T', path: 'src/a.ts' },
        { status: 'M', path: 'src/b .ts ' },
      ]);
    }
  });

  it('returns validation_failed for an unparsable line', () => {
    const parsed = parseNameStatus('X\tbroken\n');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('validation_failed');
    }
  });
});

describe('matchGlob', () => {
  it('matches single-segment and recursive globs', () => {
    expect(matchGlob('src/*.ts', 'src/foo.ts')).toBe(true);
    expect(matchGlob('src/**', 'src/nested/foo.ts')).toBe(true);
    expect(matchGlob('src/*.ts', 'src/nested/foo.ts')).toBe(false);
  });

  it('matches several stars within one segment', () => {
    expect(matchGlob('src/*Flag*.scala', 'src/FeatureFlag.scala')).toBe(true);
    expect(matchGlob('src/*Flag*.scala', 'src/Flg.scala')).toBe(false);
    expect(matchGlob('a*b*c', 'aXbYc')).toBe(true);
    expect(matchGlob('a*b*c', 'abc')).toBe(true);
    expect(matchGlob('a*b*c', 'acb')).toBe(false);
  });

  it('does not let the literal pieces of a segment overlap', () => {
    expect(matchGlob('ab*bc', 'abc')).toBe(false);
    expect(matchGlob('ab*bc', 'abbc')).toBe(true);
    expect(matchGlob('a*b*b', 'ab')).toBe(false);
  });

  it('mixes recursive segments with literal and starred segments', () => {
    expect(matchGlob('src/**/*Flag*.scala', 'src/a/b/FeatureFlag.scala')).toBe(true);
    expect(matchGlob('src/**/*Flag*.scala', 'src/FeatureFlag.scala')).toBe(true);
    expect(matchGlob('src/**/gen/*.ts', 'src/a/gen/x.ts')).toBe(true);
    expect(matchGlob('src/**/gen/*.ts', 'src/a/other/x.ts')).toBe(false);
  });
});

describe('detectSweepHits', () => {
  const anchors: CodeAnchor[] = [
    {
      repo: 'ambrosio',
      path: 'src/new.ts',
      symbol: null,
      lineStart: null,
      lineEnd: null,
      blobSha: 'b1',
      snippetHash: 'h1',
      watchGlobs: ['src/**'],
      lastVerifiedSha: null,
    },
  ];

  it('detects renamed paths and watch globs once per anchor', () => {
    const changes = parseNameStatus('R100\tsrc/old.ts\tsrc/new.ts\n');
    expect(changes.ok).toBe(true);
    if (!changes.ok) {
      return;
    }
    const hits = detectSweepHits(changes.value, anchors);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.change.status).toBe('R');
  });

  it('reports each anchor once even when anchors share a path and snippet hash', () => {
    const first = anchors[0];
    if (!first) {
      throw new Error('fixture anchor missing');
    }
    const second: CodeAnchor = { ...first, symbol: 'other', lineStart: 5, lineEnd: 9 };
    const hits = detectSweepHits([{ status: 'M', path: 'src/new.ts' }], [first, second]);
    expect(hits.map((hit) => hit.anchor)).toEqual([first, second]);
  });

  it('detects a hit from a multi-star watch glob alone', () => {
    const first = anchors[0];
    if (!first) {
      throw new Error('fixture anchor missing');
    }
    const globOnly: CodeAnchor = {
      ...first,
      path: 'src/unrelated.ts',
      watchGlobs: ['**/*Flag*.scala'],
    };
    const hits = detectSweepHits([{ status: 'M', path: 'core/FeatureFlag.scala' }], [globOnly]);
    expect(hits).toHaveLength(1);
  });

  const anchor = anchors[0];
  if (!anchor) {
    throw new Error('fixture anchor missing');
  }

  it('summarises hit counts per outcome kind', () => {
    const summary = buildSweepSummary({
      repo: 'ambrosio',
      fromSha: 'aaa',
      toSha: 'bbb',
      hits: [
        {
          anchor,
          change: { status: 'M', path: 'src/new.ts' },
          resolutionKind: 'moved',
        },
        {
          anchor,
          change: { status: 'M', path: 'src/new.ts' },
          resolutionKind: 'pending',
        },
      ],
    });
    expect(summary.repo).toBe('ambrosio');
    expect(summary.fromSha).toBe('aaa');
    expect(summary.toSha).toBe('bbb');
    expect(summary.hitCounts.moved).toBe(1);
    expect(summary.hitCounts.pending).toBe(1);
  });
});

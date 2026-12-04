// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { resolveAnchor, type CodeAnchor } from './anchors';

const anchor: CodeAnchor = {
  repo: 'ambrosio',
  path: 'src/old.ts',
  symbol: 'foo',
  lineStart: 10,
  lineEnd: 12,
  blobSha: 'blob1',
  snippetHash: 'hash1',
  watchGlobs: [],
  lastVerifiedSha: 'sha0',
};

describe('resolveAnchor', () => {
  it('returns unchanged and refreshes last verified SHA when content matches', () => {
    const resolution = resolveAnchor(anchor, {
      headSha: 'sha1',
      path: 'src/old.ts',
      blobSha: 'blob1',
      snippetHash: 'hash1',
      lineStart: 10,
      lineEnd: 12,
    });
    expect(resolution.kind).toBe('unchanged');
    if (resolution.kind === 'unchanged') {
      expect(resolution.lastVerifiedSha).toBe('sha1');
    }
  });

  it('returns unchanged and refreshes the blob SHA when only the rest of the file changed', () => {
    const resolution = resolveAnchor(anchor, {
      headSha: 'sha1',
      path: 'src/old.ts',
      blobSha: 'blob9',
      snippetHash: 'hash1',
      lineStart: 10,
      lineEnd: 12,
    });
    expect(resolution.kind).toBe('unchanged');
    if (resolution.kind === 'unchanged') {
      expect(resolution.anchor.blobSha).toBe('blob9');
      expect(resolution.anchor.snippetHash).toBe('hash1');
      expect(resolution.lastVerifiedSha).toBe('sha1');
    }
  });

  it('returns moved when snippet hash is identical at a new path', () => {
    const resolution = resolveAnchor(anchor, {
      headSha: 'sha1',
      path: 'src/new.ts',
      blobSha: 'blob2',
      snippetHash: 'hash1',
      lineStart: 40,
      lineEnd: 42,
    });
    expect(resolution.kind).toBe('moved');
    if (resolution.kind === 'moved') {
      expect(resolution.anchor.path).toBe('src/new.ts');
      expect(resolution.previousPath).toBe('src/old.ts');
    }
  });

  it('returns changed when snippet hash differs', () => {
    const resolution = resolveAnchor(anchor, {
      headSha: 'sha1',
      path: 'src/old.ts',
      blobSha: 'blob2',
      snippetHash: 'hash2',
      lineStart: 10,
      lineEnd: 12,
    });
    expect(resolution.kind).toBe('changed');
  });

  it('returns deleted when the path content is gone', () => {
    const resolution = resolveAnchor(anchor, {
      headSha: 'sha1',
      path: 'src/old.ts',
      blobSha: null,
      snippetHash: null,
      lineStart: null,
      lineEnd: null,
    });
    expect(resolution.kind).toBe('deleted');
  });

  it('keeps the stored anchor unchanged when snippet hash differs', () => {
    const changed = resolveAnchor(anchor, {
      headSha: 'sha1',
      path: 'src/new.ts',
      blobSha: 'blob2',
      snippetHash: 'hash2',
      lineStart: 10,
      lineEnd: 12,
    });
    expect(changed.kind).toBe('changed');
    if (changed.kind === 'changed') {
      expect(changed.anchor.path).toBe('src/old.ts');
      expect(changed.anchor.snippetHash).toBe('hash1');
    }
  });
});

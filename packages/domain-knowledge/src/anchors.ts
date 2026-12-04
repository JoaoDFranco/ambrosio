// SPDX-License-Identifier: Apache-2.0
// Code anchor model and re-resolution after repository changes.

export type CodeAnchor = {
  readonly repo: string;
  readonly path: string;
  readonly symbol: string | null;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly blobSha: string;
  readonly snippetHash: string;
  readonly watchGlobs: readonly string[];
  readonly lastVerifiedSha: string | null;
};

export type AnchorSnapshot = {
  readonly headSha: string;
  readonly path: string;
  readonly blobSha: string | null;
  readonly snippetHash: string | null;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
};

export type AnchorResolution =
  | {
      readonly kind: 'unchanged';
      readonly anchor: CodeAnchor;
      readonly lastVerifiedSha: string;
    }
  | {
      readonly kind: 'moved';
      readonly anchor: CodeAnchor;
      readonly previousPath: string;
      readonly previousLineStart: number | null;
      readonly previousLineEnd: number | null;
    }
  | { readonly kind: 'changed'; readonly anchor: CodeAnchor }
  | { readonly kind: 'deleted'; readonly anchor: CodeAnchor };

function withAnchor(base: CodeAnchor, patch: Partial<CodeAnchor>): CodeAnchor {
  return {
    repo: patch.repo ?? base.repo,
    path: patch.path ?? base.path,
    symbol: patch.symbol !== undefined ? patch.symbol : base.symbol,
    lineStart: patch.lineStart !== undefined ? patch.lineStart : base.lineStart,
    lineEnd: patch.lineEnd !== undefined ? patch.lineEnd : base.lineEnd,
    blobSha: patch.blobSha ?? base.blobSha,
    snippetHash: patch.snippetHash ?? base.snippetHash,
    watchGlobs: patch.watchGlobs ?? base.watchGlobs,
    lastVerifiedSha:
      patch.lastVerifiedSha !== undefined ? patch.lastVerifiedSha : base.lastVerifiedSha,
  };
}

/** Re-resolves an anchor against content observed at HEAD. */
export function resolveAnchor(anchor: CodeAnchor, snapshot: AnchorSnapshot): AnchorResolution {
  if (snapshot.blobSha === null || snapshot.snippetHash === null) {
    return { kind: 'deleted', anchor };
  }

  const sameSnippet = snapshot.snippetHash === anchor.snippetHash;
  const samePath = snapshot.path === anchor.path;
  const sameLines = snapshot.lineStart === anchor.lineStart && snapshot.lineEnd === anchor.lineEnd;

  // The snippet hash is the identity of the anchored code; an edit elsewhere in the file changes
  // the blob but not the anchor, so only the stored blob SHA is refreshed.
  if (samePath && sameSnippet && sameLines) {
    return {
      kind: 'unchanged',
      anchor: withAnchor(anchor, { blobSha: snapshot.blobSha }),
      lastVerifiedSha: snapshot.headSha,
    };
  }

  if (sameSnippet && (!samePath || !sameLines)) {
    const updated = withAnchor(anchor, {
      path: snapshot.path,
      lineStart: snapshot.lineStart,
      lineEnd: snapshot.lineEnd,
      blobSha: snapshot.blobSha,
      lastVerifiedSha: snapshot.headSha,
    });
    return {
      kind: 'moved',
      anchor: updated,
      previousPath: anchor.path,
      previousLineStart: anchor.lineStart,
      previousLineEnd: anchor.lineEnd,
    };
  }

  return {
    kind: 'changed',
    anchor,
  };
}

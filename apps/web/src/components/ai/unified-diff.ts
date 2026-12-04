// SPDX-License-Identifier: Apache-2.0
/** Git unified diff parser and review finding anchors for the diff viewer. */

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { ReviewFinding } from '@ambrosio/schemas';

export type DiffLineKind = 'add' | 'del' | 'context';

export type DiffLine = {
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
  readonly noNewlineAtEof: boolean;
};

export type DiffHunk = {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly header: string;
  readonly lines: readonly DiffLine[];
};

export type DiffFileStatus = 'added' | 'modified' | 'renamed' | 'deleted';

export type DiffFile = {
  readonly status: DiffFileStatus;
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly binary: boolean;
  readonly hunks: readonly DiffHunk[];
};

export type ParsedDiff = {
  readonly files: readonly DiffFile[];
};

export type AnchoredFinding =
  | { readonly kind: 'anchored'; readonly finding: ReviewFinding; readonly anchorId: string }
  | { readonly kind: 'outside_diff'; readonly finding: ReviewFinding }
  | { readonly kind: 'stale'; readonly finding: ReviewFinding };

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/;

function parseCount(raw: string | undefined): number {
  if (raw === undefined) {
    return 1;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    const bytes: number[] = [];
    for (let index = 0; index < inner.length; index += 1) {
      const character = inner[index];
      if (character === undefined) {
        continue;
      }
      if (character === '\\' && index + 1 < inner.length) {
        const next = inner[index + 1];
        if (next === '"' || next === '\\') {
          bytes.push(next.codePointAt(0) ?? 0);
          index += 1;
          continue;
        }
        const octal = inner.slice(index + 1, index + 4);
        if (/^[0-7]{3}$/.test(octal)) {
          bytes.push(Number.parseInt(octal, 8));
          index += 3;
          continue;
        }
      }
      bytes.push(character.codePointAt(0) ?? 0);
    }
    return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
  }
  return raw;
}

function parseQuotedGitHeaderToken(
  text: string,
  start: number,
): { token: string; end: number } | null {
  if (text[start] !== '"') {
    return null;
  }
  let index = start + 1;
  while (index < text.length) {
    const character = text[index];
    if (character === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (character === '"') {
      return { token: text.slice(start, index + 1), end: index + 1 };
    }
    index += 1;
  }
  return null;
}

function gitSidePath(rawSide: string, sidePrefix: 'a/' | 'b/'): string | null {
  const side = unquoteGitPath(rawSide.trim());
  if (!side.startsWith(sidePrefix)) {
    return null;
  }
  const path = unquoteGitPath(side.slice(sidePrefix.length));
  return path === 'dev/null' ? null : path;
}

function pathFromGitHeader(line: string): { oldPath: string | null; newPath: string | null } {
  const headerPrefix = 'diff --git ';
  if (!line.startsWith(headerPrefix)) {
    return { oldPath: null, newPath: null };
  }
  const rest = line.slice(headerPrefix.length);
  let left: string;
  let right: string;

  if (rest.startsWith('"')) {
    const first = parseQuotedGitHeaderToken(rest, 0);
    if (first === null) {
      return { oldPath: null, newPath: null };
    }
    let cursor = first.end;
    while (cursor < rest.length && rest[cursor] === ' ') {
      cursor += 1;
    }
    const second = parseQuotedGitHeaderToken(rest, cursor);
    if (second === null) {
      return { oldPath: null, newPath: null };
    }
    left = first.token;
    right = second.token;
  } else {
    const bMarker = rest.indexOf(' b/');
    if (bMarker === -1) {
      const match = /^(\S+) (\S+)$/.exec(rest);
      if (match === null) {
        return { oldPath: null, newPath: null };
      }
      left = match[1] ?? '';
      right = match[2] ?? '';
    } else {
      left = rest.slice(0, bMarker);
      right = rest.slice(bMarker + 1);
    }
  }

  return {
    oldPath: gitSidePath(left, 'a/'),
    newPath: gitSidePath(right, 'b/'),
  };
}

function displayPath(file: DiffFile): string {
  return file.newPath ?? file.oldPath ?? '';
}

function lineInFileRange(file: DiffFile, side: 'old' | 'new', line: number): boolean {
  for (const hunk of file.hunks) {
    for (const diffLine of hunk.lines) {
      const candidate = side === 'new' ? diffLine.newLine : diffLine.oldLine;
      if (candidate === line) {
        return true;
      }
    }
  }
  return false;
}

function encodePathForAnchor(path: string): string {
  return path.replace(/[^a-zA-Z0-9._-]/g, (character) => {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      return '';
    }
    return `_x${codePoint.toString(16)}_`;
  });
}

export function lineAnchorId(path: string, side: 'old' | 'new', line: number): string {
  const safePath = encodePathForAnchor(path);
  return `diff-${side}-${safePath}-${line}`;
}

export function anchorFindings(
  diff: ParsedDiff,
  headSha: string,
  findings: readonly ReviewFinding[],
): readonly AnchoredFinding[] {
  return findings.map((finding) => {
    if (finding.headSha !== headSha || finding.status === 'stale') {
      return { kind: 'stale', finding };
    }
    const file = diff.files.find(
      (candidate) =>
        candidate.newPath === finding.location.path || candidate.oldPath === finding.location.path,
    );
    if (file === undefined) {
      return { kind: 'outside_diff', finding };
    }
    const path = file.newPath ?? file.oldPath ?? finding.location.path;
    const endLine = finding.location.endLine;
    if (!lineInFileRange(file, 'new', endLine)) {
      return { kind: 'outside_diff', finding };
    }
    return {
      kind: 'anchored',
      finding,
      anchorId: lineAnchorId(path, 'new', endLine),
    };
  });
}

function parseHunkLines(
  bodyLines: readonly string[],
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
): Result<readonly DiffLine[]> {
  const lines: DiffLine[] = [];
  let oldLine = oldStart;
  let newLine = newStart;
  let oldSeen = 0;
  let newSeen = 0;

  for (const raw of bodyLines) {
    if (raw === '\\ No newline at end of file') {
      const last = lines.at(-1);
      if (last !== undefined) {
        lines[lines.length - 1] = { ...last, noNewlineAtEof: true };
      }
      continue;
    }
    if (raw.length === 0) {
      if (oldSeen >= oldCount && newSeen >= newCount) {
        continue;
      }
      if (oldCount !== newCount || oldSeen >= oldCount || newSeen >= newCount) {
        continue;
      }
      lines.push({
        kind: 'context',
        oldLine,
        newLine,
        text: '',
        noNewlineAtEof: false,
      });
      oldLine += 1;
      newLine += 1;
      oldSeen += 1;
      newSeen += 1;
      continue;
    }
    const prefix = raw[0];
    const text = raw.slice(1);
    if (prefix === ' ') {
      lines.push({
        kind: 'context',
        oldLine,
        newLine,
        text,
        noNewlineAtEof: false,
      });
      oldLine += 1;
      newLine += 1;
      oldSeen += 1;
      newSeen += 1;
      continue;
    }
    if (prefix === '-') {
      lines.push({
        kind: 'del',
        oldLine,
        newLine: null,
        text,
        noNewlineAtEof: false,
      });
      oldLine += 1;
      oldSeen += 1;
      continue;
    }
    if (prefix === '+') {
      lines.push({
        kind: 'add',
        oldLine: null,
        newLine,
        text,
        noNewlineAtEof: false,
      });
      newLine += 1;
      newSeen += 1;
      continue;
    }
    return err(appError('validation_failed', 'unexpected diff line prefix'));
  }

  if (oldSeen !== oldCount || newSeen !== newCount) {
    return err(appError('validation_failed', 'hunk line counts do not match header'));
  }

  return ok(lines);
}

function fileStatusFromFlags(
  oldPath: string | null,
  newPath: string | null,
  renamed: boolean,
  newFile: boolean,
  deletedFile: boolean,
): DiffFileStatus {
  if (renamed) {
    return 'renamed';
  }
  if (newFile || (oldPath === null && newPath !== null)) {
    return 'added';
  }
  if (deletedFile || (newPath === null && oldPath !== null)) {
    return 'deleted';
  }
  return 'modified';
}

export function parseUnifiedDiff(text: string): Result<ParsedDiff> {
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmedInput = normalized.trim();
  const rawLines = normalized.split('\n');
  const files: DiffFile[] = [];
  let index = 0;
  let sawFileHeader = false;

  while (index < rawLines.length) {
    const line = rawLines[index] ?? '';
    if (!line.startsWith('diff --git ')) {
      index += 1;
      continue;
    }

    sawFileHeader = true;
    let { oldPath, newPath } = pathFromGitHeader(line);
    index += 1;
    let renamed = false;
    let binary = false;
    let newFile = false;
    let deletedFile = false;
    let inBinaryPatch = false;
    const hunkLines: DiffHunk[] = [];

    while (index < rawLines.length) {
      const current = rawLines[index] ?? '';
      if (current.startsWith('diff --git ')) {
        break;
      }
      if (current.startsWith('rename from ')) {
        oldPath = current.slice('rename from '.length);
        index += 1;
        continue;
      }
      if (current.startsWith('rename to ')) {
        newPath = current.slice('rename to '.length);
        renamed = true;
        index += 1;
        continue;
      }
      if (current.startsWith('copy from ')) {
        oldPath = current.slice('copy from '.length);
        index += 1;
        continue;
      }
      if (current.startsWith('copy to ')) {
        newPath = current.slice('copy to '.length);
        index += 1;
        continue;
      }
      if (current.startsWith('Binary files ') && current.endsWith(' differ')) {
        binary = true;
        const inner = current.slice('Binary files '.length, -' differ'.length);
        const andIndex = inner.indexOf(' and ');
        if (andIndex !== -1) {
          const aPart = inner.slice(0, andIndex).trim();
          const bPart = inner.slice(andIndex + ' and '.length).trim();
          const parsedOld = gitSidePath(aPart, 'a/');
          const parsedNew = gitSidePath(bPart, 'b/');
          if (parsedOld !== null) {
            oldPath = parsedOld;
          }
          if (parsedNew !== null) {
            newPath = parsedNew;
          }
        }
        index += 1;
        continue;
      }
      if (current.startsWith('--- ')) {
        const pathPart = current.slice(4).trim();
        if (pathPart === '/dev/null') {
          oldPath = null;
        } else {
          const parsed = gitSidePath(pathPart, 'a/');
          if (parsed !== null) {
            oldPath = parsed;
          }
        }
        index += 1;
        continue;
      }
      if (current.startsWith('+++ ')) {
        const pathPart = current.slice(4).trim();
        if (pathPart === '/dev/null') {
          newPath = null;
        } else {
          const parsed = gitSidePath(pathPart, 'b/');
          if (parsed !== null) {
            newPath = parsed;
          }
        }
        index += 1;
        continue;
      }
      if (current.startsWith('new file mode')) {
        newFile = true;
        index += 1;
        continue;
      }
      if (current.startsWith('deleted file mode')) {
        deletedFile = true;
        index += 1;
        continue;
      }
      if (current.startsWith('similarity index')) {
        index += 1;
        continue;
      }
      if (current.startsWith('dissimilarity index')) {
        index += 1;
        continue;
      }
      if (current.startsWith('GIT binary patch')) {
        binary = true;
        inBinaryPatch = true;
        index += 1;
        continue;
      }
      if (inBinaryPatch) {
        index += 1;
        continue;
      }
      const headerMatch = HUNK_HEADER.exec(current);
      if (headerMatch !== null) {
        const oldStart = Number(headerMatch[1]);
        const oldCount = parseCount(headerMatch[2]);
        const newStart = Number(headerMatch[3]);
        const newCount = parseCount(headerMatch[4]);
        const header = current;
        index += 1;
        const body: string[] = [];
        while (index < rawLines.length) {
          const bodyLine = rawLines[index] ?? '';
          if (bodyLine.startsWith('diff --git ')) {
            break;
          }
          if (bodyLine.startsWith('@@ -')) {
            break;
          }
          body.push(bodyLine);
          index += 1;
        }
        const parsedLines = parseHunkLines(body, oldStart, oldCount, newStart, newCount);
        if (!parsedLines.ok) {
          return parsedLines;
        }
        hunkLines.push({
          oldStart,
          oldCount,
          newStart,
          newCount,
          header,
          lines: parsedLines.value,
        });
        continue;
      }
      if (current.length === 0) {
        index += 1;
        continue;
      }
      if (
        current.startsWith('index ') ||
        current.startsWith('old mode') ||
        current.startsWith('new mode')
      ) {
        index += 1;
        continue;
      }
      return err(appError('validation_failed', 'malformed unified diff'));
    }

    const resolvedOldPath = newFile ? null : oldPath;
    const resolvedNewPath = deletedFile ? null : newPath;

    files.push({
      status: fileStatusFromFlags(resolvedOldPath, resolvedNewPath, renamed, newFile, deletedFile),
      oldPath: resolvedOldPath,
      newPath: resolvedNewPath,
      binary,
      hunks: hunkLines,
    });
  }

  if (trimmedInput.length > 0 && !sawFileHeader) {
    return err(appError('validation_failed', 'no diff file headers found'));
  }

  return ok({ files });
}

export function diffFilePath(file: DiffFile): string {
  return displayPath(file);
}

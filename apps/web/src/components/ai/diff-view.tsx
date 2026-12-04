// SPDX-License-Identifier: Apache-2.0
/** Unified diff viewer with review finding anchors and keyboard navigation. */

/* eslint-disable react-refresh/only-export-components -- line cap constant is part of the public API */

import { assertNever } from '@ambrosio/kernel';
import { useMemo, useRef, useState } from 'react';
import type { ReviewFinding } from '@ambrosio/schemas';

import { EmptyState } from '../ui/empty-state.js';
import { Skeleton } from '../ui/skeleton.js';
import {
  anchorFindings,
  diffFilePath,
  lineAnchorId,
  type DiffFile,
  type DiffLine,
  type ParsedDiff,
} from './unified-diff.js';

export const DIFF_MAX_LINES_PER_FILE = 400;

export type DiffViewProps = {
  readonly diff?: ParsedDiff;
  readonly headSha: string;
  readonly findings: readonly ReviewFinding[];
  readonly onSelectFinding: (finding: ReviewFinding) => void;
  readonly loading?: boolean;
  readonly error?: string;
};

function glyphForKind(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return '+';
    case 'del':
      return '−';
    case 'context':
      return ' ';
    default:
      return assertNever(kind);
  }
}

function severityLabel(severity: ReviewFinding['severity']): string {
  switch (severity) {
    case 'important':
      return 'Important';
    case 'nit':
      return 'Nit';
    case 'pre_existing':
      return 'Pre-existing';
    default:
      return assertNever(severity);
  }
}

type DiffLineRowProps = {
  readonly line: DiffLine;
  readonly path: string;
  readonly findings: readonly ReviewFinding[];
  readonly onSelectFinding: (finding: ReviewFinding) => void;
};

function DiffLineRow({
  line,
  path,
  findings,
  onSelectFinding,
}: DiffLineRowProps): React.JSX.Element {
  const anchorId = line.newLine !== null ? lineAnchorId(path, 'new', line.newLine) : undefined;

  return (
    <>
      <tr
        id={anchorId}
        className="diff-line"
        data-kind={line.kind}
        data-glyph={glyphForKind(line.kind)}
        data-anchored={findings.length > 0 ? 'true' : undefined}
      >
        <td className="diff-gutter">{line.oldLine ?? ''}</td>
        <td className="diff-gutter">{line.newLine ?? ''}</td>
        <td className="diff-glyph">{glyphForKind(line.kind)}</td>
        <td className="diff-content">{line.text}</td>
      </tr>
      {findings.map((finding) => (
        <tr key={finding.fingerprint} className="diff-finding-row">
          <td colSpan={4}>
            <button
              type="button"
              className="diff-finding"
              data-severity={finding.severity}
              onClick={() => {
                onSelectFinding(finding);
              }}
            >
              <span className="sr-only">{severityLabel(finding.severity)}: </span>
              {finding.claim}
            </button>
          </td>
        </tr>
      ))}
    </>
  );
}

type DiffFileSectionProps = {
  readonly file: DiffFile;
  readonly headSha: string;
  readonly findings: readonly ReviewFinding[];
  readonly onSelectFinding: (finding: ReviewFinding) => void;
};

function DiffFileSection({
  file,
  headSha,
  findings,
  onSelectFinding,
}: DiffFileSectionProps): React.JSX.Element {
  const path = diffFilePath(file);
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const flatLines = file.hunks.flatMap((hunk) => hunk.lines);
  const oversized = flatLines.length > DIFF_MAX_LINES_PER_FILE;
  const collapsedBySize = oversized && !showAll;

  const findingsByAnchor = useMemo(() => {
    const map = new Map<string, ReviewFinding[]>();
    for (const item of anchorFindings({ files: [file] }, headSha, findings)) {
      if (item.kind === 'anchored') {
        const list = map.get(item.anchorId) ?? [];
        list.push(item.finding);
        map.set(item.anchorId, list);
      }
    }
    return map;
  }, [file, findings, headSha]);

  const hiddenFindings = useMemo(() => {
    if (!collapsedBySize) {
      return [] as ReviewFinding[];
    }
    const hidden: ReviewFinding[] = [];
    for (const item of anchorFindings({ files: [file] }, headSha, findings)) {
      if (item.kind === 'anchored') {
        hidden.push(item.finding);
      }
    }
    return hidden;
  }, [collapsedBySize, file, findings, headSha]);

  return (
    <section className="diff">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          setExpanded((value) => !value);
        }}
      >
        {path}
      </button>
      {expanded ? (
        <>
          {hiddenFindings.length > 0 ? (
            <ul aria-label="Findings in collapsed diff">
              {hiddenFindings.map((finding) => (
                <li key={finding.fingerprint}>{finding.claim}</li>
              ))}
            </ul>
          ) : null}
          {collapsedBySize ? (
            <button
              type="button"
              onClick={() => {
                setShowAll(true);
              }}
            >
              Show full file diff
            </button>
          ) : null}
          {file.binary ? (
            <p>Binary file</p>
          ) : collapsedBySize ? null : (
            <table className="diff-lines">
              <tbody>
                {flatLines.map((line, index) => {
                  const anchorId =
                    line.newLine !== null ? lineAnchorId(path, 'new', line.newLine) : undefined;
                  const lineFindings =
                    anchorId !== undefined ? (findingsByAnchor.get(anchorId) ?? []) : [];
                  return (
                    <DiffLineRow
                      key={`${path}-${index}`}
                      line={line}
                      path={path}
                      findings={lineFindings}
                      onSelectFinding={onSelectFinding}
                    />
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      ) : null}
    </section>
  );
}

export function DiffView({
  diff,
  headSha,
  findings,
  onSelectFinding,
  loading = false,
  error,
}: DiffViewProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);

  const anchoredFindings = useMemo(
    () => (diff !== undefined ? anchorFindings(diff, headSha, findings) : []),
    [diff, findings, headSha],
  );

  const handleContainerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'n' && event.key !== 'p') {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const node = containerRef.current;
    if (node === null) {
      return;
    }
    const buttons = Array.from(node.querySelectorAll<HTMLButtonElement>('button.diff-finding'));
    if (buttons.length === 0) {
      return;
    }
    event.preventDefault();
    const active = document.activeElement;
    const index = buttons.findIndex((button) => button === active);
    const delta = event.key === 'n' ? 1 : -1;
    const nextIndex = index < 0 ? 0 : (index + delta + buttons.length) % buttons.length;
    buttons[nextIndex]?.focus();
  };

  if (loading) {
    return (
      <div aria-label="Loading diff">
        <Skeleton />
      </div>
    );
  }

  if (error !== undefined && error.length > 0) {
    return (
      <div role="alert">
        <p>{error}</p>
      </div>
    );
  }

  if (diff === undefined || diff.files.length === 0) {
    return (
      <EmptyState title="No diff" description="Changes appear here when a diff is available." />
    );
  }

  const stale = anchoredFindings.filter((item) => item.kind === 'stale');
  const outside = anchoredFindings.filter((item) => item.kind === 'outside_diff');

  return (
    <div ref={containerRef} tabIndex={-1} onKeyDown={handleContainerKeyDown}>
      {stale.length > 0 ? (
        <section aria-label="Stale findings">
          <h3>Stale findings</h3>
          <ul>
            {stale.map((item) => (
              <li key={item.finding.fingerprint}>{item.finding.claim}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {outside.length > 0 ? (
        <section aria-label="Outside diff">
          <h3>Outside diff</h3>
          <ul>
            {outside.map((item) => (
              <li key={item.finding.fingerprint}>{item.finding.claim}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {diff.files.map((file) => (
        <DiffFileSection
          key={diffFilePath(file)}
          file={file}
          headSha={headSha}
          findings={findings}
          onSelectFinding={onSelectFinding}
        />
      ))}
    </div>
  );
}

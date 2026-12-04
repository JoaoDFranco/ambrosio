// SPDX-License-Identifier: Apache-2.0
/** Reference chips for AI artifacts. */

import { assertNever } from '@ambrosio/kernel';
import { AlertTriangle } from 'lucide-react';

import { Badge } from '../ui/badge.js';
import { formatCodeAnchor } from './code-block.js';

export type ReferenceKind = 'unit' | 'reference' | 'source' | 'code' | 'pr' | 'run' | 'event';

type ResolvedField = {
  resolved: boolean;
};

export type ChipReference =
  | ({ kind: 'unit'; ref: string } & ResolvedField)
  | ({ kind: 'reference'; key: string } & ResolvedField)
  | ({ kind: 'source'; label: string; sourceId: string } & ResolvedField)
  | ({
      kind: 'code';
      repo: string;
      path: string;
      sha: string;
      startLine: number;
      endLine: number;
    } & ResolvedField)
  | ({ kind: 'pr'; repo: string; number: number; id: string } & ResolvedField)
  | ({ kind: 'run'; id: string } & ResolvedField)
  | ({ kind: 'event'; id: string; label: string } & ResolvedField);

export type ReferenceChipsProps = {
  references: readonly ChipReference[];
  onOpen: (reference: ChipReference) => void;
};

function parseUnitRef(ref: string): { key: string; revision: number } {
  const at = ref.lastIndexOf('@');
  if (at <= 0) {
    return { key: ref, revision: 0 };
  }
  const key = ref.slice(0, at);
  const revisionMatch = /^r(\d+)$/.exec(ref.slice(at + 1));
  const revision = revisionMatch !== null ? Number(revisionMatch[1]) : 0;
  return { key, revision };
}

function agentKeyFromReferenceKey(key: string): string {
  const slash = key.indexOf('/');
  return slash > 0 ? key.slice(0, slash) : key;
}

function chipLabel(reference: ChipReference): string {
  switch (reference.kind) {
    case 'unit': {
      const { key } = parseUnitRef(reference.ref);
      return key;
    }
    case 'reference':
      return reference.key;
    case 'source':
      return reference.label;
    case 'code':
      return formatCodeAnchor(reference);
    case 'pr':
      return `${reference.repo}#${reference.number}`;
    case 'run':
      return reference.id;
    case 'event':
      return reference.label;
    default:
      return assertNever(reference);
  }
}

function accessibleName(reference: ChipReference): string {
  switch (reference.kind) {
    case 'unit': {
      const { key, revision } = parseUnitRef(reference.ref);
      return `Open unit ${key} revision ${revision}`;
    }
    case 'reference':
      return `Open reference ${reference.key}`;
    case 'source':
      return `Open source ${reference.label}`;
    case 'code':
      return `Open code ${reference.repo}/${reference.path}`;
    case 'pr':
      return `Open pull request ${reference.repo}#${reference.number}`;
    case 'run':
      return `Open run ${reference.id}`;
    case 'event':
      return `Open event ${reference.label}`;
    default:
      return assertNever(reference);
  }
}

type ChipBodyProps = {
  reference: ChipReference;
};

function ChipBody({ reference }: ChipBodyProps): React.JSX.Element {
  return (
    <>
      {!reference.resolved ? (
        <AlertTriangle aria-hidden="true" focusable="false" size={14} />
      ) : null}
      <span>
        {reference.resolved ? chipLabel(reference) : `Unresolved: ${chipLabel(reference)}`}
      </span>
    </>
  );
}

type ReferenceChipProps = {
  reference: ChipReference;
  onOpen: (reference: ChipReference) => void;
};

function ReferenceChip({ reference, onOpen }: ReferenceChipProps): React.JSX.Element {
  const stateProps = reference.resolved ? {} : { 'data-state': 'unresolved' as const };

  if (!reference.resolved) {
    return (
      <li>
        <span className="reference-chip" data-testid="reference-chip" {...stateProps}>
          <ChipBody reference={reference} />
        </span>
      </li>
    );
  }

  switch (reference.kind) {
    case 'unit': {
      const { key } = parseUnitRef(reference.ref);
      return (
        <li>
          <a
            className="reference-chip"
            data-testid="reference-chip"
            href={`/brain/units/${encodeURIComponent(key)}`}
            aria-label={accessibleName(reference)}
          >
            <ChipBody reference={reference} />
          </a>
        </li>
      );
    }
    case 'reference': {
      const agentKey = agentKeyFromReferenceKey(reference.key);
      return (
        <li>
          <a
            className="reference-chip"
            data-testid="reference-chip"
            href={`/agents/${encodeURIComponent(agentKey)}/bag`}
            aria-label={accessibleName(reference)}
          >
            <ChipBody reference={reference} />
          </a>
        </li>
      );
    }
    case 'pr':
      return (
        <li>
          <a
            className="reference-chip"
            data-testid="reference-chip"
            href={`/prs/${encodeURIComponent(reference.id)}/review`}
            aria-label={accessibleName(reference)}
          >
            <ChipBody reference={reference} />
          </a>
        </li>
      );
    case 'run':
      return (
        <li>
          <a
            className="reference-chip"
            data-testid="reference-chip"
            href={`/runs/${encodeURIComponent(reference.id)}`}
            aria-label={accessibleName(reference)}
          >
            <ChipBody reference={reference} />
          </a>
        </li>
      );
    case 'source':
    case 'code':
    case 'event':
      return (
        <li>
          <button
            type="button"
            className="reference-chip"
            data-testid="reference-chip"
            aria-label={accessibleName(reference)}
            onClick={() => {
              onOpen(reference);
            }}
          >
            <ChipBody reference={reference} />
          </button>
        </li>
      );
    default:
      return assertNever(reference);
  }
}

export function ReferenceChips({ references, onOpen }: ReferenceChipsProps): React.JSX.Element {
  if (references.length === 0) {
    return (
      <Badge tone="warning" data-testid="references-empty">
        No references
      </Badge>
    );
  }

  return (
    <ul aria-label="References">
      {references.map((reference) => (
        <ReferenceChip key={chipKey(reference)} reference={reference} onOpen={onOpen} />
      ))}
    </ul>
  );
}

function chipKey(reference: ChipReference): string {
  switch (reference.kind) {
    case 'unit':
      return `unit:${reference.ref}:${reference.resolved}`;
    case 'reference':
      return `reference:${reference.key}:${reference.resolved}`;
    case 'source':
      return `source:${reference.sourceId}:${reference.resolved}`;
    case 'code':
      return `code:${reference.repo}:${reference.path}:${reference.sha}:${reference.startLine}:${reference.endLine}:${reference.resolved}`;
    case 'pr':
      return `pr:${reference.id}:${reference.resolved}`;
    case 'run':
      return `run:${reference.id}:${reference.resolved}`;
    case 'event':
      return `event:${reference.id}:${reference.resolved}`;
    default:
      return assertNever(reference);
  }
}

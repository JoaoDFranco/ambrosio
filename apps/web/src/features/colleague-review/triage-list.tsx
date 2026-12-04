// SPDX-License-Identifier: Apache-2.0
/** Suggested colleague review comments grouped by file with include, exclude and edit controls. */

import { useMemo, useState } from 'react';

import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { Textarea } from '../../components/ui/textarea';

export type TriageItem = {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly body: string;
  readonly included: boolean;
  readonly alreadyRaised: boolean;
};

export type TriageListProps = {
  readonly items: readonly TriageItem[];
  readonly disabled?: boolean;
  readonly onIncludedChange: (id: string, included: boolean) => void;
  readonly onBodyChange: (id: string, body: string) => void;
};

function groupByPath(
  items: readonly TriageItem[],
): readonly (readonly [string, readonly TriageItem[]])[] {
  const groups = new Map<string, TriageItem[]>();
  for (const item of items) {
    groups.set(item.path, [...(groups.get(item.path) ?? []), item]);
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right, 'en'));
}

type TriageRowProps = {
  readonly item: TriageItem;
  readonly disabled: boolean;
  readonly onIncludedChange: TriageListProps['onIncludedChange'];
  readonly onBodyChange: TriageListProps['onBodyChange'];
};

function TriageRow({
  item,
  disabled,
  onIncludedChange,
  onBodyChange,
}: TriageRowProps): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  return (
    <li className="stack" data-gap="2" data-testid={`colleague-triage-item-${item.id}`}>
      <div className="cluster" data-gap="2" data-wrap="true">
        <Checkbox
          label={`Include comment on line ${item.line}`}
          checked={item.included}
          disabled={disabled}
          data-testid={`colleague-triage-include-${item.id}`}
          onCheckedChange={(checked) => {
            onIncludedChange(item.id, checked === true);
          }}
        />
        <span className="muted">line {item.line}</span>
        {item.alreadyRaised ? (
          <Badge tone="warning" data-testid={`colleague-triage-raised-${item.id}`}>
            already raised
          </Badge>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={() => {
            setEditing((value) => !value);
          }}
        >
          {editing ? 'Done' : 'Edit'}
        </Button>
      </div>
      {editing ? (
        <Textarea
          aria-label={`Comment text for line ${item.line}`}
          value={item.body}
          disabled={disabled}
          onChange={(event) => {
            onBodyChange(item.id, event.target.value);
          }}
        />
      ) : (
        <blockquote>{item.body}</blockquote>
      )}
    </li>
  );
}

export function TriageList({
  items,
  disabled = false,
  onIncludedChange,
  onBodyChange,
}: TriageListProps): React.JSX.Element {
  const groups = useMemo(() => groupByPath(items), [items]);
  return (
    <section
      className="stack"
      data-gap="4"
      data-testid="colleague-triage"
      aria-label="Suggested comments"
    >
      {groups.length === 0 ? (
        <p className="muted">No suggested comments yet.</p>
      ) : (
        groups.map(([path, rows]) => (
          <div
            key={path}
            className="stack"
            data-gap="2"
            data-testid={`colleague-triage-file-${path}`}
          >
            <h3>{path}</h3>
            <ul className="stack" data-gap="3">
              {rows.map((item) => (
                <TriageRow
                  key={item.id}
                  item={item}
                  disabled={disabled}
                  onIncludedChange={onIncludedChange}
                  onBodyChange={onBodyChange}
                />
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}

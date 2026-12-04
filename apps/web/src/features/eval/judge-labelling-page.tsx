// SPDX-License-Identifier: Apache-2.0
/** Blinded judge labelling: one pair at a time, four support labels and per-flavour measurements. */

import { assertNever } from '@ambrosio/kernel';
import { SUPPORT_LABELS, type SupportLabel } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';

import { useJudgeMeasurements, useJudgeQueue, useRecordJudgeLabel } from '../../api/hooks/eval-v2';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { useKeyMap } from '../../lib/use-key-map';

function labelText(label: SupportLabel): string {
  switch (label) {
    case 'entailed':
      return 'Entailed';
    case 'partial':
      return 'Partial';
    case 'conflict':
      return 'Conflict';
    case 'baseless':
      return 'Baseless';
    default:
      return assertNever(label);
  }
}

function percent(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(0)}%`;
}

/** Shows the next unlabelled item. The queue carries no judge verdict, so none is ever shown. */
export function JudgeLabellingPage(): React.JSX.Element {
  const queue = useJudgeQueue();
  const measurements = useJudgeMeasurements();
  const record = useRecordJudgeLabel();
  const [notice, setNotice] = useState<string | null>(null);

  const current = queue.data?.items[0];
  const remaining = queue.data?.items.length ?? 0;
  const currentId = current?.id;
  const recording = record.isPending;

  const label = (value: SupportLabel): void => {
    if (currentId === undefined || recording) {
      return;
    }
    setNotice(null);
    record.mutate(
      { itemId: currentId, label: value },
      {
        onSuccess: () => {
          setNotice(`Recorded ${value}.`);
        },
        onError: (error) => {
          setNotice(error.title);
        },
      },
    );
  };

  const commands = useMemo<Readonly<Record<string, () => void>>>(
    () =>
      Object.fromEntries(
        SUPPORT_LABELS.map((value, index) => [
          String(index + 1),
          () => {
            label(value);
          },
        ]),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- label closes over the current item and mutation state
    [currentId, recording],
  );
  useKeyMap(commands, current !== undefined);

  return (
    <div className="stack" data-gap="4" data-testid="judge-labelling">
      <header className="stack" data-gap="2">
        <h1>Judge labelling</h1>
        <p className="muted" data-testid="judge-headline">
          {remaining} {remaining === 1 ? 'item' : 'items'} waiting. Labels are recorded blind: no
          judge verdict is shown.
        </p>
      </header>

      <p role="status" aria-live="polite" data-testid="judge-status">
        {notice ?? ''}
      </p>

      {queue.isLoading ? <Skeleton lines={4} /> : null}
      {queue.isError ? <p role="alert">{queue.error.title}</p> : null}
      {queue.isSuccess && current === undefined ? (
        <EmptyState title="Nothing to label" description="The labelling queue is empty." />
      ) : null}

      {current !== undefined ? (
        <section className="stack" data-gap="3" aria-label="Item to label" data-testid="judge-item">
          <h2>{current.question}</h2>
          <ol className="stack" data-gap="2">
            {current.options.map((option) => (
              <li key={option.key} data-testid={`judge-option-${option.key}`}>
                <strong>{option.key}</strong> {option.text}
              </li>
            ))}
          </ol>
          <div
            className="cluster"
            data-gap="2"
            data-wrap="true"
            role="group"
            aria-label="Support label"
          >
            {SUPPORT_LABELS.map((value, index) => (
              <Button
                key={value}
                type="button"
                data-testid={`judge-label-${value}`}
                aria-keyshortcuts={String(index + 1)}
                disabled={recording}
                onClick={() => {
                  label(value);
                }}
              >
                {index + 1} {labelText(value)}
              </Button>
            ))}
          </div>
        </section>
      ) : null}

      <section className="stack" data-gap="2" aria-label="Judge measurements">
        <h2>Measurements by judge flavour</h2>
        {measurements.isError ? <p role="alert">{measurements.error.title}</p> : null}
        {measurements.data !== undefined && measurements.data.items.length === 0 ? (
          <p className="muted">No labels have been recorded yet.</p>
        ) : null}
        <ul data-testid="judge-measurements">
          {(measurements.data?.items ?? []).map((item) => (
            <li key={item.flavour} data-testid={`judge-flavour-${item.flavour}`}>
              <strong>{item.flavour}</strong>: {item.labelled} labelled, agreement{' '}
              {percent(item.agreement)}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

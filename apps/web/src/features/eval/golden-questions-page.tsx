// SPDX-License-Identifier: Apache-2.0
/** Golden questions: owner confirmation of drafted questions, shown by locators and never by copied text. */

import { assertNever } from '@ambrosio/kernel';
import { GOLDEN_STATUSES, type GoldenQuestionView } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';

import { isApiError } from '../../api/errors';
import { useConfirmGoldenQuestion, useGoldenQuestions } from '../../api/hooks/eval-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';

type Status = (typeof GOLDEN_STATUSES)[number];

const SPAN_HASH_PREFIX = 12;

function statusHeading(status: Status): string {
  switch (status) {
    case 'drafted':
      return 'Drafted';
    case 'confirmed':
      return 'Confirmed';
    case 'quarantined':
      return 'Quarantined';
    case 'retired':
      return 'Retired';
    default:
      return assertNever(status);
  }
}

function splitLabel(question: GoldenQuestionView): string {
  return question.origin === 'probe' ? 'tuning' : question.split;
}

type QuestionRowProps = {
  readonly question: GoldenQuestionView;
  readonly busy: boolean;
  readonly onConfirm: (question: GoldenQuestionView) => void;
};

function QuestionRow({ question, busy, onConfirm }: QuestionRowProps): React.JSX.Element {
  const { id } = question;
  return (
    <li className="work-row stack" data-gap="2" data-testid={`golden-${id}`}>
      <div className="cluster" data-gap="2" data-wrap="true">
        <Badge tone="info" data-testid={`golden-stratum-${id}`}>
          {question.stratum}
        </Badge>
        <Badge data-testid={`golden-split-${id}`}>{splitLabel(question)}</Badge>
        <span>{question.question}</span>
      </div>

      <ul className="cluster" data-gap="1" data-wrap="true" aria-label="Evidence locators">
        {question.goldUnitKeys.map((key) => (
          <li key={key}>
            <code className="chip">{key}</code>
          </li>
        ))}
        {question.goldEvidence.map((item) => (
          <li key={`${item.locator}-${item.spanSha256}`}>
            <code className="chip" title={item.spanSha256}>
              {item.locator} ({item.spanSha256.slice(0, SPAN_HASH_PREFIX)})
            </code>
          </li>
        ))}
      </ul>

      <details>
        <summary>Details</summary>
        <dl>
          <dt>Origin</dt>
          <dd>{question.origin}</dd>
          <dt>Scope</dt>
          <dd>{question.scope}</dd>
          <dt>As of</dt>
          <dd>{question.asOf}</dd>
        </dl>
      </details>

      <div className="cluster" data-gap="2" data-wrap="true">
        {question.status === 'drafted' ? (
          <Button
            type="button"
            variant="primary"
            data-testid={`golden-confirm-${id}`}
            disabled={busy}
            onClick={() => {
              onConfirm(question);
            }}
          >
            Confirm
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** Lists golden questions grouped by status with the owner confirmation action. */
export function GoldenQuestionsPage(): React.JSX.Element {
  const questions = useGoldenQuestions();
  const confirm = useConfirmGoldenQuestion();
  const [notice, setNotice] = useState<string | null>(null);

  const items = useMemo(() => questions.data?.items ?? [], [questions.data]);
  const grouped = useMemo(
    () =>
      GOLDEN_STATUSES.map((status) => ({
        status,
        items: items.filter((item) => item.status === status),
      })),
    [items],
  );
  const drafted = grouped.find((group) => group.status === 'drafted')?.items.length ?? 0;

  const handleConfirm = (question: GoldenQuestionView): void => {
    setNotice(null);
    confirm.mutate(
      { id: question.id, request: { updatedAt: question.updatedAt } },
      {
        onSuccess: () => {
          setNotice('Question confirmed.');
        },
        onError: (error) => {
          setNotice(
            isApiError(error) && error.status === 409
              ? 'This question changed; review it again.'
              : error.title,
          );
        },
      },
    );
  };

  return (
    <div className="stack" data-gap="4" data-testid="golden-page">
      <header className="stack" data-gap="2">
        <h1>Golden questions</h1>
        <p className="muted" data-testid="golden-headline">
          {drafted} {drafted === 1 ? 'question awaits' : 'questions await'} confirmation. Evidence
          is shown as locators and span hashes only.
        </p>
      </header>

      <p role="status" aria-live="polite" data-testid="golden-status">
        {notice ?? ''}
      </p>

      {questions.isLoading ? <Skeleton lines={4} /> : null}
      {questions.isError ? <p role="alert">{questions.error.title}</p> : null}
      {questions.isSuccess && items.length === 0 ? (
        <EmptyState title="No golden questions" description="Drafted questions appear here." />
      ) : null}

      {grouped.map((group) =>
        group.items.length === 0 ? null : (
          <section
            key={group.status}
            className="stack"
            data-gap="2"
            aria-label={statusHeading(group.status)}
            data-testid={`golden-group-${group.status}`}
          >
            <h2>
              {statusHeading(group.status)} ({group.items.length})
            </h2>
            <ul className="stack" data-gap="2">
              {group.items.map((question) => (
                <QuestionRow
                  key={question.id}
                  question={question}
                  busy={confirm.isPending}
                  onConfirm={handleConfirm}
                />
              ))}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}

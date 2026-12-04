// SPDX-License-Identifier: Apache-2.0
/** Intake question round with answers, assumptions and external question entry points. */

import { assertNever } from '@ambrosio/kernel';
import type { IntakeQuestion } from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';

import { currentRound, visibleQuestions } from './questions-round';

export type IntakeAnswerInput =
  | { readonly questionId: string; readonly answer: string }
  | { readonly questionId: string; readonly dontKnow: true }
  | { readonly questionId: string; readonly acceptAssumption: true };

export type QuestionsPanelProps = {
  readonly questions: readonly IntakeQuestion[];
  readonly maxRounds: number;
  readonly maxQuestionsPerRound: number;
  readonly externalQuestionsEnabled: boolean;
  readonly ticketProvider: string;
  readonly submitting: boolean;
  readonly onAnswer: (answer: IntakeAnswerInput) => void;
  readonly onAskExternally: (questionId: string) => void;
  readonly onAskInSlack: (questionId: string, channel: string) => Promise<boolean>;
  readonly outboxPath: string;
};

const PROVIDERS_WITHOUT_COMMENTS: readonly string[] = ['none', 'local_md'];

function questionStatusTone(status: IntakeQuestion['status']): BadgeTone {
  switch (status) {
    case 'open':
      return 'warning';
    case 'sent':
      return 'info';
    case 'answered':
      return 'success';
    case 'assumed':
      return 'accent';
    case 'withdrawn':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function QuestionCard({
  question,
  externalQuestionsEnabled,
  ticketProvider,
  submitting,
  onAnswer,
  onAskExternally,
  onAskInSlack,
  outboxPath,
}: {
  readonly question: IntakeQuestion;
  readonly externalQuestionsEnabled: boolean;
  readonly ticketProvider: string;
  readonly submitting: boolean;
  readonly onAnswer: QuestionsPanelProps['onAnswer'];
  readonly onAskExternally: QuestionsPanelProps['onAskExternally'];
  readonly onAskInSlack: QuestionsPanelProps['onAskInSlack'];
  readonly outboxPath: string;
}): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const [slackChannel, setSlackChannel] = useState('');
  const [drafted, setDrafted] = useState(false);
  const isOpen = question.status === 'open';
  const commentsAvailable = !PROVIDERS_WITHOUT_COMMENTS.includes(ticketProvider);

  return (
    <li className="work-row stack" data-gap="2" data-testid={`intake-question-${question.id}`}>
      <div className="cluster" data-gap="2">
        <strong>{question.text}</strong>
        {question.blocking ? <Badge tone="danger">blocking</Badge> : <Badge>optional</Badge>}
        <Badge tone={questionStatusTone(question.status)}>{question.status}</Badge>
      </div>
      <p className="muted">{question.why}</p>
      {question.assumption !== undefined && question.assumption.length > 0 ? (
        <p className="muted">Assumption if unanswered: {question.assumption}</p>
      ) : null}
      {isOpen ? (
        <>
          <Textarea
            aria-label={`Answer to: ${question.text}`}
            value={draft}
            data-testid={`intake-question-${question.id}-answer`}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
          />
          <div className="cluster" data-gap="2">
            <Button
              size="sm"
              variant="primary"
              disabled={submitting || draft.trim().length === 0}
              data-testid={`intake-question-${question.id}-submit`}
              onClick={() => {
                onAnswer({ questionId: question.id, answer: draft.trim() });
                setDraft('');
              }}
            >
              Answer
            </Button>
            <Button
              size="sm"
              disabled={submitting}
              data-testid={`intake-question-${question.id}-unknown`}
              onClick={() => {
                if (question.assumption !== undefined && question.assumption.length > 0) {
                  onAnswer({ questionId: question.id, acceptAssumption: true });
                } else {
                  onAnswer({ questionId: question.id, dontKnow: true });
                }
              }}
            >
              I don&apos;t know
            </Button>
            {externalQuestionsEnabled &&
            commentsAvailable &&
            question.channel !== 'slack_outbox' ? (
              <Button
                size="sm"
                disabled={submitting}
                data-testid={`intake-question-${question.id}-external`}
                onClick={() => {
                  onAskExternally(question.id);
                }}
              >
                Ask externally: ticket comment
              </Button>
            ) : null}
          </div>
          {question.channel === 'slack_outbox' ? (
            <div className="cluster" data-gap="2">
              <Input
                aria-label="Slack channel"
                value={slackChannel}
                data-testid={`intake-question-${question.id}-slack-channel`}
                onChange={(event) => {
                  setSlackChannel(event.target.value);
                }}
              />
              <Button
                size="sm"
                disabled={submitting || slackChannel.trim().length === 0}
                data-testid={`intake-question-${question.id}-slack`}
                onClick={() => {
                  void onAskInSlack(question.id, slackChannel.trim()).then((ok) => {
                    setDrafted(ok);
                  });
                }}
              >
                Draft in Slack outbox
              </Button>
              {drafted ? (
                <Link to={outboxPath} data-testid={`intake-question-${question.id}-outbox-link`}>
                  Review in the outbox
                </Link>
              ) : null}
            </div>
          ) : null}
          {externalQuestionsEnabled && !commentsAvailable && question.channel !== 'slack_outbox' ? (
            <p className="muted" data-testid="intake-external-unavailable">
              Ticket comments need a connected ticket provider.
            </p>
          ) : null}
        </>
      ) : null}
    </li>
  );
}

export function QuestionsPanel({
  questions,
  maxRounds,
  maxQuestionsPerRound,
  externalQuestionsEnabled,
  ticketProvider,
  submitting,
  onAnswer,
  onAskExternally,
  onAskInSlack,
  outboxPath,
}: QuestionsPanelProps): React.JSX.Element {
  const round = currentRound(questions, maxQuestionsPerRound, maxRounds);
  const visible = visibleQuestions(questions, round, maxQuestionsPerRound);
  return (
    <section className="stack" data-gap="3" data-testid="intake-questions" aria-label="Questions">
      <div className="cluster" data-gap="2">
        <h3>Questions</h3>
        <span className="muted" data-testid="intake-round">
          Round {round} of {maxRounds}
        </span>
      </div>
      {visible.length === 0 ? (
        <p className="muted">No questions in this round.</p>
      ) : (
        <ul className="stack work-list" data-gap="2">
          {visible.map((question) => (
            <QuestionCard
              key={question.id}
              question={question}
              externalQuestionsEnabled={externalQuestionsEnabled}
              ticketProvider={ticketProvider}
              submitting={submitting}
              onAnswer={onAnswer}
              onAskExternally={onAskExternally}
              onAskInSlack={onAskInSlack}
              outboxPath={outboxPath}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

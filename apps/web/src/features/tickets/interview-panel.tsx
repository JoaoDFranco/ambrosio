// SPDX-License-Identifier: Apache-2.0
/** Writer interview turn for missing ticket information. */

import type { AgentEvent } from '@ambrosio/schemas';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { SseHookStatus } from '../../api/hooks/tickets';
import { StreamTimeline, type TimelineStep } from '../../components/ai/stream-timeline';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Textarea } from '../../components/ui/textarea';

export type InterviewPanelProps = {
  readonly events: readonly AgentEvent[];
  readonly status: SseHookStatus;
  readonly streamError?: string;
  readonly onSubmit: (message: string) => void;
  readonly onCancel: () => void;
  readonly disabled?: boolean;
};

function latestQuestion(events: readonly AgentEvent[]): string | undefined {
  let text = '';
  for (const event of events) {
    if (event.type === 'delta') {
      text += event.text;
    }
    if (event.type === 'final') {
      for (const block of event.blocks) {
        if (block.kind === 'answer') {
          text = block.text;
        }
      }
    }
    if (event.type === 'error' || event.type === 'unavailable') {
      continue;
    }
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function interviewSteps(
  events: readonly AgentEvent[],
  status: SseHookStatus,
  streamError: string | undefined,
): readonly TimelineStep[] {
  if (events.length === 0 && (status === 'connecting' || status === 'closed')) {
    return [];
  }
  const tail = latestQuestion(events) ?? streamError ?? 'Waiting for the ticket writer…';
  const stepStatus =
    status === 'error' || streamError !== undefined
      ? 'failed'
      : status === 'open' || status === 'connecting'
        ? 'running'
        : status === 'closed'
          ? 'succeeded'
          : 'queued';
  return [
    {
      key: 'ticket-writer',
      title: 'Ticket writer',
      agent: 'ticket-writer',
      status: stepStatus,
      outputTail: tail,
    },
  ];
}

export function InterviewPanel({
  events,
  status,
  streamError,
  onSubmit,
  onCancel,
  disabled = false,
}: InterviewPanelProps): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const cancelSentRef = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);

  const question = useMemo(() => latestQuestion(events), [events]);
  const steps = useMemo(
    () => interviewSteps(events, status, streamError),
    [events, status, streamError],
  );
  const unavailable = events.some((event) => event.type === 'unavailable');
  const gatewayError = useMemo(() => {
    if (streamError !== undefined) {
      return streamError;
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'unavailable') {
        return event.reason;
      }
      if (event?.type === 'error') {
        return event.message;
      }
    }
    return undefined;
  }, [events, streamError]);

  const streaming = status === 'connecting' || status === 'open';
  const idle = events.length === 0 && status === 'closed' && streamError === undefined;

  useEffect(() => {
    if (!streaming) {
      cancelSentRef.current = false;
    }
  }, [streaming]);

  const submitDraft = useCallback((): void => {
    const trimmed = draft.trim();
    if (trimmed.length === 0 || streaming || disabled) {
      return;
    }
    onSubmit(trimmed);
    setDraft('');
  }, [draft, disabled, onSubmit, streaming]);

  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || !streaming || event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!cancelSentRef.current) {
      cancelSentRef.current = true;
      onCancel();
    }
  };

  return (
    <div className="panel tinted">
      <header className="tinted-header">Interview</header>
      <div className="card stack" data-gap="4">
        <h2 id="interview-heading">Writer interview</h2>
        <div
          data-testid="interview-panel"
          ref={panelRef}
          className="stack"
          data-gap="4"
          tabIndex={-1}
          aria-live="polite"
          aria-labelledby="interview-heading"
          onKeyDown={handlePanelKeyDown}
        >
          {idle ? (
            <EmptyState
              title="No interview turn yet"
              description="Send an answer when the writer asks for missing information."
            />
          ) : null}
          {unavailable || gatewayError !== undefined ? (
            <div role="alert" className="stripe" data-tone="danger">
              <p>{gatewayError ?? 'Cursor is unavailable.'}</p>
            </div>
          ) : !idle ? (
            <StreamTimeline
              steps={steps}
              loading={status === 'connecting' && events.length === 0}
            />
          ) : null}

          {question !== undefined && !unavailable && gatewayError === undefined && !idle ? (
            <p className="stripe" data-tone="info">
              <strong>Question</strong>
              <br />
              {question}
            </p>
          ) : null}

          <form
            className="stack"
            data-gap="2"
            onSubmit={(event) => {
              event.preventDefault();
              submitDraft();
            }}
          >
            <label htmlFor="interview-answer">Answer</label>
            <Textarea
              id="interview-answer"
              value={draft}
              disabled={disabled || streaming}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  submitDraft();
                  return;
                }
                if (event.key === 'Escape' && streaming && !event.defaultPrevented) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!cancelSentRef.current) {
                    cancelSentRef.current = true;
                    onCancel();
                  }
                }
              }}
            />
            <div className="cluster" data-gap="3">
              <Button type="submit" disabled={disabled || streaming || draft.trim().length === 0}>
                Send answer
              </Button>
              {streaming ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    if (!cancelSentRef.current) {
                      cancelSentRef.current = true;
                      onCancel();
                    }
                  }}
                >
                  Cancel turn
                </Button>
              ) : null}
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

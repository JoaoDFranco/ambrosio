// SPDX-License-Identifier: Apache-2.0
/** Outbox: approve binds a slack.post approval to destination and payload hash; send carries no token. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import { isToggleModeOn, type OutboxMessageResponse, type OutboxStatus } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';

import { isApiError } from '../../api/errors';
import {
  useApproveOutboxMessage,
  useCreateOutboxMessage,
  useOutbox,
  useSendOutboxMessage,
  useToggles,
} from '../../api/hooks/platform';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';
import { copyTextToClipboard } from '../../lib/clipboard';
import { useApprovedWrite } from '../catalogue/approved-write';

export function statusLabel(status: OutboxStatus): string {
  switch (status) {
    case 'draft':
      return 'Draft';
    case 'awaiting_approval':
      return 'Awaiting approval';
    case 'approved':
      return 'Approved';
    case 'sending':
      return 'Sending';
    case 'sent':
      return 'Sent';
    case 'failed':
      return 'Failed';
    case 'unknown':
      return 'Outcome unknown';
    default:
      return assertNever(status);
  }
}

function statusTone(status: OutboxStatus): BadgeTone {
  switch (status) {
    case 'draft':
    case 'awaiting_approval':
      return 'neutral';
    case 'approved':
    case 'sending':
      return 'info';
    case 'sent':
      return 'success';
    case 'failed':
      return 'danger';
    case 'unknown':
      return 'warning';
    default:
      return assertNever(status);
  }
}

/** The binding string an approval for this destination must carry. */
export function destinationBinding(destination: OutboxMessageResponse['destination']): string {
  if (destination.type === 'thread' && destination.threadTs !== undefined) {
    return `thread:${destination.to}:${destination.threadTs}`;
  }
  return `${destination.type}:${destination.to}`;
}

function approvalPayload(message: OutboxMessageResponse): {
  readonly destination: OutboxMessageResponse['destination'];
  readonly text: string;
  readonly blocks: OutboxMessageResponse['blocks'];
} {
  return { destination: message.destination, text: message.text, blocks: message.blocks };
}

function findingCount(message: OutboxMessageResponse): number {
  return message.scan.secrets + message.scan.pii + message.scan.customerIds;
}

function canApprove(status: OutboxStatus): boolean {
  switch (status) {
    case 'draft':
    case 'awaiting_approval':
      return true;
    case 'approved':
    case 'sending':
    case 'sent':
    case 'failed':
    case 'unknown':
      return false;
    default:
      return assertNever(status);
  }
}

function canSend(status: OutboxStatus): boolean {
  return status === 'approved';
}

function safeDeepLink(link: string | undefined): string | null {
  if (link === undefined) {
    return null;
  }
  return /^(https:\/\/|slack:\/\/)/.test(link) ? link : null;
}

function problemTitle(error: unknown, fallback: string): string {
  return isApiError(error) ? error.title : fallback;
}

type RowProps = {
  readonly message: OutboxMessageResponse;
  readonly postingEnabled: boolean;
  readonly onApprove: (message: OutboxMessageResponse) => void;
};

function OutboxRow({ message, postingEnabled, onApprove }: RowProps): React.JSX.Element {
  const send = useSendOutboxMessage();
  const create = useCreateOutboxMessage();
  const [notice, setNotice] = useState<string | null>(null);
  const [deepLink, setDeepLink] = useState<string | null>(null);
  const [revising, setRevising] = useState(false);
  const [revisedText, setRevisedText] = useState(message.text);
  const findings = findingCount(message);
  const hashMatches = useMemo(() => {
    try {
      return hashPayload(approvalPayload(message)) === message.payloadHash;
    } catch {
      return false;
    }
  }, [message]);

  const runSend = (): void => {
    setNotice(null);
    send.mutate(
      { id: message.id },
      {
        onSuccess: (response) => {
          setDeepLink(safeDeepLink(response.deepLink));
          setNotice(
            response.delivery === 'posted'
              ? 'Posted to Slack.'
              : 'Message is ready to paste in Slack.',
          );
        },
        onError: (error) => {
          setNotice(problemTitle(error, 'The message could not be sent.'));
        },
      },
    );
  };

  const copyMessage = (): void => {
    void copyTextToClipboard(message.text).then((ok) => {
      setNotice(ok ? 'Message copied.' : 'Copy failed.');
    });
  };

  const submitRevision = (): void => {
    create.mutate(
      {
        destination: message.destination,
        text: revisedText,
        blocks: message.blocks,
        source: message.source,
      },
      {
        onSuccess: () => {
          setRevising(false);
          setNotice('A new draft was created and needs its own approval.');
        },
        onError: (error) => {
          setNotice(problemTitle(error, 'The revised draft could not be created.'));
        },
      },
    );
  };

  return (
    <li>
      <Card as="article" data-testid={`outbox-row-${message.id}`}>
        <div className="cluster" data-gap="3" data-wrap="true">
          <Badge tone={statusTone(message.status)}>{statusLabel(message.status)}</Badge>
          <span data-testid={`outbox-destination-${message.id}`}>
            {destinationBinding(message.destination)}
          </span>
        </div>
        <pre className="muted" data-testid={`outbox-preview-${message.id}`}>
          {message.text}
        </pre>
        <p className="muted" data-testid={`outbox-scan-${message.id}`}>
          Classification scan: {message.scan.secrets} secrets, {message.scan.pii} personal data,{' '}
          {message.scan.customerIds} customer ids
        </p>
        {findings > 0 ? (
          <p role="alert">Scan findings must be removed before this message can be approved.</p>
        ) : null}
        {!hashMatches ? (
          <p role="alert">The stored hash does not match the message; it cannot be approved.</p>
        ) : null}
        <div className="cluster" data-gap="2" data-wrap="true">
          {canApprove(message.status) ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={findings > 0 || !hashMatches}
              data-testid={`outbox-approve-${message.id}`}
              onClick={() => {
                onApprove(message);
              }}
            >
              Approve
            </Button>
          ) : null}
          {canSend(message.status) && postingEnabled ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={send.isPending}
              data-testid={`outbox-send-${message.id}`}
              onClick={runSend}
            >
              Send
            </Button>
          ) : null}
          {canSend(message.status) && !postingEnabled ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`outbox-copy-${message.id}`}
                onClick={copyMessage}
              >
                Copy message
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={send.isPending}
                data-testid={`outbox-open-slack-${message.id}`}
                onClick={runSend}
              >
                Open in Slack
              </Button>
            </>
          ) : null}
          {message.status === 'approved' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`outbox-revise-${message.id}`}
              onClick={() => {
                setRevising(true);
              }}
            >
              Revise
            </Button>
          ) : null}
        </div>
        {deepLink !== null ? (
          <a
            href={deepLink}
            target="_blank"
            rel="noreferrer noopener"
            data-testid={`outbox-deeplink-${message.id}`}
          >
            Open in Slack
          </a>
        ) : null}
        {revising ? (
          <div className="stack" data-gap="2">
            <p className="muted">
              An approved draft cannot be edited. Revising creates a new draft that needs a new
              approval.
            </p>
            <Textarea
              aria-label="Revised message"
              value={revisedText}
              onChange={(event) => {
                setRevisedText(event.target.value);
              }}
              data-testid={`outbox-revise-text-${message.id}`}
            />
            <div className="cluster" data-gap="2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={revisedText.trim().length === 0 || create.isPending}
                data-testid={`outbox-revise-submit-${message.id}`}
                onClick={submitRevision}
              >
                Create revised draft
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setRevising(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {notice !== null ? (
          <p role="status" data-testid={`outbox-notice-${message.id}`}>
            {notice}
          </p>
        ) : null}
      </Card>
    </li>
  );
}

/** Lists outbox drafts with the approve-then-send flow. */
export function OutboxPage(): React.JSX.Element {
  const outbox = useOutbox();
  const toggles = useToggles();
  const approve = useApproveOutboxMessage();
  const approved = useApprovedWrite();

  const messages = (outbox.data?.pages ?? []).flatMap((page) => page.items);
  const postingEnabled = (toggles.data?.items ?? []).some(
    (item) => item.key === 'slack.post' && isToggleModeOn(item.mode),
  );

  const requestApproval = (message: OutboxMessageResponse): void => {
    const destination = destinationBinding(message.destination);
    approved.request({
      action: 'slack.post',
      destination,
      binding: { destination },
      summary: `Approve posting this message to ${destination}.`,
      payload: approvalPayload(message),
      run: (approvalId) => approve.mutateAsync({ id: message.id, approvalId }),
    });
  };

  return (
    <div className="stack" data-gap="6" data-testid="outbox-page">
      <h1>Outbox</h1>
      <p className="muted">
        Approving binds the message text and destination. Sending afterwards needs no further
        approval.
      </p>
      {outbox.isError ? <p role="alert">The outbox could not be loaded.</p> : null}
      {outbox.isLoading ? <Skeleton lines={3} /> : null}
      {outbox.data !== undefined && messages.length === 0 ? (
        <EmptyState
          title="Nothing in the outbox"
          description="Drafts appear here before they are posted."
        />
      ) : null}
      <ul className="stack" data-gap="3">
        {messages.map((message) => (
          <OutboxRow
            key={message.id}
            message={message}
            postingEnabled={postingEnabled}
            onApprove={requestApproval}
          />
        ))}
      </ul>
      {approved.error !== null ? <p role="alert">{approved.error}</p> : null}
      {approved.dialog}
    </div>
  );
}

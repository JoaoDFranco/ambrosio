// SPDX-License-Identifier: Apache-2.0
/** Agent chat panel with composer, streaming cancel, and Cursor-only gateway messaging. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatKind } from '@ambrosio/schemas';

import { Button } from '../ui/button.js';
import { EmptyState } from '../ui/empty-state.js';
import { Skeleton } from '../ui/skeleton.js';
import { Textarea } from '../ui/textarea.js';
import { ChatMessage } from './chat-message.js';
import type { ChipReference } from './reference-chips.js';

export type ChatPanelStatus = 'idle' | 'streaming' | 'error' | 'unavailable';

export type ChatPanelMessage = {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly references?: readonly ChipReference[];
  readonly skill?: string;
  readonly createdAt: string;
  readonly streaming?: boolean;
};

export type ChatPanelProps = {
  readonly kind: ChatKind;
  readonly skill: string;
  readonly messages: readonly ChatPanelMessage[];
  readonly status: ChatPanelStatus;
  readonly onSend: (text: string) => void;
  readonly onCancel: () => void;
  readonly error?: string;
  readonly loading?: boolean;
  readonly onOpenReference?: (reference: ChipReference) => void;
};

function kindLabel(kind: ChatKind): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function ChatPanel({
  kind,
  skill,
  messages,
  status,
  onSend,
  onCancel,
  error,
  loading = false,
  onOpenReference,
}: ChatPanelProps): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const cancelSentRef = useRef(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const lastUserMessage = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === 'user') {
        return message.content;
      }
    }
    return undefined;
  }, [messages]);

  const prevStatusRef = useRef(status);

  useEffect(() => {
    if (status !== 'streaming') {
      cancelSentRef.current = false;
    }
  }, [status]);

  useEffect(() => {
    if (prevStatusRef.current === 'streaming' && status !== 'streaming') {
      composerRef.current?.focus();
    }
    prevStatusRef.current = status;
  }, [status]);

  const submitDraft = useCallback((): void => {
    const trimmed = draft.trim();
    if (trimmed.length === 0 || status === 'streaming') {
      return;
    }
    onSend(trimmed);
    setDraft('');
  }, [draft, onSend, status]);

  const cancelStreaming = useCallback((): void => {
    if (status !== 'streaming' || cancelSentRef.current) {
      return;
    }
    cancelSentRef.current = true;
    onCancel();
  }, [onCancel, status]);

  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || status !== 'streaming' || event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancelStreaming();
  };

  const focusPanel = useCallback((): void => {
    panelRef.current?.focus();
  }, []);

  const errorMessage =
    error !== undefined && error.length > 0
      ? error
      : status === 'error'
        ? 'Something went wrong. Try again.'
        : undefined;

  if (loading) {
    return (
      <div aria-label="Loading chat">
        <Skeleton />
      </div>
    );
  }

  const header = (
    <header className="cluster" data-gap="4">
      <h2>{kindLabel(kind)} chat</h2>
      <span className="muted">{skill}</span>
    </header>
  );

  if (status === 'unavailable') {
    return (
      <div
        data-testid="chat-panel"
        ref={panelRef}
        className="chat-column"
        tabIndex={-1}
        onKeyDown={handlePanelKeyDown}
      >
        {header}
        <div className="chat-messages" role="log" aria-live="polite">
          <EmptyState
            title="Cursor is unavailable or out of quota"
            description="Try again when the Cursor gateway is reachable. Ambrosio does not fall back to another model or API key."
          />
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="chat-panel"
      ref={panelRef}
      className="chat-column"
      tabIndex={-1}
      onKeyDown={handlePanelKeyDown}
    >
      {header}

      {errorMessage !== undefined ? (
        <div role="alert">
          <p>{errorMessage}</p>
        </div>
      ) : null}

      <div className="chat-messages" role="log" aria-live="polite" onMouseDown={focusPanel}>
        {messages.length === 0 ? (
          <EmptyState title="No messages yet" description="Send a prompt to start this chat." />
        ) : (
          messages.map((message) => (
            <ChatMessage
              key={message.id}
              role={message.role}
              content={message.content}
              references={message.references}
              skill={message.skill ?? (message.role === 'assistant' ? skill : undefined)}
              createdAt={message.createdAt}
              streaming={message.streaming}
              onOpenReference={onOpenReference}
            />
          ))
        )}
      </div>

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submitDraft();
        }}
      >
        <label htmlFor="chat-composer">Message</label>
        <Textarea
          id="chat-composer"
          data-testid="chat-composer"
          ref={composerRef}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'ArrowUp' &&
              draft.trim().length === 0 &&
              lastUserMessage !== undefined
            ) {
              event.preventDefault();
              setDraft(lastUserMessage);
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              submitDraft();
            }
          }}
          readOnly={status === 'streaming'}
          aria-disabled={status === 'streaming' ? true : undefined}
        />
        <div className="cluster" data-gap="4">
          <Button type="submit" disabled={status === 'streaming' || draft.trim().length === 0}>
            Send
          </Button>
          {status === 'streaming' ? (
            <Button
              type="button"
              variant="danger"
              data-testid="chat-stop"
              onClick={() => {
                cancelStreaming();
              }}
            >
              Stop
            </Button>
          ) : null}
        </div>
      </form>
    </div>
  );
}

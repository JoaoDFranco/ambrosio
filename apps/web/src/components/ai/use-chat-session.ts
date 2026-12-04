// SPDX-License-Identifier: Apache-2.0
/** Connects a chat panel to a chat session: creates the session on first send and streams each turn. */

import type { AgentEvent, ChatKind } from '@ambrosio/schemas';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useChatTurn, useCreateChat } from '../../api/hooks/platform';
import type { ChatPanelMessage, ChatPanelStatus } from './chat-panel';

export type ChatSession = {
  readonly messages: readonly ChatPanelMessage[];
  readonly status: ChatPanelStatus;
  readonly error: string | undefined;
  readonly send: (text: string) => void;
  readonly cancel: () => void;
};

type Turn = { readonly text: string; readonly sequence: number };

function finalText(event: AgentEvent): string | undefined {
  if (event.type !== 'final') {
    return undefined;
  }
  return event.blocks.flatMap((block) => (block.kind === 'answer' ? [block.text] : [])).join('\n');
}

/** Returns the transcript, status and send/cancel handlers for one chat kind and subject. */
export function useChatSession(kind: ChatKind, subjectRef?: string): ChatSession {
  const createChat = useCreateChat();
  const [chatId, setChatId] = useState<string | undefined>();
  const [turn, setTurn] = useState<Turn | undefined>();
  const [history, setHistory] = useState<readonly ChatPanelMessage[]>([]);
  const [error, setError] = useState<string | undefined>();
  const sequenceRef = useRef(0);
  const stream = useChatTurn(turn === undefined ? undefined : chatId, {
    message: turn?.text ?? '',
  });

  const streamedText = stream.events
    .flatMap((event) => (event.type === 'delta' ? [event.text] : []))
    .join('');
  const last = stream.events.at(-1);
  const settled = last !== undefined && ['final', 'error', 'unavailable'].includes(last.type);
  const unavailable = last?.type === 'unavailable';

  useEffect(() => {
    if (turn === undefined || last === undefined || !settled) {
      return;
    }
    const text = finalText(last) ?? streamedText;
    if (last.type === 'error') {
      setError(last.message);
    }
    setHistory((previous) => [
      ...previous,
      {
        id: `assistant-${turn.sequence}`,
        role: 'assistant',
        content: text,
        createdAt: new Date().toISOString(),
      },
    ]);
    setTurn(undefined);
  }, [last, settled, streamedText, turn]);

  const send = useCallback(
    (text: string): void => {
      setError(undefined);
      sequenceRef.current += 1;
      const sequence = sequenceRef.current;
      setHistory((previous) => [
        ...previous,
        {
          id: `user-${sequence}`,
          role: 'user',
          content: text,
          createdAt: new Date().toISOString(),
        },
      ]);
      const begin = (id: string): void => {
        setChatId(id);
        setTurn({ text, sequence });
      };
      if (chatId !== undefined) {
        begin(chatId);
        return;
      }
      createChat.mutate(
        { chatKind: kind, ...(subjectRef === undefined ? {} : { subjectRef }) },
        {
          onSuccess: (session) => {
            begin(session.id);
          },
          onError: () => {
            setError('The chat could not be started.');
          },
        },
      );
    },
    [chatId, createChat, kind, subjectRef],
  );

  const cancel = useCallback((): void => {
    setTurn(undefined);
  }, []);

  const messages: readonly ChatPanelMessage[] =
    turn !== undefined && streamedText.length > 0
      ? [
          ...history,
          {
            id: `assistant-${turn.sequence}`,
            role: 'assistant',
            content: streamedText,
            createdAt: new Date().toISOString(),
            streaming: true,
          },
        ]
      : history;

  const status: ChatPanelStatus = unavailable
    ? 'unavailable'
    : error !== undefined
      ? 'error'
      : turn !== undefined || createChat.isPending
        ? 'streaming'
        : 'idle';

  return { messages, status, error, send, cancel };
}

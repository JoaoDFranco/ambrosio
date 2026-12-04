// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useChatSession } from './use-chat-session';

const hooks = vi.hoisted(() => ({ useCreateChat: vi.fn(), useChatTurn: vi.fn() }));

vi.mock('../../api/hooks/platform', () => ({
  useCreateChat: hooks.useCreateChat,
  useChatTurn: hooks.useChatTurn,
}));

const mutate = vi.fn();

afterEach(() => {
  vi.clearAllMocks();
});

describe('useChatSession', () => {
  it('creates the session on first send and records the user message', () => {
    hooks.useCreateChat.mockReturnValue({ mutate, isPending: false });
    hooks.useChatTurn.mockReturnValue({ events: [], status: 'closed' });
    const { result } = renderHook(() => useChatSession('brain', 'project:demo'));
    act(() => {
      result.current.send('What is a graph?');
    });
    expect(mutate.mock.calls[0]?.[0]).toEqual({ chatKind: 'brain', subjectRef: 'project:demo' });
    expect(result.current.messages[0]).toMatchObject({ role: 'user', content: 'What is a graph?' });
  });

  it('streams the answer into the transcript once the session exists', () => {
    hooks.useCreateChat.mockReturnValue({
      mutate: (_request: unknown, options: { onSuccess: (session: { id: string }) => void }) => {
        options.onSuccess({ id: 'chat-1' });
      },
      isPending: false,
    });
    hooks.useChatTurn.mockImplementation((id: string | undefined) => ({
      events:
        id === undefined
          ? []
          : [
              { type: 'delta', text: 'A graph ' },
              { type: 'final', blocks: [{ kind: 'answer', text: 'A graph has nodes.' }] },
            ],
      status: 'open',
    }));
    const { result } = renderHook(() => useChatSession('brain'));
    act(() => {
      result.current.send('What is a graph?');
    });
    expect(result.current.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'A graph has nodes.',
    });
    expect(result.current.status).toBe('idle');
  });
});

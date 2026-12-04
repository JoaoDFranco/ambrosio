// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ChatPanel, type ChatPanelMessage } from './chat-panel.js';
import { FloatingWindow } from './floating-window.js';

const baseMessages: ChatPanelMessage[] = [
  {
    id: 'm1',
    role: 'user',
    content: 'First question',
    createdAt: '2026-01-01T12:00:00.000Z',
  },
  {
    id: 'm2',
    role: 'user',
    content: 'Last saved prompt',
    createdAt: '2026-01-01T12:01:00.000Z',
  },
];

describe('ChatPanel composer', () => {
  it('Enter sends, Shift+Enter adds newline, and empty input is not sent', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();

    render(
      <ChatPanel
        kind="brain"
        skill="brain-ask"
        messages={[]}
        status="idle"
        onSend={onSend}
        onCancel={() => {}}
      />,
    );

    const composer = screen.getByTestId('chat-composer');
    await user.type(composer, 'hello');
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('hello');

    onSend.mockClear();
    await user.clear(composer);
    await user.type(composer, 'line one');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await user.type(composer, 'line two');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('line one\nline two');

    onSend.mockClear();
    await user.type(composer, '   ');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('ArrowUp in an empty composer recalls the last user message', async () => {
    const user = userEvent.setup();

    render(
      <ChatPanel
        kind="brain"
        skill="brain-ask"
        messages={baseMessages}
        status="idle"
        onSend={() => {}}
        onCancel={() => {}}
      />,
    );

    const composer = screen.getByTestId('chat-composer');
    await user.click(composer);
    await user.keyboard('{ArrowUp}');
    expect(composer).toHaveValue('Last saved prompt');
  });

  it('disables Send and shows Stop while streaming', () => {
    render(
      <ChatPanel
        kind="run"
        skill="run-chat"
        messages={baseMessages}
        status="streaming"
        onSend={() => {}}
        onCancel={() => {}}
      />,
    );

    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByTestId('chat-stop')).toBeInTheDocument();
  });

  it('Stop button calls onCancel once', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();

    render(
      <ChatPanel
        kind="run"
        skill="run-chat"
        messages={baseMessages}
        status="streaming"
        onSend={() => {}}
        onCancel={onCancel}
      />,
    );

    await user.click(screen.getByTestId('chat-stop'));
    await user.click(screen.getByTestId('chat-stop'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('unavailable status shows the Cursor unavailable message with no fallback option', () => {
    render(
      <ChatPanel
        kind="ticket"
        skill="ticket-writer"
        messages={[]}
        status="unavailable"
        onSend={() => {}}
        onCancel={() => {}}
      />,
    );

    expect(screen.getByText(/Cursor is unavailable or out of quota/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /API key/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /alternative model/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Ticket chat/i)).toBeInTheDocument();
  });

  it('Escape while streaming calls onCancel once after sending from the composer', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <ChatPanel
        kind="run"
        skill="run-chat"
        messages={[]}
        status="idle"
        onSend={onSend}
        onCancel={onCancel}
      />,
    );

    const composer = screen.getByTestId('chat-composer');
    await user.type(composer, 'stream me');
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('stream me');

    rerender(
      <ChatPanel
        kind="run"
        skill="run-chat"
        messages={[
          ...baseMessages,
          {
            id: 'm3',
            role: 'user',
            content: 'stream me',
            createdAt: '2026-01-01T12:02:00.000Z',
          },
        ]}
        status="streaming"
        onSend={onSend}
        onCancel={onCancel}
      />,
    );

    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows a default alert when status is error without a message', () => {
    render(
      <ChatPanel
        kind="run"
        skill="run-chat"
        messages={baseMessages}
        status="error"
        onSend={() => {}}
        onCancel={() => {}}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/something went wrong/i);
  });

  it('Escape while streaming calls onCancel once when Stop has focus', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();

    render(
      <ChatPanel
        kind="run"
        skill="run-chat"
        messages={baseMessages}
        status="streaming"
        onSend={() => {}}
        onCancel={onCancel}
      />,
    );

    await user.click(screen.getByTestId('chat-stop'));
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('Escape while streaming cancels the chat inside a floating window without closing it', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onClose = vi.fn();

    render(
      <FloatingWindow
        id="chat-win"
        title="Run chat"
        initialRect={{ left: 0, top: 0, width: 400, height: 300 }}
        onClose={onClose}
        onMinimise={() => {}}
      >
        <ChatPanel
          kind="run"
          skill="run-chat"
          messages={baseMessages}
          status="streaming"
          onSend={() => {}}
          onCancel={onCancel}
        />
      </FloatingWindow>,
    );

    await user.click(screen.getByTestId('chat-stop'));
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('assistant message with raw HTML renders as sanitised text', () => {
    render(
      <ChatPanel
        kind="brain"
        skill="brain-ask"
        messages={[
          {
            id: 'a1',
            role: 'assistant',
            content: '<script>alert(1)</script>\n\nSanitised hello',
            createdAt: '2026-01-01T12:02:00.000Z',
          },
        ]}
        status="idle"
        onSend={() => {}}
        onCancel={() => {}}
      />,
    );

    expect(document.querySelector('script')).not.toBeInTheDocument();
    expect(screen.getByText('Sanitised hello')).toBeInTheDocument();
  });
});

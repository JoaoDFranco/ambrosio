// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the outbox screen: approve binds destination and hash, send takes no token. */

import { hashPayload } from '@ambrosio/kernel';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OUTBOX_STATUSES } from '@ambrosio/schemas';

import { OutboxPage, statusLabel } from './outbox-page';

const useOutbox = vi.hoisted(() => vi.fn());
const useToggles = vi.hoisted(() => vi.fn());
const useApproveOutboxMessage = vi.hoisted(() => vi.fn());
const useSendOutboxMessage = vi.hoisted(() => vi.fn());
const useCreateOutboxMessage = vi.hoisted(() => vi.fn());
const useCreateApproval = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({
  useOutbox,
  useToggles,
  useApproveOutboxMessage,
  useSendOutboxMessage,
  useCreateOutboxMessage,
  useCreateApproval,
}));

const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const destination = { type: 'channel', to: '#team' } as const;

function message(
  id: string,
  status: string,
  scan = { secrets: 0, pii: 0, customerIds: 0 },
): Record<string, unknown> {
  const text = `hello ${id}`;
  return {
    id,
    destination,
    text,
    blocks: null,
    source: { kind: 'run', id: 'r1' },
    scan,
    payloadHash: hashPayload({ destination, text, blocks: null }),
    status,
  };
}

const approveMutate = vi.fn();
const sendMutate = vi.fn();
const approvalMutate = vi.fn();

function setup(messages: Record<string, unknown>[], postingMode = 'on'): void {
  useOutbox.mockReturnValue({
    data: { pages: [{ items: messages }] },
    isLoading: false,
    isError: false,
  });
  useToggles.mockReturnValue({
    data: {
      items: [{ key: 'slack.post', mode: postingMode, locked: false, setByLayer: 'personal' }],
    },
  });
  render(<OutboxPage />);
}

beforeEach(() => {
  approveMutate.mockResolvedValue({});
  useApproveOutboxMessage.mockReturnValue({ mutateAsync: approveMutate });
  useSendOutboxMessage.mockReturnValue({ mutate: sendMutate, isPending: false });
  useCreateOutboxMessage.mockReturnValue({ mutate: vi.fn(), isPending: false });
  approvalMutate.mockResolvedValue({ id: APPROVAL_ID });
  useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('OutboxPage', () => {
  it('creates a slack.post approval bound to the destination and approves with its id', async () => {
    const user = userEvent.setup();
    setup([message('m1', 'draft')]);

    await user.click(screen.getByTestId('outbox-approve-m1'));
    expect(screen.getByTestId('confirm-write-dialog')).toHaveTextContent('channel:#team');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(approveMutate).toHaveBeenCalledWith({ id: 'm1', approvalId: APPROVAL_ID });
    });
    expect(approvalMutate.mock.calls[0]?.[0]).toMatchObject({
      action: 'slack.post',
      binding: { destination: 'channel:#team' },
      payload: { destination, text: 'hello m1', blocks: null },
    });
  });

  it('sends an approved message without any approval id', async () => {
    const user = userEvent.setup();
    setup([message('m2', 'approved')]);

    await user.click(screen.getByTestId('outbox-send-m2'));

    expect(sendMutate).toHaveBeenCalledTimes(1);
    expect(sendMutate.mock.calls[0]?.[0]).toEqual({ id: 'm2' });
    expect(approvalMutate).not.toHaveBeenCalled();
  });

  it('only offers Send on approved rows', () => {
    setup([message('d1', 'draft'), message('s1', 'sent')]);

    expect(screen.queryByTestId('outbox-send-d1')).toBeNull();
    expect(screen.queryByTestId('outbox-send-s1')).toBeNull();
  });

  it('disables Approve while scan findings exist', () => {
    setup([message('m3', 'draft', { secrets: 1, pii: 0, customerIds: 0 })]);

    expect(screen.getByTestId('outbox-approve-m3')).toBeDisabled();
    expect(screen.getByText(/Scan findings must be removed/)).toBeInTheDocument();
  });

  it('shows the problem title when send is refused with a conflict', async () => {
    const user = userEvent.setup();
    sendMutate.mockImplementation(
      (_variables: unknown, options: { onError: (value: unknown) => void }) => {
        options.onError({ status: 409, code: 'conflict', title: 'Message is not approved' });
      },
    );
    setup([message('m4', 'approved')]);

    await user.click(screen.getByTestId('outbox-send-m4'));

    expect(screen.getByTestId('outbox-notice-m4')).toHaveTextContent('Message is not approved');
  });

  it('replaces Send with copy and an Open in Slack deep link when posting is off', async () => {
    const user = userEvent.setup();
    sendMutate.mockImplementation(
      (_variables: unknown, options: { onSuccess: (value: unknown) => void }) => {
        options.onSuccess({
          delivery: 'copy_and_link',
          deepLink: 'https://slack.com/app_redirect?channel=C1',
        });
      },
    );
    setup([message('m5', 'approved')], 'off');

    expect(screen.queryByTestId('outbox-send-m5')).toBeNull();
    expect(screen.getByTestId('outbox-copy-m5')).toBeInTheDocument();
    await user.click(screen.getByTestId('outbox-open-slack-m5'));

    expect(screen.getByTestId('outbox-deeplink-m5')).toHaveAttribute(
      'href',
      'https://slack.com/app_redirect?channel=C1',
    );
  });

  it('labels every outbox status', () => {
    for (const status of OUTBOX_STATUSES) {
      expect(statusLabel(status).length).toBeGreaterThan(0);
    }
  });

  it('offers Revise on an approved draft and creates a new draft', async () => {
    const user = userEvent.setup();
    const create = vi.fn();
    useCreateOutboxMessage.mockReturnValue({ mutate: create, isPending: false });
    setup([message('m6', 'approved')]);

    await user.click(screen.getByTestId('outbox-revise-m6'));
    await user.click(screen.getByTestId('outbox-revise-submit-m6'));

    expect(create.mock.calls[0]?.[0]).toMatchObject({ text: 'hello m6', destination });
  });
});

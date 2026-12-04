// SPDX-License-Identifier: Apache-2.0
/** External write confirmation dialog. */

import { hashPayload } from '@ambrosio/kernel';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfirmWriteDialog } from './confirm-write-dialog.js';

describe('ConfirmWriteDialog', () => {
  beforeAll(() => {
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
  });

  it('shows the exact payload, destination and hash, and confirm submits once', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const payload = { channel: '#eng', text: 'Hello team' };
    const payloadHash = hashPayload(payload);

    render(
      <ConfirmWriteDialog
        open
        action="slack.post"
        destination="#eng"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2099-01-01T00:00:00.000Z"
        summary="Post digest snippet"
        onConfirm={onConfirm}
        onCancel={onCancel}
        pending={false}
      />,
    );

    expect(screen.getByTestId('confirm-write-dialog')).toBeInTheDocument();
    expect(screen.getByText('#eng')).toBeInTheDocument();
    expect(screen.getByText(payloadHash)).toBeInTheDocument();
    expect(screen.getByText(/"channel": "#eng"/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({ payloadHash });
  });

  it('ignores a second Confirm click after the first succeeds', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const payload = { ok: true };
    const payloadHash = hashPayload(payload);

    render(
      <ConfirmWriteDialog
        open
        action="files.write_outside"
        destination="/tmp/outside.txt"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2099-06-01T12:05:00.000Z"
        summary="Write file"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
        pending={false}
      />,
    );

    const confirm = screen.getByRole('button', { name: 'Confirm' });
    await user.click(confirm);
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('disables Confirm while pending', () => {
    const payload = { ok: true };
    const payloadHash = hashPayload(payload);

    render(
      <ConfirmWriteDialog
        open
        action="files.write_outside"
        destination="/tmp/outside.txt"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2099-06-01T12:05:00.000Z"
        summary="Write file"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending
      />,
    );

    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
  });

  it('shows COMMENT binding for colleague review and Slack destination binding', () => {
    const payload = { comments: [] };
    const payloadHash = hashPayload(payload);
    const headSha = 'abc123def456';

    const { rerender } = render(
      <ConfirmWriteDialog
        open
        action="github.review.colleague"
        destination="acme/widgets#42"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2099-01-01T00:00:00.000Z"
        headSha={headSha}
        summary="Post review"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending={false}
      />,
    );

    expect(
      screen.getByText(/Review event: COMMENT, bound to head abc123def456/i),
    ).toBeInTheDocument();

    rerender(
      <ConfirmWriteDialog
        open
        action="slack.post"
        destination="#alerts"
        payload={{ channel: '#alerts', text: 'Hi' }}
        payloadHash={hashPayload({ channel: '#alerts', text: 'Hi' })}
        expiresAt="2099-01-01T00:00:00.000Z"
        summary="Post message"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending={false}
      />,
    );

    expect(screen.getByText(/Bound to destination #alerts/i)).toBeInTheDocument();
  });

  it('disables Confirm at the exact expiry instant using a fixed clock', () => {
    const expiresAt = '2020-06-15T10:30:00.000Z';
    const expiresAtMs = Date.parse(expiresAt);
    const payload = { ok: true };
    const payloadHash = hashPayload(payload);

    render(
      <ConfirmWriteDialog
        open
        action="files.write_outside"
        destination="/tmp/outside.txt"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt={expiresAt}
        summary="Write file"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending={false}
        now={() => expiresAtMs}
      />,
    );

    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
    expect(screen.getByText(/\(Expired\)/)).toBeInTheDocument();
  });

  it('disables confirm when the payload hash mismatches or the approval expired', () => {
    const payload = { ok: true };
    const payloadHash = hashPayload(payload);

    const { rerender } = render(
      <ConfirmWriteDialog
        open
        action="files.write_outside"
        destination="/tmp/outside.txt"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2099-06-01T12:05:00.000Z"
        summary="Write file"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending={false}
      />,
    );

    rerender(
      <ConfirmWriteDialog
        open
        action="files.write_outside"
        destination="/tmp/outside.txt"
        payload={{ ok: false }}
        payloadHash={payloadHash}
        expiresAt="2099-06-01T12:05:00.000Z"
        summary="Write file"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending={false}
      />,
    );

    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/payload changed/i);

    rerender(
      <ConfirmWriteDialog
        open
        action="files.write_outside"
        destination="/tmp/outside.txt"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2000-01-01T00:00:00.000Z"
        summary="Write file"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        pending={false}
      />,
    );

    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
  });

  it('focuses Cancel first and Escape cancels without confirming', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const payload = { text: 'Hi' };
    const payloadHash = hashPayload(payload);

    render(
      <ConfirmWriteDialog
        open
        action="slack.post"
        destination="#general"
        payload={payload}
        payloadHash={payloadHash}
        expiresAt="2099-01-01T00:00:00.000Z"
        summary="Post message"
        onConfirm={onConfirm}
        onCancel={onCancel}
        pending={false}
      />,
    );

    const cancel = screen.getByRole('button', { name: 'Cancel' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });

    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { InvariantError } from '@ambrosio/kernel';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Button } from './button.js';
import { TOAST_DURATION_MS, ToastProvider, useToast } from './toast.js';

function ToastProbe(): React.JSX.Element {
  const toastApi = useToast();
  return (
    <Button
      type="button"
      onClick={(): void => {
        toastApi.toast({ title: 'Saved', variant: 'success', description: 'All good.' });
      }}
    >
      Show toast
    </Button>
  );
}

function ErrorToastProbe(): React.JSX.Element {
  const toastApi = useToast();
  return (
    <Button
      type="button"
      onClick={(): void => {
        toastApi.toast({ title: 'Failed', variant: 'error', description: 'Try again.' });
      }}
    >
      Show error
    </Button>
  );
}

describe('Toast', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('announces success in a polite status region and auto-dismisses after TOAST_DURATION_MS', () => {
    vi.useFakeTimers();

    render(
      <ToastProvider>
        <ToastProbe />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show toast' }));

    const toast = screen.getByText('Saved').closest('.toast');
    expect(toast).not.toBeNull();
    expect(toast).toHaveAttribute('role', 'status');
    expect(toast).toHaveAttribute('aria-live', 'polite');

    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS);
    });

    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });

  it('uses role alert for errors until Dismiss notification is pressed', () => {
    vi.useFakeTimers();

    render(
      <ToastProvider>
        <ErrorToastProbe />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show error' }));

    const toast = screen.getByRole('alert');
    expect(toast).toHaveTextContent('Failed');

    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS * 2);
    });
    expect(screen.getByRole('alert')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('throws when useToast runs outside ToastProvider', () => {
    function OrphanHook(): React.JSX.Element {
      useToast();
      return <span>orphan</span>;
    }

    expect(() => render(<OrphanHook />)).toThrow(InvariantError);
    expect(() => render(<OrphanHook />)).toThrow(/ToastProvider/);
  });
});

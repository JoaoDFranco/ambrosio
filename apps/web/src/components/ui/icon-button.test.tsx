// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { X } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { IconButton } from './icon-button.js';

describe('IconButton', () => {
  it('uses the label as the accessible name and marks the icon decorative', () => {
    render(<IconButton label="Dismiss" icon={X} data-testid="dismiss" />);

    const button = screen.getByRole('button', { name: 'Dismiss' });
    expect(button).toHaveAttribute('data-testid', 'dismiss');
    expect(button.querySelector('[aria-hidden="true"]')).toBeInTheDocument();
  });

  it('loading disables interaction and shows a spinner', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(<IconButton label="Refresh" icon={X} loading onClick={onClick} />);

    const button = screen.getByRole('button', { name: 'Refresh' });
    expect(button).toBeDisabled();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();

    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });
});

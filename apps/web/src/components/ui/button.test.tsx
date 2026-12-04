// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { X } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { Button } from './button.js';
import { IconButton } from './icon-button.js';

describe('Button', () => {
  it('renders type=button with data-variant=secondary and data-size=md by default', () => {
    render(<Button>Save</Button>);

    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveAttribute('data-variant', 'secondary');
    expect(button).toHaveAttribute('data-size', 'md');
    expect(button).toHaveClass('btn');
  });

  it('loading sets aria-busy, disables the button, shows a status spinner and suppresses onClick', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );

    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeDisabled();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();

    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('activates with keyboard Enter and Space and does not fire when disabled', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(<Button onClick={onClick}>Run</Button>);
    const button = screen.getByRole('button', { name: 'Run' });

    button.focus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(2);

    const disabledClick = vi.fn();
    render(
      <Button disabled onClick={disabledClick}>
        Blocked
      </Button>,
    );
    const disabledButton = screen.getByRole('button', { name: 'Blocked' });
    disabledButton.focus();
    await user.keyboard('{Enter}');
    expect(disabledClick).not.toHaveBeenCalled();
  });

  it('IconButton exposes its label as the accessible name', () => {
    render(<IconButton label="Close panel" icon={X} />);

    expect(screen.getByRole('button', { name: 'Close panel' })).toHaveClass('icon-btn');
  });
});

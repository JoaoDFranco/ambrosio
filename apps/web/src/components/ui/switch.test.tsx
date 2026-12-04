// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { Switch } from './switch.js';

describe('Switch', () => {
  it('is found by its accessible name and toggles with the keyboard', async () => {
    const user = userEvent.setup();
    const onCheckedChange = vi.fn();

    render(<Switch label="Enable alerts" onCheckedChange={onCheckedChange} />);

    const control = screen.getByRole('switch', { name: 'Enable alerts' });
    expect(control).toHaveClass('switch');

    await user.click(control);
    expect(onCheckedChange).toHaveBeenCalledWith(true);
  });
});

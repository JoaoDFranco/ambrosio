// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';

import { Button } from './button.js';
import { Popover, PopoverContent, PopoverTrigger } from './popover.js';

describe('Popover', () => {
  beforeAll(() => {
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
  });

  it('opens from the trigger and closes on Escape', async () => {
    const user = userEvent.setup();

    render(
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button">Open popover</Button>
        </PopoverTrigger>
        <PopoverContent testId="details-popover">More details</PopoverContent>
      </Popover>,
    );

    const trigger = screen.getByRole('button', { name: 'Open popover' });
    await user.click(trigger);

    expect(await screen.findByTestId('details-popover')).toHaveClass('popover-content');
    expect(screen.getByText('More details')).toBeInTheDocument();

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByTestId('details-popover')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });
});

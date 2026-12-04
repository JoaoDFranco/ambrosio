// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';

import { Button } from './button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './dropdown-menu.js';

describe('DropdownMenu', () => {
  beforeAll(() => {
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
    Element.prototype.scrollIntoView = (): void => {};
  });

  it('supports arrow-key navigation and Escape returns focus to the trigger', async () => {
    const user = userEvent.setup();

    render(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button">Actions</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent testId="actions-menu">
          <DropdownMenuLabel>Workspace</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem testId="action-edit">Edit</DropdownMenuItem>
          <DropdownMenuItem>Archive</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);

    expect(await screen.findByTestId('actions-menu')).toHaveClass('menu-content');
    expect(screen.getByText('Workspace')).toHaveClass('sidebar-section-label');

    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('action-edit')).toHaveFocus();

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByTestId('actions-menu')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });
});

// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';

import { Button } from './button.js';
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogTrigger } from './dialog.js';

describe('Dialog', () => {
  beforeAll(() => {
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
  });

  it('opens from DialogTrigger and moves focus into the dialog content', async () => {
    const user = userEvent.setup();

    render(
      <Dialog>
        <DialogTrigger asChild>
          <Button type="button">Open settings</Button>
        </DialogTrigger>
        <DialogContent title="Settings">
          <p>Panel body</p>
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByRole('button', { name: 'Open settings' });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveClass('dialog-content');
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
  });

  it('closes on Esc and returns focus to the trigger', async () => {
    const user = userEvent.setup();

    render(
      <Dialog>
        <DialogTrigger asChild>
          <Button type="button">Open settings</Button>
        </DialogTrigger>
        <DialogContent title="Settings">
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button">Close</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByRole('button', { name: 'Open settings' });
    await user.click(trigger);
    await screen.findByRole('dialog', { name: 'Settings' });

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('exposes its title as the accessible name', async () => {
    const user = userEvent.setup();

    render(
      <Dialog>
        <DialogTrigger asChild>
          <Button type="button">Open</Button>
        </DialogTrigger>
        <DialogContent title="Confirm change" description="This cannot be undone." />
      </Dialog>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByRole('dialog', { name: 'Confirm change' })).toBeInTheDocument();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '../fixtures';

test.describe('shell navigation', () => {
  test('opens the command palette with the registered shortcut, filters to Outbox and navigates by keyboard', async ({
    shell,
    featureWorkspace,
    page,
  }) => {
    await shell.open(`/ws/${featureWorkspace}/`);
    await shell.openPalette();
    await shell.filterPalette('Outbox');
    await expect(shell.paletteOption('Outbox')).toBeVisible();
    await shell.chooseFirstPaletteResult();
    await expect(page).toHaveURL(new RegExp(`/ws/${featureWorkspace}/outbox$`));
    await expect(shell.palette()).toBeHidden();
  });

  test('returns focus to the control that was focused when the palette closes with Escape', async ({
    shell,
    featureWorkspace,
  }) => {
    await shell.open(`/ws/${featureWorkspace}/`);
    const firstRailLink = shell.railLinks().first();
    await firstRailLink.focus();
    await shell.openPalette();
    await shell.closeWithEscape();
    await expect(shell.palette()).toBeHidden();
    await expect(firstRailLink).toBeFocused();
  });

  test('gives every navigation rail item an accessible name', async ({
    shell,
    featureWorkspace,
  }) => {
    await shell.open(`/ws/${featureWorkspace}/`);
    await expect(shell.railLinks().first()).toBeVisible();
    const count = await shell.railLinks().count();
    expect(count).toBeGreaterThan(0);
    for (let index = 0; index < count; index += 1) {
      await expect(shell.railLinks().nth(index)).toHaveAccessibleName(/\S/);
    }
  });
});

test.describe('ticket publishing', () => {
  test('keeps publishing blocked for a new draft until it has been validated and placed', async ({
    ticketStudio,
    featureWorkspace,
  }) => {
    await ticketStudio.open(featureWorkspace);
    await ticketStudio.newDraftButton().click();
    await expect(ticketStudio.interviewPanel()).toBeVisible();
    await ticketStudio.openTab('Publish');
    await expect(ticketStudio.publishDialog()).toBeVisible();
    await expect(ticketStudio.publishButton()).toBeDisabled();
  });

  test('offers copy exports while publishing is blocked so a draft never leaves the machine unasked', async ({
    ticketStudio,
    featureWorkspace,
  }) => {
    await ticketStudio.open(featureWorkspace);
    await ticketStudio.newDraftButton().click();
    await ticketStudio.openTab('Publish');
    await expect(ticketStudio.publishDialog()).toBeVisible();
    await expect(ticketStudio.publishButton()).toBeDisabled();
    await expect(ticketStudio.copyMarkdownButton()).toBeVisible();
  });
});

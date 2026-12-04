// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const SHELL_TEST_IDS = {
  appShell: 'app-shell',
  iconRail: 'icon-rail',
  palette: 'command-palette',
  connectionState: 'connection-state',
  confirmWriteDialog: 'confirm-write-dialog',
  workspaceSwitcher: 'workspace-switcher',
} as const;

export class ShellPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(path: string): Promise<void> {
    await this.page.goto(path);
    await this.appShell().waitFor();
  }

  appShell(): Locator {
    return this.page.getByTestId(SHELL_TEST_IDS.appShell);
  }

  todayPage(): Locator {
    return this.page.getByTestId('today-page');
  }

  iconRail(): Locator {
    return this.page.getByTestId(SHELL_TEST_IDS.iconRail);
  }

  railLinks(): Locator {
    return this.iconRail().getByRole('link');
  }

  palette(): Locator {
    return this.page.getByTestId(SHELL_TEST_IDS.palette);
  }

  paletteInput(): Locator {
    return this.palette().getByRole('combobox');
  }

  paletteOption(label: string): Locator {
    return this.palette().getByRole('option', { name: label });
  }

  async openPalette(): Promise<void> {
    await this.page.keyboard.press('ControlOrMeta+K');
    await this.paletteInput().waitFor();
  }

  async filterPalette(text: string): Promise<void> {
    await this.paletteInput().fill(text);
  }

  async chooseFirstPaletteResult(): Promise<void> {
    await this.page.keyboard.press('Enter');
  }

  async closeWithEscape(): Promise<void> {
    await this.page.keyboard.press('Escape');
  }

  confirmDialog(): Locator {
    return this.page.getByTestId(SHELL_TEST_IDS.confirmWriteDialog);
  }

  confirmDialogConfirm(): Locator {
    return this.confirmDialog().getByRole('button', { name: 'Confirm', exact: true });
  }

  confirmDialogCancel(): Locator {
    return this.confirmDialog().getByRole('button', { name: 'Cancel', exact: true });
  }

  async confirmWrite(): Promise<void> {
    await this.confirmDialogConfirm().click();
  }

  async cancelWrite(): Promise<void> {
    await this.confirmDialogCancel().click();
  }
}

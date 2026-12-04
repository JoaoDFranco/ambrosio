// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const CONTEST_TEST_IDS = {
  proposals: 'brain-proposals',
  contests: 'brain-contests',
} as const;

export class ContestPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/brain/proposals`);
    await this.page.getByTestId(CONTEST_TEST_IDS.proposals).waitFor();
  }

  contests(): Locator {
    return this.page.getByTestId(CONTEST_TEST_IDS.contests);
  }

  contestRows(): Locator {
    return this.page.locator(`[data-testid^="contest-"]:not([data-testid^="contest-open-"])`);
  }

  async openResolution(contestId: string): Promise<void> {
    await this.page.getByTestId(`contest-open-${contestId}`).click();
  }
}

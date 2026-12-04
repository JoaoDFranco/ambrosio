// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const DEBATE_TEST_IDS = {
  page: 'debate-page',
  headline: 'debate-headline',
  status: 'debate-status',
  round: 'debate-round',
  stopReason: 'debate-stop-reason',
  banner: 'debate-banner',
} as const;

export class DebatePage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, debateId: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/debates/${debateId}`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(DEBATE_TEST_IDS.page);
  }

  round(): Locator {
    return this.page.getByTestId(DEBATE_TEST_IDS.round);
  }

  stopReason(): Locator {
    return this.page.getByTestId(DEBATE_TEST_IDS.stopReason);
  }

  turns(): Locator {
    return this.page.locator(`[data-testid^="debate-turn-"]`);
  }
}

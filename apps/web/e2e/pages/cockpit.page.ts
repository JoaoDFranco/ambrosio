// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const COCKPIT_TEST_IDS = {
  page: 'cockpit-page',
  headline: 'cockpit-headline',
  status: 'cockpit-status',
  claims: 'cockpit-claims',
  evidence: 'cockpit-evidence',
} as const;

export class CockpitPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, sessionId: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/cockpit/${sessionId}`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(COCKPIT_TEST_IDS.page);
  }

  claim(id: string): Locator {
    return this.page.getByTestId(`cockpit-claim-${id}`);
  }

  outcome(id: string): Locator {
    return this.page.getByTestId(`cockpit-outcome-${id}`);
  }

  status(): Locator {
    return this.page.getByTestId(COCKPIT_TEST_IDS.status);
  }

  async pressVerdictKey(key: 'v' | 'd'): Promise<void> {
    await this.page.keyboard.press(key);
  }
}

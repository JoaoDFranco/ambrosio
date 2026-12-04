// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const CATALOGUE_TEST_IDS = {
  page: 'catalogue-page',
  grid: 'catalogue-grid',
  empty: 'catalogue-empty',
  filterQuarantine: 'catalogue-filter-quarantine',
} as const;

export class CataloguePage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/catalogue`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(CATALOGUE_TEST_IDS.page);
  }

  cards(): Locator {
    return this.page.locator(`[data-testid^="catalogue-card-"]`);
  }

  activateButton(key: string): Locator {
    return this.page.getByTestId(`catalogue-activate-${key}`);
  }

  blockReason(key: string): Locator {
    return this.page.getByTestId(`catalogue-block-reason-${key}`);
  }

  quarantineBadge(key: string): Locator {
    return this.page.getByTestId(`catalogue-quarantine-${key}`);
  }
}

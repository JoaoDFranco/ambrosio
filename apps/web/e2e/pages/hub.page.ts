// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const HUB_TEST_IDS = {
  hub: 'feature-hub',
  headline: 'hub-headline',
  summary: 'hub-summary',
  uncited: 'hub-uncited',
  changelog: 'hub-changelog',
  recommendations: 'hub-recommendations',
  level1: 'hub-level-1',
  level2: 'hub-level-2',
  message: 'hub-message',
} as const;

export class HubPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, projectSlug: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/projects/${projectSlug}/hub`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(HUB_TEST_IDS.hub);
  }

  headline(): Locator {
    return this.page.getByTestId(HUB_TEST_IDS.headline);
  }

  summary(): Locator {
    return this.page.getByTestId(HUB_TEST_IDS.summary);
  }

  claims(): Locator {
    return this.page.locator(`[data-testid^="hub-claim-"]`);
  }

  citations(): Locator {
    return this.summary().getByTestId('reference-chip');
  }
}

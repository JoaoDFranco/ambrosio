// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const REVIEW_TEST_IDS = {
  prsPage: 'prs-page',
  cockpit: 'review-cockpit',
  findings: 'review-findings',
  headSha: 'review-head-sha',
  staleBanner: 'review-stale-banner',
  acMatrix: 'review-ac-matrix',
  post: 'review-post',
  copy: 'review-copy',
  rereview: 'review-rereview',
  start: 'review-start',
} as const;

const FORBIDDEN_CONTROL_NAMES = /^(approve|request changes|merge)\b/i;

export class ReviewPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async openPrs(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/prs`);
    await this.prsPage().waitFor();
  }

  async openCockpit(workspace: string, prId: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/prs/${prId}/review`);
    await this.cockpit().waitFor();
  }

  prsPage(): Locator {
    return this.page.getByTestId(REVIEW_TEST_IDS.prsPage);
  }

  prRows(): Locator {
    return this.page.locator(`[data-testid^="pr-row-"]`);
  }

  cockpit(): Locator {
    return this.page.getByTestId(REVIEW_TEST_IDS.cockpit);
  }

  findingGroups(): Locator {
    return this.page.locator(`[data-testid^="findings-group-"]`);
  }

  headSha(): Locator {
    return this.page.getByTestId(REVIEW_TEST_IDS.headSha);
  }

  staleBanner(): Locator {
    return this.page.getByTestId(REVIEW_TEST_IDS.staleBanner);
  }

  postButton(): Locator {
    return this.page.getByTestId(REVIEW_TEST_IDS.post);
  }

  forbiddenControls(): Locator {
    return this.page.getByRole('button', { name: FORBIDDEN_CONTROL_NAMES });
  }

  forbiddenLinks(): Locator {
    return this.page.getByRole('link', { name: FORBIDDEN_CONTROL_NAMES });
  }
}

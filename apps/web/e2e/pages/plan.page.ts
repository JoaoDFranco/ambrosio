// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const PLAN_TEST_IDS = {
  page: 'plan-page',
  graph: 'plan-graph',
  approve: 'plan-approve',
  approveBlockers: 'plan-approve-blockers',
  staleBanner: 'plan-stale-banner',
  status: 'plan-status',
  hash: 'plan-hash',
  dossierHash: 'plan-dossier-hash',
  intakeSummary: 'plan-intake-summary',
  error: 'plan-error',
} as const;

export class PlanPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, planId: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/plans/${planId}`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(PLAN_TEST_IDS.page);
  }

  intakeSummary(): Locator {
    return this.page.getByTestId(PLAN_TEST_IDS.intakeSummary);
  }

  approveButton(): Locator {
    return this.page.getByTestId(PLAN_TEST_IDS.approve);
  }

  staleBanner(): Locator {
    return this.page.getByTestId(PLAN_TEST_IDS.staleBanner);
  }

  status(): Locator {
    return this.page.getByTestId(PLAN_TEST_IDS.status);
  }

  steps(): Locator {
    return this.page.locator(`[data-testid^="plan-step-"]`);
  }
}

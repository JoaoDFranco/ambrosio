// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const CHANGESET_TEST_IDS = {
  page: 'changesets-page',
  headline: 'changesets-headline',
  status: 'changesets-status',
} as const;

export class ChangesetPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/truth/changesets`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(CHANGESET_TEST_IDS.page);
  }

  gate(id: string): Locator {
    return this.page.getByTestId(`changeset-gate-${id}`);
  }

  override(id: string): Locator {
    return this.page.getByTestId(`changeset-override-${id}`);
  }

  reason(id: string): Locator {
    return this.page.getByTestId(`changeset-reason-${id}`);
  }

  safetyNote(id: string): Locator {
    return this.page.getByTestId(`changeset-safety-note-${id}`);
  }

  publish(id: string): Locator {
    return this.page.getByTestId(`changeset-publish-${id}`);
  }
}

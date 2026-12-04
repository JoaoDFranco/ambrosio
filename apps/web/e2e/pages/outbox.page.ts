// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const OUTBOX_TEST_IDS = {
  page: 'outbox-page',
} as const;

export class OutboxPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/outbox`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(OUTBOX_TEST_IDS.page);
  }

  rows(): Locator {
    return this.page.locator(`[data-testid^="outbox-row-"]`);
  }

  row(id: string): Locator {
    return this.page.getByTestId(`outbox-row-${id}`);
  }

  preview(id: string): Locator {
    return this.page.getByTestId(`outbox-preview-${id}`);
  }

  destination(id: string): Locator {
    return this.page.getByTestId(`outbox-destination-${id}`);
  }

  scan(id: string): Locator {
    return this.page.getByTestId(`outbox-scan-${id}`);
  }

  notice(id: string): Locator {
    return this.page.getByTestId(`outbox-notice-${id}`);
  }

  approveButton(id: string): Locator {
    return this.page.getByTestId(`outbox-approve-${id}`);
  }

  sendButton(id: string): Locator {
    return this.page.getByTestId(`outbox-send-${id}`);
  }

  copyButton(id: string): Locator {
    return this.page.getByTestId(`outbox-copy-${id}`);
  }

  deepLink(id: string): Locator {
    return this.page.getByTestId(`outbox-deeplink-${id}`);
  }

  reviseButton(id: string): Locator {
    return this.page.getByTestId(`outbox-revise-${id}`);
  }

  async revise(id: string, text: string): Promise<void> {
    await this.reviseButton(id).click();
    await this.page.getByTestId(`outbox-revise-text-${id}`).fill(text);
    await this.page.getByTestId(`outbox-revise-submit-${id}`).click();
  }
}

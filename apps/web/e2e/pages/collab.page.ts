// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const COLLAB_TEST_IDS = {
  room: 'collab-room',
  aclEditor: 'collab-acl-editor',
  aclSave: 'collab-acl-save',
  aclAdd: 'collab-acl-add',
  ledger: 'collab-ledger',
  members: 'collab-members',
} as const;

export class CollabPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, roomId: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/collab/${roomId}`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(COLLAB_TEST_IDS.room);
  }

  aclEditor(): Locator {
    return this.page.getByTestId(COLLAB_TEST_IDS.aclEditor);
  }

  async saveAcl(): Promise<void> {
    await this.page.getByTestId(COLLAB_TEST_IDS.aclSave).click();
  }
}

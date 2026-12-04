// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const STUDY_TEST_IDS = {
  workspace: 'study-workspace',
  chapters: 'study-chapters',
  activeChapter: 'study-active-chapter',
  compile: 'study-compile',
  compileResult: 'study-compile-result',
  quiz: 'study-quiz',
  qaDrawer: 'study-qa-drawer',
} as const;

export class StudyPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, projectSlug: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/projects/${projectSlug}/study`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(STUDY_TEST_IDS.workspace);
  }

  chapters(): Locator {
    return this.page.getByTestId(STUDY_TEST_IDS.chapters);
  }

  ticketActions(): Locator {
    return this.root().getByRole('button', { name: /ticket|publish|issue/i });
  }
}

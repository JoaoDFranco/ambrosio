// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const INTAKE_TEST_IDS = {
  page: 'intake-page',
  depth: 'intake-depth',
  depthReasonInput: 'intake-depth-reason-input',
  dossier: 'intake-dossier',
  questions: 'intake-questions',
  round: 'intake-round',
  confirm: 'intake-confirm',
  confirmBlockers: 'intake-confirm-blockers',
  staleBanner: 'dossier-stale-banner',
  sources: 'intake-sources',
  error: 'intake-error',
} as const;

export class IntakePage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string, intakeId: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/intake/${intakeId}`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.page);
  }

  depth(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.depth);
  }

  depthReason(index: number): Locator {
    return this.page.getByTestId(`depth-reason-${index}`);
  }

  depthReasons(): Locator {
    return this.page.locator(`[data-testid^="depth-reason-"]`);
  }

  round(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.round);
  }

  questionPanel(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.questions);
  }

  questions(): Locator {
    return this.page.locator(`[data-testid^="intake-question-"]`);
  }

  confirmButton(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.confirm);
  }

  confirmBlockers(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.confirmBlockers);
  }

  staleBanner(): Locator {
    return this.page.getByTestId(INTAKE_TEST_IDS.staleBanner);
  }

  async answerQuestion(questionId: string, answer: string): Promise<void> {
    const question = this.page.getByTestId(`intake-question-${questionId}`);
    await question.getByRole('textbox').fill(answer);
    await question.getByRole('button', { name: /answer|save|submit/i }).click();
  }
}

// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const TICKET_TEST_IDS = {
  page: 'tickets-page',
  empty: 'tickets-empty',
  draftList: 'draft-list',
  flavourPicker: 'flavour-picker',
  interviewPanel: 'interview-panel',
  validationReport: 'validation-report',
  preview: 'ticket-preview',
  publishDialog: 'publish-dialog',
  publishButton: 'publish-button',
  boardChooser: 'board-chooser',
  iterationQuestion: 'iteration-question',
  sprintBacklogOption: 'sprint-backlog-option',
  kanbanNoSprintConfirm: 'kanban-no-sprint-confirm',
  confirmPlacement: 'confirm-placement-button',
  exportCopyMarkdown: 'export-copy-markdown',
} as const;

export class TicketStudioPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(workspace: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/tickets`);
    await this.root().waitFor();
  }

  root(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.page);
  }

  newDraftButton(): Locator {
    return this.root().getByRole('button', { name: 'New draft' }).first();
  }

  draftRows(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.draftList).getByRole('button');
  }

  flavourPicker(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.flavourPicker);
  }

  interviewPanel(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.interviewPanel);
  }

  async openTab(name: 'Interview' | 'Validate' | 'Preview' | 'Publish'): Promise<void> {
    await this.root().getByRole('tab', { name }).click();
  }

  publishDialog(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.publishDialog);
  }

  publishButton(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.publishButton);
  }

  confirmPlacementButton(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.confirmPlacement);
  }

  copyMarkdownButton(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.exportCopyMarkdown);
  }

  boardChooser(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.boardChooser);
  }

  iterationQuestion(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.iterationQuestion);
  }

  backlogOption(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.sprintBacklogOption);
  }

  kanbanNoSprintConfirm(): Locator {
    return this.page.getByTestId(TICKET_TEST_IDS.kanbanNoSprintConfirm);
  }
}

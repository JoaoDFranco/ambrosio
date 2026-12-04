// SPDX-License-Identifier: Apache-2.0
import type { Locator, Page } from '@playwright/test';

export const LIBRARY_TEST_IDS = {
  page: 'library-page',
  books: 'library-books',
  reader: 'book-reader',
  content: 'book-content',
  formatToggle: 'book-format-toggle',
  formatHtml: 'book-format-html',
  formatMarkdown: 'book-format-md',
  astHash: 'book-ast-hash',
  outline: 'book-outline',
} as const;

export class LibraryPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async openBook(workspace: string, bookSlug: string): Promise<void> {
    await this.page.goto(`/ws/${workspace}/library/books/${bookSlug}`);
    await this.reader().waitFor();
  }

  reader(): Locator {
    return this.page.getByTestId(LIBRARY_TEST_IDS.reader);
  }

  content(): Locator {
    return this.page.getByTestId(LIBRARY_TEST_IDS.content);
  }

  astHash(): Locator {
    return this.page.getByTestId(LIBRARY_TEST_IDS.astHash);
  }

  async showMarkdown(): Promise<void> {
    await this.page.getByTestId(LIBRARY_TEST_IDS.formatMarkdown).click();
  }

  async showHtml(): Promise<void> {
    await this.page.getByTestId(LIBRARY_TEST_IDS.formatHtml).click();
  }

  markdownToggle(): Locator {
    return this.page.getByTestId(LIBRARY_TEST_IDS.formatMarkdown);
  }

  htmlToggle(): Locator {
    return this.page.getByTestId(LIBRARY_TEST_IDS.formatHtml);
  }
}

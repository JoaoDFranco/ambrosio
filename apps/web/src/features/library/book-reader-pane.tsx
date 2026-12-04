// SPDX-License-Identifier: Apache-2.0
/** Book reader: chapter outline and one revision shown as Markdown or sandboxed HTML. */

import type { BookExportFormat } from '@ambrosio/schemas';
import { useState } from 'react';

import { useLibraryBook, useLibraryBookExport } from '../../api/hooks/knowledge';
import { Markdown } from '../../components/ai/markdown';
import { SandboxedFrame } from '../../components/ai/sandboxed-frame';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Skeleton } from '../../components/ui/skeleton';
import { sliceChapterMarkdown } from './book-markdown';

export type BookReaderPaneProps = {
  readonly bookKey: string;
};

const READER_FRAME_HEIGHT = 560;

function chapterTitles(ast: unknown): readonly string[] {
  if (typeof ast !== 'object' || ast === null) {
    return [];
  }
  const children = (ast as Readonly<Record<string, unknown>>)['children'];
  if (!Array.isArray(children)) {
    return [];
  }
  return children.flatMap((child: unknown) => {
    if (typeof child !== 'object' || child === null) {
      return [];
    }
    const title = (child as Readonly<Record<string, unknown>>)['title'];
    return typeof title === 'string' ? [title] : [];
  });
}

export function BookReaderPane({ bookKey }: BookReaderPaneProps): React.JSX.Element {
  const [format, setFormat] = useState<BookExportFormat>('md');
  const [chapterIndex, setChapterIndex] = useState(0);
  const bookQuery = useLibraryBook(bookKey);
  const exportQuery = useLibraryBookExport(bookKey, format, bookQuery.data?.astHash);

  const titles = chapterTitles(bookQuery.data?.ast);
  const lastIndex = Math.max(titles.length - 1, 0);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setChapterIndex((current) => Math.min(current + 1, lastIndex));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setChapterIndex((current) => Math.max(current - 1, 0));
    }
  };

  if (bookQuery.isLoading) {
    return (
      <div data-testid="book-reader" aria-label="Loading book">
        <Skeleton />
      </div>
    );
  }
  if (bookQuery.isError || bookQuery.data === undefined) {
    return (
      <div data-testid="book-reader" role="alert">
        This book could not be loaded.
      </div>
    );
  }

  const { book, astHash } = bookQuery.data;
  const content = exportQuery.data;

  return (
    <section
      className="book-reader stack"
      data-gap="4"
      data-testid="book-reader"
      aria-label={book.title}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <header className="stack" data-gap="2">
        <h2 className="book-title">{book.title}</h2>
        <div className="cluster" data-gap="2">
          <div
            role="group"
            aria-label="Format"
            className="cluster"
            data-gap="2"
            data-testid="book-format-toggle"
          >
            <Button
              size="sm"
              variant={format === 'md' ? 'primary' : 'secondary'}
              aria-pressed={format === 'md'}
              data-testid="book-format-md"
              onClick={() => {
                setFormat('md');
              }}
            >
              Markdown
            </Button>
            <Button
              size="sm"
              variant={format === 'html' ? 'primary' : 'secondary'}
              aria-pressed={format === 'html'}
              data-testid="book-format-html"
              onClick={() => {
                setFormat('html');
              }}
            >
              HTML
            </Button>
          </div>
          <Badge tone="neutral" className="mono" data-testid="book-ast-hash">
            {astHash}
          </Badge>
        </div>
      </header>
      <div className="book-reader-layout">
        {titles.length > 0 ? (
          <nav
            className="book-reader-outline stack"
            data-gap="1"
            aria-label="Chapters"
            data-testid="book-outline"
          >
            {titles.map((title, index) => (
              <button
                key={`${index}-${title}`}
                type="button"
                className="book-reader-chapter"
                aria-current={index === chapterIndex ? 'true' : undefined}
                data-testid={`book-chapter-${index}`}
                onClick={() => {
                  setChapterIndex(index);
                }}
              >
                {title}
              </button>
            ))}
          </nav>
        ) : null}
        <div className="book-reader-content" data-testid="book-content">
          {exportQuery.isLoading || content === undefined ? (
            exportQuery.isError ? (
              <p role="alert">This format could not be loaded.</p>
            ) : (
              <Skeleton />
            )
          ) : format === 'md' ? (
            <Markdown source={sliceChapterMarkdown(content, titles, chapterIndex)} />
          ) : (
            <SandboxedFrame
              html={content}
              title={`${book.title} (HTML)`}
              enabled
              height={READER_FRAME_HEIGHT}
            />
          )}
        </div>
      </div>
    </section>
  );
}

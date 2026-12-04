// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the library reader. */

import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sliceChapterMarkdown } from './book-markdown';
import { BookReaderPane } from './book-reader-pane';

const AST_HASH = `sha256:${'d'.repeat(64)}`;

const hooks = vi.hoisted(() => ({
  useLibraryBook: vi.fn(),
  useLibraryBookExport: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => hooks);

const MARKDOWN = '# Intro\n\nFirst text.\n\n# Details\n\nSecond text.';

beforeEach(() => {
  hooks.useLibraryBook.mockReturnValue({
    data: {
      book: { key: 'team/book', title: 'Team book' },
      ast: {
        kind: 'book',
        children: [
          { kind: 'chapter', title: 'Intro' },
          { kind: 'chapter', title: 'Details' },
        ],
      },
      astHash: AST_HASH,
    },
    isLoading: false,
    isError: false,
  });
  hooks.useLibraryBookExport.mockImplementation((_key: string, format: string) => ({
    data: format === 'md' ? MARKDOWN : '<h1>Compiled</h1><script>window.x=1</script>',
    isLoading: false,
    isError: false,
  }));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('sliceChapterMarkdown', () => {
  it('returns the section of one chapter when every heading is found', () => {
    expect(sliceChapterMarkdown(MARKDOWN, ['Intro', 'Details'], 1)).toBe(
      '# Details\n\nSecond text.',
    );
  });

  it('returns the whole document when a heading is missing', () => {
    expect(sliceChapterMarkdown(MARKDOWN, ['Intro', 'Missing'], 0)).toBe(MARKDOWN);
  });
});

describe('BookReaderPane', () => {
  it('renders Markdown by default and shows the AST hash under the toggle', () => {
    render(<BookReaderPane bookKey="team/book" />);
    expect(screen.getByText('First text.')).toBeInTheDocument();
    expect(screen.queryByText('Second text.')).toBeNull();
    expect(screen.getByTestId('book-ast-hash')).toHaveTextContent(AST_HASH);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('switches to a sandboxed frame without same-origin access and keeps the same AST hash', async () => {
    const user = userEvent.setup();
    render(<BookReaderPane bookKey="team/book" />);
    await user.click(screen.getByTestId('book-format-html'));
    const frame = document.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame?.getAttribute('srcdoc')).toContain('Compiled');
    expect(screen.getByTestId('book-ast-hash')).toHaveTextContent(AST_HASH);
    expect(hooks.useLibraryBookExport).toHaveBeenCalledWith('team/book', 'html', AST_HASH);
    await user.click(screen.getByTestId('book-format-md'));
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByTestId('book-ast-hash')).toHaveTextContent(AST_HASH);
  });

  it('changes chapter with the arrow keys', () => {
    render(<BookReaderPane bookKey="team/book" />);
    const reader = screen.getByTestId('book-reader');
    fireEvent.keyDown(reader, { key: 'ArrowRight' });
    expect(screen.getByTestId('book-chapter-1')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('Second text.')).toBeInTheDocument();
    fireEvent.keyDown(reader, { key: 'ArrowLeft' });
    expect(screen.getByTestId('book-chapter-0')).toHaveAttribute('aria-current', 'true');
  });

  it('shows an error when the book cannot be loaded', () => {
    hooks.useLibraryBook.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    render(<BookReaderPane bookKey="team/book" />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});

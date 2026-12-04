// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the lazy read-only Monaco diff pane. */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MonacoReviewPane } from './monaco-review-pane';

const mocks = vi.hoisted(() => {
  const state: {
    mouseMove: ((event: { target: { range: unknown } }) => void) | undefined;
    mouseLeave: (() => void) | undefined;
    props: Record<string, unknown> | undefined;
  } = { mouseMove: undefined, mouseLeave: undefined, props: undefined };
  return {
    state,
    loaderConfig: vi.fn(),
    localMonaco: { marker: 'local-monaco' },
    editorFactory: vi.fn(),
  };
});

vi.mock('@monaco-editor/react', async () => {
  const React = await import('react');
  return {
    loader: { config: mocks.loaderConfig },
    DiffEditor: (props: {
      original: string;
      options: Record<string, unknown>;
      theme: string;
      onMount: (editor: unknown) => void;
    }): React.JSX.Element => {
      mocks.state.props = props;
      const { onMount } = props;
      React.useEffect(() => {
        const codeEditor = {
          onMouseMove: (listener: (event: { target: { range: unknown } }) => void) => {
            mocks.state.mouseMove = listener;
            return { dispose: vi.fn() };
          },
          onMouseLeave: (listener: () => void) => {
            mocks.state.mouseLeave = listener;
            return { dispose: vi.fn() };
          },
        };
        onMount({
          getOriginalEditor: () => codeEditor,
          getModifiedEditor: () => codeEditor,
        });
      }, [onMount]);
      return <div data-testid="monaco-standin">{props.original}</div>;
    },
  };
});

vi.mock('monaco-editor/esm/vs/editor/editor.api', () => mocks.localMonaco);
vi.mock('monaco-editor/esm/vs/editor/editor.worker?worker', () => ({
  default: class FakeWorker {},
}));

afterEach(() => {
  mocks.state.mouseMove = undefined;
  mocks.state.mouseLeave = undefined;
  vi.useRealTimers();
  mocks.state.props = undefined;
  document.documentElement.removeAttribute('data-theme');
});

describe('MonacoReviewPane', () => {
  it('shows the loading fallback until the editor chunk resolves and then renders the editor', async () => {
    render(
      <MonacoReviewPane
        original="a"
        modified="b"
        language="typescript"
        path="src/a.ts"
        fallback={<p>Loading editor</p>}
      />,
    );
    expect(screen.getByText('Loading editor')).toBeInTheDocument();
    expect(await screen.findByTestId('monaco-standin')).toHaveTextContent('a');
  });

  it('configures the loader with the locally bundled monaco module before rendering', async () => {
    render(<MonacoReviewPane original="a" modified="b" language="typescript" path="src/a.ts" />);
    await screen.findByTestId('monaco-standin');
    expect(mocks.loaderConfig).toHaveBeenCalledWith({ monaco: mocks.localMonaco });
  });

  it('passes read-only options and maps the document theme to a built-in monaco theme', async () => {
    document.documentElement.dataset.theme = 'voyage-light';
    render(<MonacoReviewPane original="a" modified="b" language="typescript" path="src/a.ts" />);
    await screen.findByTestId('monaco-standin');
    const props = mocks.state.props as { options: Record<string, unknown>; theme: string };
    expect(props.options).toMatchObject({
      readOnly: true,
      domReadOnly: true,
      minimap: { enabled: false },
    });
    expect(props.theme).toBe('vs');
  });

  it('uses the dark monaco theme for dark console themes', async () => {
    document.documentElement.dataset.theme = 'harbour-night';
    render(<MonacoReviewPane original="a" modified="b" language="typescript" path="src/a.ts" />);
    await screen.findByTestId('monaco-standin');
    expect((mocks.state.props as { theme: string }).theme).toBe('vs-dark');
  });

  it('calls onHoverRange and renders the hover slot without making any request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const onHoverRange = vi.fn();
    render(
      <MonacoReviewPane
        original="a"
        modified="b"
        language="typescript"
        path="src/a.ts"
        onHoverRange={onHoverRange}
        renderHover={(range) => (
          <span>
            hover {range.path}:{range.startLine}
          </span>
        )}
      />,
    );
    await screen.findByTestId('monaco-standin');
    act(() => {
      mocks.state.mouseMove?.({ target: { range: { startLineNumber: 7, endLineNumber: 8 } } });
    });
    expect(onHoverRange).toHaveBeenCalledWith({
      path: 'src/a.ts',
      side: 'modified',
      startLine: 7,
      endLine: 8,
    });
    expect(screen.getByTestId('monaco-review-hover')).toHaveTextContent('hover src/a.ts:7');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  describe('hover grace period', () => {
    async function renderHovered(): Promise<void> {
      render(
        <MonacoReviewPane
          original="a"
          modified="b"
          language="typescript"
          path="src/a.ts"
          renderHover={(range) => <span>hover {range.startLine}</span>}
        />,
      );
      await screen.findByTestId('monaco-standin');
      act(() => {
        mocks.state.mouseMove?.({ target: { range: { startLineNumber: 3, endLineNumber: 3 } } });
      });
      vi.useFakeTimers();
    }

    it('keeps the hover visible until the grace period after leaving the editor has elapsed', async () => {
      await renderHovered();
      act(() => {
        mocks.state.mouseLeave?.();
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByTestId('monaco-review-hover')).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.queryByTestId('monaco-review-hover')).toBeNull();
    });

    it('keeps the hover when the pointer moves onto the hover card before the grace period ends', async () => {
      await renderHovered();
      act(() => {
        mocks.state.mouseLeave?.();
      });
      fireEvent.mouseEnter(screen.getByTestId('monaco-review-hover'));
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByTestId('monaco-review-hover')).toBeInTheDocument();
    });

    it('closes the hover immediately when the pointer leaves the hover card', async () => {
      await renderHovered();
      fireEvent.mouseLeave(screen.getByTestId('monaco-review-hover'));
      expect(screen.queryByTestId('monaco-review-hover')).toBeNull();
    });
  });
});

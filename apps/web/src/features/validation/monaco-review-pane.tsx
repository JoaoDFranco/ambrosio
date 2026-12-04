// SPDX-License-Identifier: Apache-2.0
/** Read-only Monaco diff pane. The editor chunk loads on first render and never touches a CDN. */

import { assertNever } from '@ambrosio/kernel';
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';

import { Skeleton } from '../../components/ui/skeleton';
import { THEME_META, THEMES, type ThemeName } from '../../lib/theme';

export type ReviewHoverSide = 'original' | 'modified';

export type ReviewHoverRange = {
  readonly path: string;
  readonly side: ReviewHoverSide;
  readonly startLine: number;
  readonly endLine: number;
};

export type MonacoReviewPaneProps = {
  readonly original: string;
  readonly modified: string;
  readonly language: string;
  readonly path: string;
  readonly onHoverRange?: (range: ReviewHoverRange) => void;
  readonly renderHover?: (range: ReviewHoverRange) => ReactNode;
  readonly fallback?: ReactNode;
};

type MonacoTheme = 'vs' | 'vs-dark';

type MouseTargetLike = {
  readonly range?: {
    readonly startLineNumber: number;
    readonly endLineNumber: number;
  } | null;
};

type CodeEditorLike = {
  onMouseMove: (listener: (event: { readonly target: MouseTargetLike }) => void) => {
    dispose: () => void;
  };
  onMouseLeave?: (listener: () => void) => { dispose: () => void };
};

type DiffEditorLike = {
  getOriginalEditor: () => CodeEditorLike;
  getModifiedEditor: () => CodeEditorLike;
};

type DiffEditorProps = {
  readonly original: string;
  readonly modified: string;
  readonly language: string;
  readonly originalModelPath?: string;
  readonly modifiedModelPath?: string;
  readonly theme: MonacoTheme;
  readonly height: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly onMount: (editor: DiffEditorLike) => void;
  readonly loading: ReactNode;
};

const WIDE_SCREEN_QUERY = '(min-width: 900px)';
const HOVER_LEAVE_GRACE_MS = 250;

function monacoThemeFor(name: ThemeName): MonacoTheme {
  const scheme = THEME_META[name].colorScheme;
  switch (scheme) {
    case 'light':
      return 'vs';
    case 'dark':
      return 'vs-dark';
    default:
      return assertNever(scheme);
  }
}

function isThemeName(value: string | undefined): value is ThemeName {
  return value !== undefined && (THEMES as readonly string[]).includes(value);
}

function readDocumentTheme(): ThemeName {
  const raw = typeof document === 'undefined' ? undefined : document.documentElement.dataset.theme;
  return isThemeName(raw) ? raw : 'voyage-dark';
}

function useDocumentTheme(): ThemeName {
  const [theme, setTheme] = useState<ThemeName>(readDocumentTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(readDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => {
      observer.disconnect();
    };
  }, []);
  return theme;
}

function useWideScreen(): boolean {
  const [wide, setWide] = useState(
    () => typeof window.matchMedia !== 'function' || window.matchMedia(WIDE_SCREEN_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const media = window.matchMedia(WIDE_SCREEN_QUERY);
    const update = (): void => {
      setWide(media.matches);
    };
    media.addEventListener('change', update);
    return () => {
      media.removeEventListener('change', update);
    };
  }, []);
  return wide;
}

/**
 * Loads the editor wrapper and points it at the bundled Monaco module, so no network request
 * leaves the machine. Only the base editor worker is configured.
 */
async function loadEditor(): Promise<{ default: ComponentType<DiffEditorProps> }> {
  const [react, monaco, workerModule] = await Promise.all([
    import('@monaco-editor/react'),
    import('monaco-editor/esm/vs/editor/editor.api'),
    import('monaco-editor/esm/vs/editor/editor.worker?worker'),
  ]);
  const EditorWorker = workerModule.default;
  (globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
    getWorker: (): Worker => new EditorWorker(),
  };
  react.loader.config({ monaco });
  return { default: react.DiffEditor as unknown as ComponentType<DiffEditorProps> };
}

const LazyDiffEditor = lazy(loadEditor);

type LoadBoundaryProps = { readonly fallback: ReactNode; readonly children: ReactNode };
type LoadBoundaryState = { readonly failed: boolean };

/** Shows the fallback when the editor chunk or its worker fails to load. */
class EditorLoadBoundary extends Component<LoadBoundaryProps, LoadBoundaryState> {
  override state: LoadBoundaryState = { failed: false };

  static getDerivedStateFromError(): LoadBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    void _error;
    void _info;
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function MonacoReviewPane({
  original,
  modified,
  language,
  path,
  onHoverRange,
  renderHover,
  fallback,
}: MonacoReviewPaneProps): React.JSX.Element {
  const theme = monacoThemeFor(useDocumentTheme());
  const wide = useWideScreen();
  const [hover, setHover] = useState<ReviewHoverRange | null>(null);
  const [anchor, setAnchor] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const disposables = useRef<readonly { dispose: () => void }[]>([]);
  const onHoverRef = useRef(onHoverRange);
  const pathRef = useRef(path);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelLeave = useCallback((): void => {
    if (leaveTimer.current !== undefined) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = undefined;
    }
  }, []);

  useEffect(() => {
    onHoverRef.current = onHoverRange;
    pathRef.current = path;
  }, [onHoverRange, path]);

  useEffect(
    () => () => {
      cancelLeave();
      for (const item of disposables.current) {
        item.dispose();
      }
    },
    [cancelLeave],
  );

  const options = useMemo(
    () => ({
      readOnly: true,
      domReadOnly: true,
      renderSideBySide: wide,
      minimap: { enabled: false },
      automaticLayout: true,
      scrollBeyondLastLine: false,
    }),
    [wide],
  );

  const handleMount = useCallback(
    (editor: DiffEditorLike): void => {
      const attach = (side: ReviewHoverSide, target: CodeEditorLike): void => {
        const move = target.onMouseMove((event) => {
          const range = event.target.range;
          if (range === null || range === undefined) {
            return;
          }
          cancelLeave();
          const next: ReviewHoverRange = {
            path: pathRef.current,
            side,
            startLine: range.startLineNumber,
            endLine: range.endLineNumber,
          };
          onHoverRef.current?.(next);
          setHover((previous) =>
            previous !== null &&
            previous.side === next.side &&
            previous.startLine === next.startLine &&
            previous.endLine === next.endLine
              ? previous
              : next,
          );
        });
        const leave = target.onMouseLeave?.(() => {
          cancelLeave();
          leaveTimer.current = setTimeout(() => {
            leaveTimer.current = undefined;
            setHover(null);
          }, HOVER_LEAVE_GRACE_MS);
        });
        disposables.current = [
          ...disposables.current,
          move,
          ...(leave === undefined ? [] : [leave]),
        ];
      };
      attach('original', editor.getOriginalEditor());
      attach('modified', editor.getModifiedEditor());
    },
    [cancelLeave],
  );

  const loading = fallback ?? <Skeleton lines={6} />;
  const hoverContent = hover !== null && renderHover !== undefined ? renderHover(hover) : null;

  return (
    <div
      className="monaco-review-pane"
      style={{ position: 'relative', minHeight: '24rem', height: '100%' }}
      data-testid="monaco-review-pane"
      onMouseMove={(event) => {
        const bounds = event.currentTarget.getBoundingClientRect();
        setAnchor({ x: event.clientX - bounds.left + 12, y: event.clientY - bounds.top + 12 });
      }}
    >
      <EditorLoadBoundary
        fallback={fallback ?? <p role="alert">The editor could not be loaded.</p>}
      >
        <Suspense fallback={loading}>
          <LazyDiffEditor
            original={original}
            modified={modified}
            language={language}
            originalModelPath={`original/${path}`}
            modifiedModelPath={`modified/${path}`}
            theme={theme}
            height="100%"
            options={options}
            onMount={handleMount}
            loading={loading}
          />
        </Suspense>
      </EditorLoadBoundary>
      {hoverContent !== null ? (
        <div
          className="monaco-review-hover"
          data-testid="monaco-review-hover"
          role="tooltip"
          onMouseEnter={cancelLeave}
          onMouseLeave={() => {
            setHover(null);
          }}
          style={{ position: 'absolute', left: anchor.x, top: anchor.y }}
        >
          {hoverContent}
        </div>
      ) : null}
    </div>
  );
}

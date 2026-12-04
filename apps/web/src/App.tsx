// SPDX-License-Identifier: Apache-2.0
/* eslint-disable react-refresh/only-export-components -- the application root exports its providers and query policy together */
import { assertNever, invariant } from '@ambrosio/kernel';
import type { Result } from '@ambrosio/kernel';
import {
  BROWSER_EXCHANGE_FRAGMENT_KEY,
  ExchangeTokenSchema,
  WorkspaceListResponse as WorkspaceListResponseSchema,
  validate,
} from '@ambrosio/schemas';
import type { WorkspaceListResponse } from '@ambrosio/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { RouterProvider } from 'react-router';

import { ShortcutsContext, ThemeContext, type ThemeContextValue } from './app-context';
import { createSupervisorClient, exchangeSession } from './api/client';
import { isApiError, type ApiError } from './api/errors';
import { Button } from './components/ui/button';
import { Skeleton } from './components/ui/skeleton';
import { ToastProvider } from './components/ui/toast';
import { TooltipProvider } from './components/ui/tooltip';
import {
  createShortcutHandler,
  loadBindings,
  type ShortcutAction,
  type ShortcutHandlers,
} from './lib/shortcuts';
import {
  applyDensity,
  applyTheme,
  loadThemePreference,
  type Density,
  type ThemeName,
} from './lib/theme';
import { createAppRouter } from './router';

const MAX_RETRIES = 2;

/** Skips retries for 4xx problem responses and stops after two retries otherwise. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status <= 499) {
    return false;
  }
  return failureCount < MAX_RETRIES;
}

export const appQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: shouldRetryQuery } },
});

export type ThemeProviderProps = { readonly children?: ReactNode };

export function ThemeProvider({ children }: ThemeProviderProps): ReactElement {
  const [preference, setPreference] = useState(() => loadThemePreference(localStorage));

  useEffect(() => {
    applyTheme(preference.theme);
    applyDensity(preference.density);
  }, [preference]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme: preference.theme,
      density: preference.density,
      storage: localStorage,
      setTheme: (theme: ThemeName): void => {
        setPreference((current) => ({ ...current, theme }));
      },
      setDensity: (density: Density): void => {
        setPreference((current) => ({ ...current, density }));
      },
    }),
    [preference],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export type ShortcutsProviderProps = { readonly children?: ReactNode };

export function ShortcutsProvider({ children }: ShortcutsProviderProps): ReactElement {
  const bindings = useMemo(() => loadBindings(localStorage), []);
  const handlersRef = useRef(new Map<ShortcutAction, () => void>());

  const register = useCallback((action: ShortcutAction, handler: () => void): (() => void) => {
    handlersRef.current.set(action, handler);
    return () => {
      if (handlersRef.current.get(action) === handler) {
        handlersRef.current.delete(action);
      }
    };
  }, []);

  useEffect(() => {
    const listener = (event: KeyboardEvent): void => {
      const handlers: ShortcutHandlers = Object.fromEntries(handlersRef.current);
      createShortcutHandler(bindings, handlers)(event);
    };
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', listener);
    };
  }, [bindings]);

  const value = useMemo(() => ({ bindings, register }), [bindings, register]);
  return <ShortcutsContext.Provider value={value}>{children}</ShortcutsContext.Provider>;
}

type BootstrapState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'ready'; readonly slug: string | undefined }
  | { readonly kind: 'session-required' }
  | { readonly kind: 'failed'; readonly message: string };

function readExchangeToken(): string | undefined {
  const fragment = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  const token = new URLSearchParams(fragment).get(BROWSER_EXCHANGE_FRAGMENT_KEY);
  return token === null || token === '' ? undefined : token;
}

function scrubFragment(): void {
  history.replaceState(null, '', location.pathname + location.search);
}

function slugFromPath(pathname: string): string | undefined {
  const match = /^\/ws\/([^/]+)/.exec(pathname);
  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
}

function pickDefaultSlug(list: WorkspaceListResponse): string | undefined {
  return (list.items.find((item) => item.isDefault) ?? list.items[0])?.slug;
}

function failureState(error: ApiError): BootstrapState {
  if (error.status === 401 || (error.status === 403 && error.code === 'workspace_mismatch')) {
    return { kind: 'session-required' };
  }
  return { kind: 'failed', message: error.title };
}

/** Reads the workspace slug out of a `slug.base64url` exchange token; malformed tokens yield nothing. */
export function slugFromExchangeToken(token: string): string | undefined {
  if (!validate(ExchangeTokenSchema, token).ok) {
    return undefined;
  }
  return token.slice(0, token.indexOf('.'));
}

async function listWorkspaces(): Promise<Result<WorkspaceListResponse, ApiError>> {
  return createSupervisorClient().get<WorkspaceListResponse>('/workspaces', {
    schema: WorkspaceListResponseSchema,
  });
}

async function bootstrapSession(): Promise<BootstrapState> {
  const token = readExchangeToken();
  if (token !== undefined) {
    scrubFragment();
  }
  try {
    if (token === undefined) {
      const listed = await listWorkspaces();
      return listed.ok
        ? { kind: 'ready', slug: slugFromPath(location.pathname) ?? pickDefaultSlug(listed.value) }
        : failureState(listed.error);
    }
    const slug = slugFromExchangeToken(token);
    if (slug === undefined) {
      return { kind: 'session-required' };
    }
    const exchanged = await exchangeSession(slug, token);
    return exchanged.ok ? { kind: 'ready', slug } : failureState(exchanged.error);
  } catch {
    return { kind: 'failed', message: 'The server could not be reached.' };
  }
}

function useSessionBootstrap(): {
  readonly state: BootstrapState;
  readonly retry: () => void;
} {
  const [state, setState] = useState<BootstrapState>({ kind: 'pending' });
  const [attempt, setAttempt] = useState(0);
  const startedRef = useRef<{ attempt: number; promise: Promise<BootstrapState> } | null>(null);

  useEffect(() => {
    // StrictMode runs effects twice; the one-time token must only be exchanged once per attempt.
    if (startedRef.current?.attempt !== attempt) {
      startedRef.current = { attempt, promise: bootstrapSession() };
    }
    let cancelled = false;
    void startedRef.current.promise.then((next) => {
      if (!cancelled) {
        setState(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = useCallback((): void => {
    setState({ kind: 'pending' });
    setAttempt((current) => current + 1);
  }, []);

  return { state, retry };
}

function SessionGate(): ReactElement {
  const { state, retry } = useSessionBootstrap();
  const slug = state.kind === 'ready' ? state.slug : undefined;
  const router = useMemo(
    () => (state.kind === 'ready' ? createAppRouter({ initialSlug: slug }) : undefined),
    [state.kind, slug],
  );

  switch (state.kind) {
    case 'pending':
      return (
        <div className="stack" data-gap="4" aria-busy="true" data-testid="session-pending">
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      );
    case 'session-required':
      return (
        <main className="stack" data-gap="4" role="alert" data-testid="session-required">
          <h1>Session required</h1>
          <p>
            Run <code>ambrosio open</code> in a terminal to sign in to this console.
          </p>
        </main>
      );
    case 'failed':
      return (
        <main className="stack" data-gap="4" role="alert" data-testid="session-error">
          <h1>Could not reach Ambrosio</h1>
          <p>{state.message}</p>
          <Button onClick={retry}>Retry</Button>
        </main>
      );
    case 'ready':
      invariant(router !== undefined, 'A ready session always has a router');
      return <RouterProvider router={router} />;
    default:
      return assertNever(state);
  }
}

export function App(): ReactElement {
  return (
    <QueryClientProvider client={appQueryClient}>
      <ThemeProvider>
        <TooltipProvider>
          <ToastProvider>
            <ShortcutsProvider>
              <SessionGate />
            </ShortcutsProvider>
          </ToastProvider>
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

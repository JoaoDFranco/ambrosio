// SPDX-License-Identifier: Apache-2.0
import { appError, err, invariant, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  API_V2_SUPERVISOR_PREFIX,
  CSRF_HEADER_NAME,
  ProblemDetailsSchema,
  WORKSPACE_SLUG_PATTERN,
  validate,
  workspaceApiPath,
  type ProblemDetails,
  type Validator,
} from '@ambrosio/schemas';

export const REQUEST_TIMEOUT_MS = 30_000 as const;

const SLUG_REGEX = new RegExp(WORKSPACE_SLUG_PATTERN);

function hasErrnoCode(x: unknown): x is NodeJS.ErrnoException {
  return (
    typeof x === 'object' &&
    x !== null &&
    'code' in x &&
    typeof (x as { readonly code: unknown }).code === 'string'
  );
}

function errnoChainFrom(err: unknown): NodeJS.ErrnoException[] {
  const out: NodeJS.ErrnoException[] = [];
  const visit = (node: unknown): void => {
    if (node === undefined || node === null) {
      return;
    }
    if (typeof node === 'object' && node !== null) {
      if (hasErrnoCode(node)) {
        out.push(node);
      }
      if ('cause' in node) {
        visit((node as { readonly cause: unknown }).cause);
      }
      if (
        typeof AggregateError !== 'undefined' &&
        node instanceof AggregateError &&
        Array.isArray(node.errors)
      ) {
        for (const sub of node.errors) {
          visit(sub);
        }
      }
    }
  };
  visit(err);
  return out;
}

function isUnavailableNetworkErrno(code: string | undefined): boolean {
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH';
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type RequestOptions<T> = {
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Values for the `{name}` placeholders of the table path; each is percent-encoded. */
  readonly params?: Readonly<Record<string, string | number>>;
  readonly body?: unknown;
  /** Multipart body; the runtime sets the content type and boundary. */
  readonly form?: FormData;
  readonly schema?: Validator<T>;
};

export type RequestFn = {
  <T>(
    method: HttpMethod,
    path: string,
    options: RequestOptions<T> & { readonly schema: Validator<T> },
  ): Promise<Result<T>>;
  <T>(
    method: HttpMethod,
    path: string,
    options?: RequestOptions<T>,
  ): Promise<Result<T | undefined>>;
};

export type ApiClient = {
  /** The workspace every `request` call is routed to. */
  readonly workspaceSlug: string;
  /**
   * Calls a workspace route by its unprefixed table path, for example `/runs/{id}`; the client
   * adds the `/api/v2/ws/<slug>` prefix once and sends the selected workspace's token.
   */
  readonly request: RequestFn;
  /**
   * Calls a supervisor route under `/api/v2`, for example `/workspaces`. It always sends the token
   * of the default workspace, never the token of the selected one.
   */
  readonly supervisor: RequestFn;
};

export type CreateApiClientInput = {
  readonly baseUrl: string;
  /** Session token of the selected workspace. */
  readonly token: string;
  readonly workspaceSlug: string;
  /** Session token of the default workspace; supervisor calls fail without it. */
  readonly supervisorToken?: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
};

/**
 * Programmer-error guard for a table or supervisor path: it must be a plain absolute path that
 * the client prefixes itself, so a caller can never smuggle in another origin, another API
 * version or a parent directory.
 */
function assertApiPath(path: string): void {
  invariant(path.startsWith('/'), 'CLI request paths must start with /');
  invariant(!path.startsWith('//'), 'CLI request paths must not be scheme-relative');
  invariant(
    path !== '/api' && !path.startsWith('/api/'),
    'CLI request paths are unprefixed; the client adds the API prefix',
  );
  invariant(!/^\/*[A-Za-z][A-Za-z0-9+.-]*:/.test(path), 'CLI request paths must not hold a scheme');
  invariant(!path.includes('\\'), 'CLI request paths must not hold a backslash');
  invariant(!/[?#]/.test(path), 'CLI request paths carry no query or fragment; use options.query');
  invariant(!hasDotSegment(path), 'CLI request paths must not hold dot segments');
}

function hasDotSegment(path: string): boolean {
  return path.split('/').some((segment) => segment === '..' || segment === '.');
}

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

/** Replaces each `{name}` with its percent-encoded value; a missing value is a programmer error. */
export function fillParams(
  tablePath: string,
  params?: Readonly<Record<string, string | number>>,
): Result<string, AppError> {
  let failure: AppError | undefined;
  const filled = tablePath.replace(PLACEHOLDER, (_match, name: string) => {
    const raw = params?.[name];
    invariant(raw !== undefined, `missing value for path parameter {${name}}`);
    const value = String(raw);
    if (value.length === 0 || value === '.' || value === '..') {
      failure = appError('validation_failed', `Path parameter ${name} is not a valid identifier`, {
        parameter: name,
      });
      return '';
    }
    return encodeURIComponent(value);
  });
  if (failure !== undefined) {
    return err(failure);
  }
  return ok(filled);
}

function buildUrl(baseUrl: string, path: string, query?: RequestOptions<unknown>['query']): string {
  const url = new URL(path, `${baseUrl.replace(/\/$/, '')}/`);
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) {
        continue;
      }
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function isMutating(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

async function parseJsonBody(response: Response): Promise<Result<unknown, AppError>> {
  const text = await response.text();
  if (text.length === 0) {
    return ok(undefined);
  }
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return err(
      appError('external_failed', 'Response body is not JSON', { status: response.status }),
    );
  }
}

function toAppErrorFromProblem(details: ProblemDetails): AppError {
  const extra: Record<string, unknown> = {
    status: details.status,
  };
  if (details.instance !== undefined) {
    extra['instance'] = details.instance;
  }
  return appError(details.code, details.title, extra);
}

function unreachable(): AppError {
  return appError('unavailable', 'Cannot reach local server', { hint: 'ambrosio up' });
}

export function createApiClient(input: CreateApiClientInput): ApiClient {
  invariant(SLUG_REGEX.test(input.workspaceSlug), 'workspace slug must be validated before use');
  const timeoutMs = input.timeoutMs ?? REQUEST_TIMEOUT_MS;

  async function send<T>(
    method: HttpMethod,
    urlPath: string,
    token: string,
    options?: RequestOptions<T>,
  ): Promise<Result<T | undefined>> {
    invariant(
      options?.body === undefined || options.form === undefined,
      'a request carries a JSON body or a multipart form, not both',
    );
    const url = buildUrl(input.baseUrl, urlPath, options?.query);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };

    if (isMutating(method)) {
      headers[CSRF_HEADER_NAME] = 'cli';
    }

    let body: string | FormData | undefined;
    if (options?.form !== undefined) {
      body = options.form;
    } else if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    try {
      let response: Response;
      try {
        response = await input.fetch(url, {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (fetchErr: unknown) {
        if (fetchErr instanceof Error && fetchErr.name === 'AbortError') {
          return err(appError('timeout', 'Request timed out'));
        }
        for (const node of errnoChainFrom(fetchErr)) {
          if (isUnavailableNetworkErrno(node.code)) {
            return err(unreachable());
          }
        }
        return err(
          appError(
            'external_failed',
            fetchErr instanceof Error ? fetchErr.message : 'Request failed',
          ),
        );
      }

      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status <= 399)
      ) {
        return err(
          appError('external_failed', 'Server answered with a redirect; refusing to follow it', {
            status: response.status,
          }),
        );
      }

      if (!response.ok) {
        const parsed = await parseJsonBody(response);
        if (!parsed.ok) {
          return parsed;
        }
        if (parsed.value === undefined) {
          return err(
            appError('external_failed', `HTTP ${response.status}`, { status: response.status }),
          );
        }
        const problemCheck = validate(ProblemDetailsSchema, parsed.value);
        if (!problemCheck.ok) {
          return err(
            appError('external_failed', `HTTP ${response.status}`, { status: response.status }),
          );
        }
        return err(toAppErrorFromProblem(problemCheck.value));
      }

      if (response.status === 204) {
        return ok(undefined);
      }

      if (
        options?.schema === undefined &&
        (response.headers?.get('content-type') ?? '').toLowerCase().startsWith('text/')
      ) {
        return ok((await response.text()) as T);
      }

      if (
        options?.schema === undefined &&
        (response.headers?.get('content-type') ?? '')
          .toLowerCase()
          .startsWith('application/octet-stream')
      ) {
        return ok(new Uint8Array(await response.arrayBuffer()) as T);
      }

      const parsed = await parseJsonBody(response);
      if (!parsed.ok) {
        return err(appError('external_failed', parsed.error.message, { status: response.status }));
      }

      if (options?.schema === undefined) {
        return ok(parsed.value as T | undefined);
      }

      if (parsed.value === undefined) {
        return err(appError('schema_mismatch', 'Expected JSON body', { status: response.status }));
      }

      const validated = options.schema.validate(parsed.value);
      if (!validated.ok) {
        return err(
          appError('schema_mismatch', validated.error.message, {
            status: response.status,
            ...(validated.error.details === undefined ? {} : { issues: validated.error.details }),
          }),
        );
      }

      return ok(validated.value);
    } catch (cause: unknown) {
      if (cause instanceof Error && cause.name === 'AbortError') {
        return err(appError('timeout', 'Request timed out'));
      }
      for (const node of errnoChainFrom(cause)) {
        if (isUnavailableNetworkErrno(node.code)) {
          return err(unreachable());
        }
      }
      return err(
        appError('external_failed', cause instanceof Error ? cause.message : 'Request failed'),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  const request: RequestFn = async <T>(
    method: HttpMethod,
    tablePath: string,
    options?: RequestOptions<T>,
  ): Promise<Result<T | undefined>> => {
    assertApiPath(tablePath);
    const filled = fillParams(tablePath, options?.params);
    if (!filled.ok) {
      return filled;
    }
    return send(method, workspaceApiPath(input.workspaceSlug, filled.value), input.token, options);
  };

  const supervisor: RequestFn = async <T>(
    method: HttpMethod,
    path: string,
    options?: RequestOptions<T>,
  ): Promise<Result<T | undefined>> => {
    assertApiPath(path);
    if (path !== '/workspaces' && !path.startsWith('/workspaces/')) {
      return err(
        appError('validation_failed', 'Supervisor calls must target /workspaces paths only', {
          path,
        }),
      );
    }
    const filled = fillParams(path, options?.params);
    if (!filled.ok) {
      return filled;
    }
    if (input.supervisorToken === undefined) {
      return err(
        appError('unavailable', 'No session token for the default workspace', {
          hint: 'ambrosio up',
        }),
      );
    }
    return send(
      method,
      `${API_V2_SUPERVISOR_PREFIX}${filled.value}`,
      input.supervisorToken,
      options,
    );
  };

  return { workspaceSlug: input.workspaceSlug, request, supervisor };
}

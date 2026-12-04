// SPDX-License-Identifier: Apache-2.0
/** Same-origin fetch client for the local API with CSRF protection and schema-validated JSON. */

import { err, ok, type Result } from '@ambrosio/kernel';
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  SessionResponse as SessionResponseSchema,
  WORKSPACE_SUPERVISOR_ROUTES,
  validate,
} from '@ambrosio/schemas';
import type { SessionResponse } from '@ambrosio/schemas';

import { parseProblem, toApiError, type ApiError } from './errors';
import { getActiveWorkspaceSlug } from './workspace';

/** Template every workspace-scoped request resolves under; `:slug` is the active workspace. */
export const API_BASE = '/api/v2/ws/:slug' as const;

/** Root of the supervisor routes that are not scoped to one workspace. */
export const SUPERVISOR_API_BASE = '/api/v2' as const;

const WORKSPACE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,30}$/;

/** Returns the API base path of one workspace, throwing on a malformed slug. */
export function apiBaseFor(slug: string): string {
  if (!WORKSPACE_SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid workspace slug: ${slug}`);
  }
  return API_BASE.replace(':slug', slug);
}

type ResponseSchema = Parameters<typeof validate>[0];

export type ApiResponseType = 'json' | 'text';

export type ApiRequestOptions = {
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly formData?: FormData;
  readonly approvalId?: string;
  readonly schema?: ResponseSchema;
  readonly responseType?: ApiResponseType;
  readonly signal?: AbortSignal;
};

export type ApiClient = {
  get<T>(path: string, options?: ApiRequestOptions): Promise<Result<T, ApiError>>;
  post<T>(path: string, options?: ApiRequestOptions): Promise<Result<T, ApiError>>;
  put<T>(path: string, options?: ApiRequestOptions): Promise<Result<T, ApiError>>;
  patch<T>(path: string, options?: ApiRequestOptions): Promise<Result<T, ApiError>>;
  delete<T>(path: string, options?: ApiRequestOptions): Promise<Result<T, ApiError>>;
};

export type CreateApiClientOptions = {
  readonly fetch?: typeof fetch;
  readonly workspaceSlug?: string;
};

export type CreateSupervisorClientOptions = {
  readonly fetch?: typeof fetch;
};

export type ExchangeSessionDeps = {
  readonly fetch?: typeof fetch;
};

type CsrfTokenProvider = () => string | null | undefined;

let csrfTokenProvider: CsrfTokenProvider = () => CSRF_HEADER_VALUE;

/** Registers the function that supplies CSRF tokens for mutating requests (default: the constant header value). */
export function configureCsrf(getToken: CsrfTokenProvider): void {
  csrfTokenProvider = getToken;
}

/** Returns the configured CSRF token, if any. */
export function getConfiguredCsrfToken(): string | null | undefined {
  return csrfTokenProvider();
}

/** Builds a path by substituting `{name}` segments with encoded parameter values. */
export function apiPath(template: string, params: Readonly<Record<string, string>>): string {
  return template.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) {
      throw new Error(`Missing path parameter: ${name}`);
    }
    return encodeURIComponent(value);
  });
}

function normalizeRelativePath(path: string): string {
  if (path.startsWith('/')) {
    return path;
  }
  return `/${path}`;
}

function isUnsafePath(path: string): boolean {
  const trimmed = path.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) {
    return true;
  }
  if (trimmed.startsWith('//')) {
    return true;
  }
  return false;
}

function pathHasDotSegments(pathname: string): boolean {
  for (const segment of pathname.split('/')) {
    if (segment === '.' || segment === '..') {
      return true;
    }
    try {
      const decoded = decodeURIComponent(segment);
      if (decoded === '.' || decoded === '..') {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function invalidPath(detail: string): Result<never, ApiError> {
  return err({
    status: 0,
    code: 'validation_failed',
    title: 'Invalid path',
    detail,
  });
}

function startsWithApiPrefix(relative: string): boolean {
  return relative === '/api' || relative.startsWith('/api/') || relative.startsWith('/api?');
}

function resolveUnder(base: string, path: string): Result<string, ApiError> {
  if (isUnsafePath(path)) {
    return invalidPath('Paths must be same-origin relative paths.');
  }
  const relative = normalizeRelativePath(path);
  if (startsWithApiPrefix(relative)) {
    return invalidPath('Paths are relative to the workspace API and cannot start with /api.');
  }
  const resolved = `${base}${relative}`;
  if (pathHasDotSegments(resolved)) {
    return invalidPath('Paths must stay under the API base.');
  }
  return ok(resolved);
}

/** Resolves a relative API path under one workspace, rejecting unsafe segments and absolute `/api` paths. */
export function resolveApiPath(path: string, slug: string): Result<string, ApiError> {
  let base: string;
  try {
    base = apiBaseFor(slug);
  } catch {
    return invalidPath('The workspace slug is not valid.');
  }
  return resolveUnder(base, path);
}

const SLUG_SEGMENT = '[a-z0-9][a-z0-9-]{1,30}';

const SUPERVISOR_ROUTE_MATCHERS: readonly {
  readonly method: string;
  readonly pattern: RegExp;
}[] = WORKSPACE_SUPERVISOR_ROUTES.map((route) => ({
  method: route.method,
  pattern: new RegExp(`^${route.path.replace('{slug}', SLUG_SEGMENT)}$`),
}));

function resolveSupervisorPath(method: string, path: string): Result<string, ApiError> {
  const resolved = resolveUnder(SUPERVISOR_API_BASE, path);
  if (!resolved.ok) {
    return resolved;
  }
  const relative = resolved.value.slice(SUPERVISOR_API_BASE.length);
  const known = SUPERVISOR_ROUTE_MATCHERS.some(
    (matcher) => matcher.method === method && matcher.pattern.test(relative),
  );
  if (!known) {
    return invalidPath('The supervisor client only reaches workspace registry routes.');
  }
  return resolved;
}

type PathResolver = (method: string, path: string) => Result<string, ApiError>;

function workspaceRequired(): Result<never, ApiError> {
  return err({
    status: 0,
    code: 'workspace_required',
    title: 'No active workspace',
    detail: 'Open a workspace before sending requests.',
  });
}

function buildUrl(
  resolve: PathResolver,
  method: string,
  path: string,
  query?: ApiRequestOptions['query'],
): Result<string, ApiError> {
  const pathResult = resolve(method, path);
  if (!pathResult.ok) {
    return pathResult;
  }

  if (query === undefined) {
    return ok(pathResult.value);
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      params.set(key, String(value));
    }
  }
  const queryString = params.toString();
  return ok(queryString.length > 0 ? `${pathResult.value}?${queryString}` : pathResult.value);
}

function isSessionExchange(method: string, resolvedPath: string): boolean {
  return method === 'POST' && /^\/api\/v2\/ws\/[^/]+\/session$/.test(resolvedPath);
}

function mergeBody(
  body: Readonly<Record<string, unknown>> | undefined,
  approvalId: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (body === undefined && approvalId === undefined) {
    return undefined;
  }
  const merged: Record<string, unknown> = body !== undefined ? { ...body } : {};
  if (approvalId !== undefined) {
    merged['approvalId'] = approvalId;
  }
  return merged;
}

async function readResponseBody(
  response: Response,
  responseType: ApiResponseType,
): Promise<Result<unknown, ApiError>> {
  if (response.status === 204) {
    return ok(undefined);
  }
  const text = await response.text();
  if (text.length === 0) {
    return ok(undefined);
  }
  if (responseType === 'text') {
    return ok(text);
  }
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return err({
      status: response.status,
      code: 'schema_mismatch',
      title: 'Response was not valid JSON',
      detail: 'Success response body must be JSON.',
    });
  }
}

async function request<T>(
  fetchFn: typeof fetch,
  resolve: PathResolver,
  method: string,
  path: string,
  options: ApiRequestOptions | undefined,
): Promise<Result<T, ApiError>> {
  const urlResult = buildUrl(resolve, method, path, options?.query);
  if (!urlResult.ok) {
    return urlResult;
  }

  if (
    method === 'GET' &&
    (options?.body !== undefined ||
      options?.formData !== undefined ||
      options?.approvalId !== undefined)
  ) {
    return err({
      status: 0,
      code: 'validation_failed',
      title: 'Invalid request',
      detail: 'GET requests cannot include a body or approval id.',
    });
  }

  const responseType = options?.responseType ?? 'json';

  const resolvedPath = urlResult.value.split('?')[0] ?? urlResult.value;
  const mutation = method !== 'GET';
  const needsCsrf = mutation && !isSessionExchange(method, resolvedPath);
  if (needsCsrf) {
    const token = csrfTokenProvider();
    if (token === undefined || token === null || token.length === 0) {
      return err({
        status: 403,
        code: 'forbidden',
        title: 'CSRF token missing',
        detail: 'Mutating requests require a CSRF token.',
      });
    }
  }

  const headers = new Headers({
    Accept: responseType === 'text' ? 'text/html,application/json' : 'application/json',
  });

  let body: BodyInit | undefined;
  if (options?.formData !== undefined) {
    if (options.body !== undefined) {
      return err({
        status: 0,
        code: 'validation_failed',
        title: 'Invalid request',
        detail: 'Requests cannot include both JSON and multipart bodies.',
      });
    }
  }
  if (options?.formData !== undefined) {
    const formData = new FormData();
    for (const [key, value] of options.formData.entries()) {
      formData.append(key, value);
    }
    if (options.approvalId !== undefined) {
      formData.append('approvalId', options.approvalId);
    }
    body = formData;
  } else {
    const bodyRecord = mergeBody(options?.body, options?.approvalId);
    if (bodyRecord !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(bodyRecord);
    }
  }

  if (mutation) {
    const token = csrfTokenProvider();
    if (token !== undefined && token !== null && token.length > 0) {
      headers.set(CSRF_HEADER_NAME, token);
    }
  }

  try {
    const response = await fetchFn(urlResult.value, {
      method,
      credentials: 'same-origin',
      headers,
      body,
      signal: options?.signal,
    });

    if (!response.ok) {
      return err(await parseProblem(response));
    }

    const bodyResult = await readResponseBody(response, responseType);
    if (!bodyResult.ok) {
      return bodyResult;
    }

    if (
      options?.schema === undefined ||
      bodyResult.value === undefined ||
      responseType === 'text'
    ) {
      return ok(bodyResult.value as T);
    }

    const validated = validate(options.schema, bodyResult.value);
    if (!validated.ok) {
      return err({
        status: response.status,
        code: 'schema_mismatch',
        title: 'Response schema mismatch',
        detail: validated.error.message,
        details: validated.error.details,
      });
    }

    return ok(validated.value as T);
  } catch (cause) {
    return err(toApiError(cause));
  }
}

function buildClient(fetchFn: typeof fetch, resolve: PathResolver): ApiClient {
  return {
    get<T>(path: string, requestOptions?: ApiRequestOptions): Promise<Result<T, ApiError>> {
      return request<T>(fetchFn, resolve, 'GET', path, requestOptions);
    },
    post<T>(path: string, requestOptions?: ApiRequestOptions): Promise<Result<T, ApiError>> {
      return request<T>(fetchFn, resolve, 'POST', path, requestOptions);
    },
    put<T>(path: string, requestOptions?: ApiRequestOptions): Promise<Result<T, ApiError>> {
      return request<T>(fetchFn, resolve, 'PUT', path, requestOptions);
    },
    patch<T>(path: string, requestOptions?: ApiRequestOptions): Promise<Result<T, ApiError>> {
      return request<T>(fetchFn, resolve, 'PATCH', path, requestOptions);
    },
    delete<T>(path: string, requestOptions?: ApiRequestOptions): Promise<Result<T, ApiError>> {
      return request<T>(fetchFn, resolve, 'DELETE', path, requestOptions);
    },
  };
}

/** Creates a typed client for one workspace; the slug defaults to the active workspace. */
export function createApiClient(options: CreateApiClientOptions = {}): ApiClient {
  const fetchFn = options.fetch ?? fetch;
  const resolve: PathResolver = (_method, path) => {
    const slug = options.workspaceSlug ?? getActiveWorkspaceSlug();
    if (slug === undefined) {
      return workspaceRequired();
    }
    return resolveApiPath(path, slug);
  };
  return buildClient(fetchFn, resolve);
}

/** Creates a typed client for the workspace registry routes that sit outside any workspace. */
export function createSupervisorClient(options: CreateSupervisorClientOptions = {}): ApiClient {
  return buildClient(options.fetch ?? fetch, resolveSupervisorPath);
}

/** Exchanges a one-time token for a workspace session cookie. */
export function exchangeSession(
  slug: string,
  token: string,
  deps: ExchangeSessionDeps = {},
): Promise<Result<SessionResponse, ApiError>> {
  const client = createApiClient({ fetch: deps.fetch, workspaceSlug: slug });
  return client.post<SessionResponse>('/session', {
    body: { token },
    schema: SessionResponseSchema,
  });
}

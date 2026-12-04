// SPDX-License-Identifier: Apache-2.0
/** Maps HTTP problem+json and transport failures to typed API errors for the web client. */

import { ERROR_CODES, type ErrorCode } from '@ambrosio/kernel';
import { ProblemDetailsSchema, validate } from '@ambrosio/schemas';

const ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(ERROR_CODES);

/** Error codes raised by the client itself, before any request is sent; never received from a server. */
export type ClientErrorCode = 'workspace_required';

export type ApiError = {
  readonly status: number;
  readonly code: ErrorCode | ClientErrorCode;
  readonly title: string;
  readonly detail?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId?: string;
  readonly sessionExpired?: boolean;
};

/** Returns true when the value is a structured {@link ApiError}. */
export function isApiError(value: unknown): value is ApiError {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record['status'] === 'number' &&
    typeof record['code'] === 'string' &&
    ERROR_CODE_SET.has(record['code']) &&
    typeof record['title'] === 'string'
  );
}

/** True when the server returned 409 approval_required. */
export function isApprovalRequired(error: ApiError): boolean {
  return error.status === 409 && error.code === 'approval_required';
}

/** True when the server returned 403 approval_invalid. */
export function isApprovalInvalid(error: ApiError): boolean {
  return error.status === 403 && error.code === 'approval_invalid';
}

function readRequestId(response: Response): string | undefined {
  const header = response.headers.get('x-request-id');
  return header ?? undefined;
}

function isAbortError(cause: unknown): boolean {
  if (cause instanceof DOMException && cause.name === 'AbortError') {
    return true;
  }
  if (cause instanceof Error && cause.name === 'AbortError') {
    return true;
  }
  if (typeof cause === 'object' && cause !== null && 'aborted' in cause) {
    return Reflect.get(cause, 'aborted') === true;
  }
  return false;
}

/** Parses an error response body into {@link ApiError}, using the HTTP status from the response. */
export async function parseProblem(response: Response): Promise<ApiError> {
  const requestId = readRequestId(response);
  const status = response.status;

  if (status === 401) {
    return {
      status,
      code: 'forbidden',
      title: 'Session expired',
      detail: 'Authentication is required.',
      requestId,
      sessionExpired: true,
    };
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (
    !contentType.includes('application/problem+json') &&
    !contentType.includes('application/json')
  ) {
    return {
      status,
      code: 'external_failed',
      title: 'Request failed',
      detail: `Unexpected response (${status}).`,
      requestId,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {
      status,
      code: 'external_failed',
      title: 'Request failed',
      detail: 'Response body was not valid JSON.',
      requestId,
    };
  }

  const parsed = validate(ProblemDetailsSchema, body);
  if (!parsed.ok) {
    return {
      status,
      code: 'external_failed',
      title: 'Request failed',
      detail: 'Problem details did not match the expected shape.',
      requestId,
    };
  }

  const problem = parsed.value;
  return {
    status,
    code: problem.code,
    title: problem.title,
    detail: problem.detail,
    details: problem.details,
    requestId,
  };
}

/** Normalizes thrown values from fetch into {@link ApiError}. */
export function toApiError(cause: unknown): ApiError {
  if (isApiError(cause)) {
    return cause;
  }

  if (isAbortError(cause)) {
    return {
      status: 0,
      code: 'cancelled',
      title: 'Request cancelled',
      detail: cause instanceof Error ? cause.message : 'The operation was aborted.',
    };
  }

  if (cause instanceof TypeError) {
    return {
      status: 0,
      code: 'unavailable',
      title: 'Network unavailable',
      detail: cause.message,
    };
  }

  return {
    status: 0,
    code: 'external_failed',
    title: 'Request failed',
    detail: cause instanceof Error ? cause.message : 'An unknown error occurred.',
  };
}

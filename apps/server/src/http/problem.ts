// SPDX-License-Identifier: Apache-2.0
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  ERROR_CODES,
  SECRET_PATTERNS,
  appError,
  isAppError,
  redactionMarker,
  type AppError,
  type ErrorCode,
} from '@ambrosio/kernel';
import type { ProblemDetails } from '@ambrosio/schemas';

export const APPROVAL_ERROR_SOURCE = 'approval' as const;

export const PROBLEM_STATUS: Record<ErrorCode, number> = {
  validation_failed: 400,
  not_found: 404,
  conflict: 409,
  approval_required: 409,
  approval_invalid: 403,
  approval_used: 409,
  forbidden: 403,
  stale: 409,
  precondition_failed: 412,
  external_failed: 502,
  timeout: 504,
  unavailable: 503,
  rate_limited: 429,
  invariant_violated: 500,
  unsupported: 415,
  cancelled: 409,
  budget_exceeded: 429,
  toggle_off: 403,
  schema_mismatch: 503,
  unknown_outcome: 502,
  base_revision_changed: 409,
  payload_hash_mismatch: 409,
  ground_truth_changed: 409,
  changeset_pending: 409,
  unsupported_in_none_mode: 422,
  workspace_mismatch: 403,
};

const ERROR_TITLES: Record<ErrorCode, string> = {
  validation_failed: 'Validation failed',
  not_found: 'Not found',
  conflict: 'Conflict',
  approval_required: 'Approval required',
  approval_invalid: 'Approval invalid',
  approval_used: 'Approval already used',
  forbidden: 'Forbidden',
  stale: 'Stale',
  precondition_failed: 'Precondition failed',
  external_failed: 'External request failed',
  timeout: 'Timeout',
  unavailable: 'Unavailable',
  rate_limited: 'Rate limited',
  invariant_violated: 'Internal error',
  unsupported: 'Unsupported media type',
  cancelled: 'Cancelled',
  budget_exceeded: 'Budget exceeded',
  toggle_off: 'Feature disabled',
  schema_mismatch: 'Schema mismatch',
  unknown_outcome: 'Unknown outcome',
  base_revision_changed: 'Base revision changed',
  payload_hash_mismatch: 'Payload hash mismatch',
  ground_truth_changed: 'Ground truth changed',
  changeset_pending: 'Changeset pending',
  unsupported_in_none_mode: 'Unsupported when no ticket provider is configured',
  workspace_mismatch: 'Workspace mismatch',
};

function problemType(code: ErrorCode): string {
  return `https://ambrosio.local/problems/${code}`;
}

/** Identifies the failed request occurrence; the same id is sent in the x-request-id header. */
export function problemInstance(requestId: string): string {
  return `urn:ambrosio:request:${requestId}`;
}

function isApprovalMarked(error: AppError): boolean {
  const source = error.details?.['source'];
  return source === APPROVAL_ERROR_SOURCE;
}

/** Marks gate errors that originated from approval consumption for HTTP remapping. */
export function markApprovalError(error: AppError): AppError {
  const details = { ...(error.details ?? {}), source: APPROVAL_ERROR_SOURCE };
  return appError(error.code, error.message, details, error.cause);
}

/** Redacts token-like substrings and sensitive keys from problem detail payloads. */
export function redactSensitive(value: unknown): unknown {
  if (typeof value === 'string') {
    let result = value;
    for (const pattern of SECRET_PATTERNS) {
      result = result.replace(pattern.regex, () => redactionMarker(pattern.label));
    }
    return result;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitive(entry));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const redacted: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(record)) {
      const lower = key.toLowerCase();
      if (
        lower.includes('authorization') ||
        lower.includes('cookie') ||
        lower === 'token' ||
        lower.endsWith('token')
      ) {
        redacted[key] = '[REDACTED]';
      } else {
        redacted[key] = redactSensitive(nested);
      }
    }
    return redacted;
  }
  return value;
}

function resolveStatusAndCode(error: AppError): {
  readonly status: number;
  readonly code: ErrorCode;
} {
  if (isApprovalMarked(error) && (error.code === 'stale' || error.code === 'approval_used')) {
    return { status: 403, code: 'approval_invalid' };
  }
  return { status: PROBLEM_STATUS[error.code], code: error.code };
}

/** Maps a kernel {@link AppError} to RFC 9457 problem details for a request. */
export function toProblem(error: AppError, requestId: string): ProblemDetails {
  const { status, code } = resolveStatusAndCode(error);
  const redactedDetails =
    error.details === undefined
      ? undefined
      : (redactSensitive(error.details) as Record<string, unknown>);
  return {
    type: problemType(code),
    title: ERROR_TITLES[code],
    status,
    detail: redactSensitive(error.message) as string,
    code,
    instance: problemInstance(requestId),
    ...(redactedDetails === undefined ? {} : { details: redactedDetails }),
  };
}

export function sendProblem(
  reply: FastifyReply,
  error: AppError,
  requestId: string,
  statusOverride?: number,
): void {
  const problem = toProblem(error, requestId);
  const status = statusOverride ?? problem.status;
  const body = statusOverride === undefined ? problem : { ...problem, status };
  void reply
    .code(status)
    .header('content-type', 'application/problem+json; charset=utf-8')
    .send(body);
}

function validationProblem(
  requestId: string,
  message: string,
  details?: Record<string, unknown>,
): ProblemDetails {
  return {
    type: problemType('validation_failed'),
    title: ERROR_TITLES.validation_failed,
    status: 400,
    detail: message,
    code: 'validation_failed',
    instance: problemInstance(requestId),
    ...(details === undefined
      ? {}
      : { details: redactSensitive(details) as Record<string, unknown> }),
  };
}

function mapValidationError(error: FastifyError, requestId: string): ProblemDetails {
  const validation = (error as FastifyError & { validation?: readonly unknown[] }).validation;
  const paths: string[] = [];
  if (Array.isArray(validation)) {
    for (const entry of validation) {
      if (entry !== null && typeof entry === 'object') {
        const instancePath = (entry as unknown as Record<string, unknown>)['instancePath'];
        if (typeof instancePath === 'string' && instancePath.length > 0) {
          paths.push(instancePath);
        }
      }
    }
  }
  const details =
    paths.length > 0 ? { paths: paths.map((path) => redactSensitive(path)) } : undefined;
  return validationProblem(requestId, error.message, details);
}

function requestIdOf(request: FastifyRequest): string {
  return (request as FastifyRequest & { requestId: string }).requestId;
}

/** Registers the global problem+json error handler. */
export function registerProblemHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const requestId = requestIdOf(request);
    if (error.validation !== undefined || error.code === 'FST_ERR_VALIDATION') {
      const problem = mapValidationError(error, requestId);
      void reply
        .code(400)
        .header('content-type', 'application/problem+json; charset=utf-8')
        .send(problem);
      return;
    }
    if (isAppError(error)) {
      sendProblem(reply, error, requestId);
      return;
    }
    if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      sendProblem(reply, appError('unsupported', 'Unsupported content type'), requestId);
      return;
    }
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      if (typeof error.code === 'string' && error.code.startsWith('FST_ERR_CTP_')) {
        sendProblem(
          reply,
          appError('validation_failed', 'Request body could not be read'),
          requestId,
        );
        return;
      }
      if (error.statusCode === 404) {
        sendProblem(reply, appError('not_found', 'Route not found'), requestId);
        return;
      }
      sendProblem(
        reply,
        appError('validation_failed', 'The request could not be processed'),
        requestId,
      );
      return;
    }
    const wrapped = appError('invariant_violated', 'An unexpected error occurred');
    sendProblem(reply, wrapped, requestId);
  });
}

/** Ensures every kernel error code has an HTTP status mapping (compile-time exhaustiveness). */
export function assertProblemStatusComplete(): void {
  for (const code of ERROR_CODES) {
    if (PROBLEM_STATUS[code] === undefined) {
      throw new Error(`missing problem status for ${code}`);
    }
  }
}

assertProblemStatusComplete();

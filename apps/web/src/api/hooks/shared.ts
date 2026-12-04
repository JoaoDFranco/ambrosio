// SPDX-License-Identifier: Apache-2.0
/** Helpers shared by every hook module: the workspace client and result unwrapping. */

import type { Result } from '@ambrosio/kernel';

import {
  useMutation,
  useQuery,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useMemo } from 'react';

import { createApiClient, type ApiClient } from '../client';
import { isApiError, type ApiError } from '../errors';
import { useWorkspaceSlug } from '../workspace';

/** Returns a client bound to the slug of the enclosing workspace provider, not the global active slug. */
export function useApiClient(): ApiClient {
  const workspaceSlug = useWorkspaceSlug();
  return useMemo(() => createApiClient({ workspaceSlug }), [workspaceSlug]);
}

/** Throws a programmer error when a required hook argument is missing. */
export function assertDefined<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

/** Returns the success value or throws an error that carries the {@link ApiError} fields. */
export function unwrap<T>(result: Result<T, ApiError>): T {
  if (!result.ok) {
    const thrown = new Error(result.error.title);
    throw Object.assign(thrown, result.error);
  }
  return result.value;
}

/** Typed query hook whose error channel is {@link ApiError}. */
export const useApiQuery = useQuery as <TData>(
  options: UseQueryOptions<TData, ApiError>,
) => UseQueryResult<TData, ApiError>;

/** Typed mutation hook whose error channel is {@link ApiError}. */
export const useApiMutation = useMutation as <TData, TVariables = void>(
  options: UseMutationOptions<TData, ApiError, TVariables>,
) => UseMutationResult<TData, ApiError, TVariables>;

/** Retries transient failures twice and never retries a client error. */
export function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

/** Casts a typed request to the plain record the client accepts as a JSON body. */
export function asBody(value: object): Readonly<Record<string, unknown>> {
  return value as Readonly<Record<string, unknown>>;
}

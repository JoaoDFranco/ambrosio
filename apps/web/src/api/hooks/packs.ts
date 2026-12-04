// SPDX-License-Identifier: Apache-2.0
/** TanStack Query hooks for the packs API module routes. */

import { clampLimit } from '@ambrosio/kernel';
import type {
  ActivatePackageRequest,
  ActivatePackageResponse,
  ImportPackageRequest,
  ImportPackageResponse,
  ImportPackRequest,
  ListPackagesQuery,
  PackageFlavourResponse,
  PackageListResponse,
  PutPackageFlavourRequest,
  ScanPackageResponse,
  LintPacksQuery,
  PackInstallResponse,
  PackLintResponse,
  PackParams,
  PacksResponse,
  PolicyBundleResponse,
  TrustPackRequest,
} from '@ambrosio/schemas';
import {
  ActivatePackageResponse as ActivatePackageResponseSchema,
  ImportPackageResponse as ImportPackageResponseSchema,
  PackageFlavourResponse as PackageFlavourResponseSchema,
  PackageListResponse as PackageListResponseSchema,
  ScanPackageResponse as ScanPackageResponseSchema,
  PackInstallResponse as PackInstallResponseSchema,
  PackLintResponse as PackLintResponseSchema,
  PacksResponse as PacksResponseSchema,
  PolicyBundleResponse as PolicyBundleResponseSchema,
} from '@ambrosio/schemas';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';

import { apiPath } from '../client';
import type { ApiError } from '../errors';
import { isApiError } from '../errors';
import { queryKeys } from '../query-keys';
import { assertDefined, unwrap, useApiClient } from './shared';

const MUTATION_RETRY = false as const;

const useApiQuery = useQuery as <TData>(
  options: UseQueryOptions<TData, ApiError>,
) => UseQueryResult<TData, ApiError>;

const useApiInfiniteQuery = useInfiniteQuery as <TData>(
  options: Parameters<typeof useInfiniteQuery<TData, ApiError>>[0],
) => UseInfiniteQueryResult<InfiniteData<TData>, ApiError>;

const useApiMutation = useMutation as <TData, TVariables = void>(
  options: UseMutationOptions<TData, ApiError, TVariables>,
) => UseMutationResult<TData, ApiError, TVariables>;

function queryRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 2;
}

export function usePacks(): UseQueryResult<PacksResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery<PacksResponse>({
    queryKey: queryKeys.packs.list(),
    queryFn: async () => {
      const result = await client.get<PacksResponse>('/packs', {
        schema: PacksResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export type ImportPackVariables = ImportPackRequest;

export function useImportPack(): UseMutationResult<
  PackInstallResponse,
  ApiError,
  ImportPackVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation<PackInstallResponse, ImportPackVariables>({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<PackInstallResponse>('/packs/import', {
        body: variables as unknown as Record<string, unknown>,
        schema: PackInstallResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.packs.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.platform.toggles() }),
      ]);
    },
  });
}

export type TrustPackVariables = PackParams & TrustPackRequest;

export function useTrustPack(): UseMutationResult<
  PackInstallResponse,
  ApiError,
  TrustPackVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation<PackInstallResponse, TrustPackVariables>({
    retry: MUTATION_RETRY,
    mutationFn: async ({ id, ...body }) => {
      const result = await client.post<PackInstallResponse>(apiPath('/packs/{id}/trust', { id }), {
        body: body as unknown as Record<string, unknown>,
        schema: PackInstallResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.packs.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.platform.toggles() }),
      ]);
    },
  });
}

export function usePackLint(params?: LintPacksQuery): UseQueryResult<PackLintResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery<PackLintResponse>({
    queryKey:
      params?.path === undefined
        ? queryKeys.packs.lint()
        : [...queryKeys.packs.lint(), { path: params.path }],
    queryFn: async () => {
      const result = await client.get<PackLintResponse>('/packs/lint', {
        query: params,
        schema: PackLintResponseSchema,
      });
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

export function usePolicyBundle(
  key: string | undefined,
): UseQueryResult<PolicyBundleResponse, ApiError> {
  const client = useApiClient();
  return useApiQuery<PolicyBundleResponse>({
    queryKey:
      key === undefined ? ['packs', 'policyBundle', 'disabled'] : queryKeys.packs.policyBundle(key),
    enabled: key !== undefined,
    queryFn: async () => {
      const result = await client.get<PolicyBundleResponse>(
        apiPath('/policies/bundles/{key}', { key: assertDefined(key, 'key') }),
        { schema: PolicyBundleResponseSchema },
      );
      return unwrap(result);
    },
    retry: queryRetry,
  });
}

/** Lists catalogue packages with their category, quarantine status and scan outcome. */
export function usePackages(
  params?: Omit<ListPackagesQuery, 'cursor'>,
): UseInfiniteQueryResult<InfiniteData<PackageListResponse>, ApiError> {
  const client = useApiClient();
  const limit = clampLimit(params?.limit);
  return useApiInfiniteQuery<PackageListResponse>({
    queryKey: queryKeys.packs.packages({ ...params, limit }),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const result = await client.get<PackageListResponse>('/packages', {
        query: { ...params, limit, cursor: pageParam as string | undefined },
        schema: PackageListResponseSchema,
      });
      return unwrap(result);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: queryRetry,
  });
}

/** Stages a package in quarantine; a git source must carry the pinned commit. */
export function useImportPackage(): UseMutationResult<
  ImportPackageResponse,
  ApiError,
  ImportPackageRequest
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation<ImportPackageResponse, ImportPackageRequest>({
    retry: MUTATION_RETRY,
    mutationFn: async (variables) => {
      const result = await client.post<ImportPackageResponse>('/packages/import', {
        body: variables as unknown as Record<string, unknown>,
        schema: ImportPackageResponseSchema,
      });
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.packs.packages() });
    },
  });
}

export function useScanPackage(): UseMutationResult<
  ScanPackageResponse,
  ApiError,
  { readonly key: string }
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation<ScanPackageResponse, { readonly key: string }>({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key }) => {
      const result = await client.post<ScanPackageResponse>(
        apiPath('/packages/{key}/scan', { key }),
        { body: {}, schema: ScanPackageResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.packs.packages() });
    },
  });
}

export type ActivatePackageVariables = {
  readonly key: string;
  readonly approvalId: string;
} & Pick<ActivatePackageRequest, 'version'>;

/** Activates a verified package version with the approval token bound to that version. */
export function useActivatePackage(): UseMutationResult<
  ActivatePackageResponse,
  ApiError,
  ActivatePackageVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation<ActivatePackageResponse, ActivatePackageVariables>({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, approvalId, version }) => {
      const result = await client.post<ActivatePackageResponse>(
        apiPath('/packages/{key}/activate', { key }),
        { body: { version }, approvalId, schema: ActivatePackageResponseSchema },
      );
      return unwrap(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.packs.packages() });
    },
  });
}

export type PutPackageFlavourVariables = { readonly key: string } & {
  readonly overlay: PutPackageFlavourRequest;
};

/** Saves the flavour overlay only; the package files never change. */
export function usePutPackageFlavour(): UseMutationResult<
  PackageFlavourResponse,
  ApiError,
  PutPackageFlavourVariables
> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useApiMutation<PackageFlavourResponse, PutPackageFlavourVariables>({
    retry: MUTATION_RETRY,
    mutationFn: async ({ key, overlay }) => {
      const result = await client.put<PackageFlavourResponse>(
        apiPath('/packages/{key}/flavour', { key }),
        {
          body: overlay as unknown as Record<string, unknown>,
          schema: PackageFlavourResponseSchema,
        },
      );
      return unwrap(result);
    },
    onSuccess: async (_data, { key }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints.agent(key) });
    },
  });
}

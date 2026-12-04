// SPDX-License-Identifier: Apache-2.0
// Outbound ports for workspace packs, installs, settings and policy compilation inputs.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import type { Layer, PolicyRule } from '@ambrosio/schemas';

import type { LockedPrincipleSelection, PolicyBundleDef } from '@ambrosio/domain-packs';

/** Raw workspace pack as read from disk or storage before manifest validation. */
export type WorkspacePackLoad = {
  readonly layer: Layer;
  readonly manifestRaw: unknown;
  /** Parsed overlay files keyed by relative path; merged into the layer configuration. */
  readonly files: readonly { readonly path: string; readonly data: unknown }[];
  readonly declaredContentHash: string;
  readonly source: string;
  readonly trusted: boolean;
};

export interface PackSource {
  loadWorkspacePacks(ctx: UseCaseContext): Promise<Result<readonly WorkspacePackLoad[], AppError>>;
}

export type PackInstallRow = {
  readonly packId: string;
  readonly version: string;
  readonly source: string;
  readonly contentHash: string;
  readonly trusted: boolean;
  readonly installedAt: Date;
  readonly trustedAt: Date | null;
  readonly trustedBy: string | null;
};

export type PackInstallInsert = {
  readonly packId: string;
  readonly version: string;
  readonly source: string;
  readonly declaredHash: string;
  readonly computedHash: string;
};

export interface PackInstallRepository {
  findByPackAndVersion(
    workspaceId: string,
    packId: string,
    version: string,
  ): Promise<Result<PackInstallRow | null, AppError>>;
  insert(workspaceId: string, row: PackInstallInsert): Promise<Result<void, AppError>>;
  setTrusted(
    workspaceId: string,
    packId: string,
    version: string,
    contentHash: string,
    trustedBy: string,
    trustedAt: Date,
  ): Promise<Result<void, AppError>>;
}

export type SettingRow = {
  readonly key: string;
  readonly value: unknown;
  readonly setByLayer: Layer;
};

export interface SettingRepository {
  listForWorkspace(workspaceId: string): Promise<Result<readonly SettingRow[], AppError>>;
  upsertPersonal(workspaceId: string, key: string, value: unknown): Promise<Result<void, AppError>>;
}

/** Ports required by pack and toggle application services. */
export type PacksPorts = {
  readonly packs: PackSource;
  readonly installs: PackInstallRepository;
  readonly settings: SettingRepository;
  readonly coreVersion: string;
};

export type PolicyCompilationContext = {
  readonly rules: readonly PolicyRule[];
  readonly bundleDefs: Readonly<Record<string, PolicyBundleDef>>;
  readonly brainlifts?: readonly string[];
  readonly conventions?: readonly string[];
  readonly lockedPrinciples?: LockedPrincipleSelection;
};

export interface PolicySource {
  loadCompilationContext(ctx: UseCaseContext): Promise<Result<PolicyCompilationContext, AppError>>;
  repoPolicyBundles(
    ctx: UseCaseContext,
    repo: string,
  ): Promise<Result<readonly string[], AppError>>;
  flavourPolicyBundles(
    ctx: UseCaseContext,
    flavourKey: string,
  ): Promise<Result<readonly string[], AppError>>;
}

/** Ports required by the policy bundle service. */
export type PolicyPorts = {
  readonly policies: PolicySource;
};

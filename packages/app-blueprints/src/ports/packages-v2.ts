// SPDX-License-Identifier: Apache-2.0
// Outbound ports for the v2 package catalogue: package rows, flavour overlays, bundle files and
// the install script runner.

import type { Tx } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { PackageCategory, PackageFlavourOverlay, PackageManifestV2 } from '@ambrosio/schemas';

export type PackageQuarantineStatus = 'quarantined' | 'scanning' | 'blocked' | 'verified';

export type PackageRow = {
  readonly id: string;
  readonly key: string;
  readonly version: string;
  readonly manifest: PackageManifestV2;
  readonly quarantineStatus: PackageQuarantineStatus;
  readonly installScriptSha256: string | null;
  readonly activated: boolean;
  readonly source: 'core' | 'import' | 'clone';
};

export type PackageFilter = {
  readonly category?: PackageCategory;
  readonly featureTag?: string;
  readonly repoTag?: string;
  readonly quarantineStatus?: PackageQuarantineStatus;
  readonly text?: string;
};

export interface PackageRepository {
  upsert(tx: Tx, row: PackageRow): Promise<Result<void>>;
  /** Returns the newest version when `version` is omitted. */
  get(tx: Tx, key: string, version?: string): Promise<Result<PackageRow | null>>;
  list(tx: Tx, filter: PackageFilter): Promise<Result<readonly PackageRow[]>>;
  setStatus(tx: Tx, id: string, status: PackageRow['quarantineStatus']): Promise<Result<void>>;
  setActivated(tx: Tx, id: string, activated: boolean): Promise<Result<void>>;
}

export interface FlavourRepository {
  put(tx: Tx, row: { packageKey: string; overlay: PackageFlavourOverlay }): Promise<Result<void>>;
  get(tx: Tx, packageKey: string): Promise<Result<PackageFlavourOverlay | null>>;
}

/** The zip-slip guard lives in the adapter. */
export interface PackageBundleIo {
  read(input: { path: string }): Promise<Result<readonly unknown[]>>;
  write(input: {
    manifests: readonly PackageManifestV2[];
    out: string;
  }): Promise<Result<{ sha256: string }>>;
}

/** Runs the script in a sandbox without network access. */
export interface InstallScriptRunner {
  run(input: { packageKey: string; scriptSha256: string }): Promise<Result<{ exitCode: number }>>;
}

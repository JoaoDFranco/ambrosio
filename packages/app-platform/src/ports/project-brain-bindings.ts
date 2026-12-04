// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for mounted brains and the brains bound to each project.

import type { Tx } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type {
  Classification,
  FederatedBrainMount,
  RoutedProjectBrainBinding,
  TeamRoutingMode,
} from '@ambrosio/schemas';

export type BrainMountRepository = {
  list(tx: Tx): Promise<Result<readonly FederatedBrainMount[]>>;
  insert(tx: Tx, mount: FederatedBrainMount): Promise<Result<void>>;
  remove(tx: Tx, brainId: string): Promise<Result<void>>;
};

export type ProjectRoutingRow = {
  readonly id: string;
  readonly slug: string;
  readonly teamRoutingMode: TeamRoutingMode;
  readonly classificationCeiling: Classification;
};

export type ProjectBrainBindingRepository = {
  getProject(tx: Tx, projectId: string): Promise<Result<ProjectRoutingRow | null>>;
  list(tx: Tx, projectId: string): Promise<Result<readonly RoutedProjectBrainBinding[]>>;
  /** Replaces every binding of the project and stores its routing mode in one step. */
  replace(
    tx: Tx,
    projectId: string,
    mode: TeamRoutingMode,
    bindings: readonly RoutedProjectBrainBinding[],
  ): Promise<Result<void>>;
  /** How many projects bind the brain. */
  countBindingsForBrain(tx: Tx, brainId: string): Promise<Result<number>>;
};

export type ProjectPackageScopes = {
  /** True when the project mounts an external sidecar package whose ingest is more than lessons only. */
  mountsIngestingSidecar(tx: Tx, projectId: string): Promise<Result<boolean>>;
};

// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the mounted brain and project binding ports.

import type { Tx } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import type {
  FederatedBrainMount,
  RoutedProjectBrainBinding,
  TeamRoutingMode,
} from '@ambrosio/schemas';

import type {
  BrainMountRepository,
  ProjectBrainBindingRepository,
  ProjectPackageScopes,
  ProjectRoutingRow,
} from '../ports/project-brain-bindings';

export class InMemoryBrainMounts implements BrainMountRepository {
  readonly rows: FederatedBrainMount[];

  constructor(rows: readonly FederatedBrainMount[] = []) {
    this.rows = [...rows];
  }

  list(tx: Tx): Promise<Result<readonly FederatedBrainMount[]>> {
    void tx;
    return Promise.resolve(ok([...this.rows]));
  }

  insert(tx: Tx, mount: FederatedBrainMount): Promise<Result<void>> {
    void tx;
    this.rows.push(mount);
    return Promise.resolve(ok(undefined));
  }

  remove(tx: Tx, brainId: string): Promise<Result<void>> {
    void tx;
    const index = this.rows.findIndex((row) => row.brainId === brainId);
    if (index >= 0) {
      this.rows.splice(index, 1);
    }
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryProjectBindings implements ProjectBrainBindingRepository {
  readonly projects = new Map<string, ProjectRoutingRow>();
  readonly bindings = new Map<string, readonly RoutedProjectBrainBinding[]>();
  writes = 0;

  seedProject(row: ProjectRoutingRow): void {
    this.projects.set(row.id, row);
  }

  getProject(tx: Tx, projectId: string): Promise<Result<ProjectRoutingRow | null>> {
    void tx;
    return Promise.resolve(ok(this.projects.get(projectId) ?? null));
  }

  list(tx: Tx, projectId: string): Promise<Result<readonly RoutedProjectBrainBinding[]>> {
    void tx;
    return Promise.resolve(ok(this.bindings.get(projectId) ?? []));
  }

  replace(
    tx: Tx,
    projectId: string,
    mode: TeamRoutingMode,
    bindings: readonly RoutedProjectBrainBinding[],
  ): Promise<Result<void>> {
    void tx;
    this.writes += 1;
    const row = this.projects.get(projectId);
    if (row !== undefined) {
      this.projects.set(projectId, { ...row, teamRoutingMode: mode });
    }
    this.bindings.set(projectId, [...bindings]);
    return Promise.resolve(ok(undefined));
  }

  countBindingsForBrain(tx: Tx, brainId: string): Promise<Result<number>> {
    void tx;
    let count = 0;
    for (const list of this.bindings.values()) {
      if (list.some((binding) => binding.brainId === brainId)) {
        count += 1;
      }
    }
    return Promise.resolve(ok(count));
  }
}

export class StaticPackageScopes implements ProjectPackageScopes {
  sidecar = false;

  mountsIngestingSidecar(tx: Tx, projectId: string): Promise<Result<boolean>> {
    void tx;
    void projectId;
    return Promise.resolve(ok(this.sidecar));
  }
}

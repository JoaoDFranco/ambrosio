// SPDX-License-Identifier: Apache-2.0
// Mounted brains, project bindings and the immutable per-project brain routing envelope.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  assertWithinEnvelope,
  compileProjectBrainRoutingEnvelope,
} from '@ambrosio/domain-platform';
import { appError, err, ok, toIso, type Result } from '@ambrosio/kernel';
import {
  FederatedBrainMountSchema,
  RoutedProjectBrainBindingSchema,
  validate,
  type BrainScopeValue,
  type FederatedBrainMount,
  type RoutedProjectBrainBinding,
  type RoutedProjectBrainEnvelope,
  type TeamRoutingMode,
} from '@ambrosio/schemas';

import type {
  BrainMountRepository,
  ProjectBrainBindingRepository,
  ProjectPackageScopes,
  ProjectRoutingRow,
} from './ports/project-brain-bindings';
import { runOrRollback } from './tx-abort';

export type ProjectBrainBindingPorts = {
  readonly mounts: BrainMountRepository;
  readonly bindings: ProjectBrainBindingRepository;
  readonly packages: ProjectPackageScopes;
};

export type MountRequest = Omit<FederatedBrainMount, 'mountedAt'>;

export type EnvelopeRequest = {
  readonly readScopes?: readonly BrainScopeValue[];
  readonly writeTargets?: readonly BrainScopeValue[];
};

function isCompany(brainId: string): boolean {
  return brainId.startsWith('company:');
}

export class ProjectBrainBindingService {
  private readonly deps: AppDeps;
  private readonly ports: ProjectBrainBindingPorts;

  constructor(deps: AppDeps, ports: ProjectBrainBindingPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async mount(ctx: UseCaseContext, request: MountRequest): Promise<Result<FederatedBrainMount>> {
    void ctx;
    const mount: FederatedBrainMount = { ...request, mountedAt: toIso(this.deps.clock.now()) };
    const valid = validate(FederatedBrainMountSchema, mount);
    if (!valid.ok) {
      return valid;
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const existing = await this.ports.mounts.list(tx);
      if (!existing.ok) {
        return existing;
      }
      if (existing.value.some((row) => row.brainId === mount.brainId)) {
        return err(
          appError('conflict', 'brain is already mounted', {
            code: 'brain_already_mounted',
            brainId: mount.brainId,
          }),
        );
      }
      if (mount.brainId === 'personal' && mount.accessMode !== 'read_write') {
        return err(
          appError('validation_failed', 'the personal brain is always writable', {
            code: 'personal_mount_read_write',
          }),
        );
      }
      if (isCompany(mount.brainId) && existing.value.some((row) => isCompany(row.brainId))) {
        return err(
          appError('conflict', 'only one company brain can be mounted', {
            code: 'company_brain_limit',
          }),
        );
      }
      const written = await this.ports.mounts.insert(tx, mount);
      if (!written.ok) {
        return written;
      }
      return ok(mount);
    });
  }

  async unmount(ctx: UseCaseContext, brainId: string): Promise<Result<void>> {
    void ctx;
    if (brainId === 'personal') {
      return err(
        appError('forbidden', 'the personal brain cannot be unmounted', {
          code: 'personal_mount_required',
        }),
      );
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const existing = await this.ports.mounts.list(tx);
      if (!existing.ok) {
        return existing;
      }
      if (!existing.value.some((row) => row.brainId === brainId)) {
        return err(appError('not_found', 'brain is not mounted', { brainId }));
      }
      const bound = await this.ports.bindings.countBindingsForBrain(tx, brainId);
      if (!bound.ok) {
        return bound;
      }
      if (bound.value > 0) {
        return err(
          appError('conflict', 'brain is still bound to a project', {
            code: 'brain_still_bound',
            brainId,
            projects: bound.value,
          }),
        );
      }
      return this.ports.mounts.remove(tx, brainId);
    });
  }

  async bind(
    ctx: UseCaseContext,
    projectId: string,
    mode: TeamRoutingMode,
    bindings: readonly RoutedProjectBrainBinding[],
  ): Promise<Result<RoutedProjectBrainEnvelope>> {
    void ctx;
    for (const binding of bindings) {
      const valid = validate(RoutedProjectBrainBindingSchema, binding);
      if (!valid.ok) {
        return valid;
      }
      if (binding.projectId !== projectId) {
        return err(
          appError('validation_failed', 'binding belongs to another project', {
            code: 'binding_project_mismatch',
            projectId: binding.projectId,
          }),
        );
      }
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const project = await this.requireProject(tx, projectId);
      if (!project.ok) {
        return project;
      }
      const compiled = await this.compile(tx, project.value, mode, bindings);
      if (!compiled.ok) {
        return compiled;
      }
      const saved = await this.ports.bindings.replace(tx, projectId, mode, bindings);
      if (!saved.ok) {
        return saved;
      }
      return compiled;
    });
  }

  /** Reads the stored state and compiles the envelope; arguments from tools never feed it. */
  async compileEnvelope(
    ctx: UseCaseContext,
    projectId: string,
  ): Promise<Result<RoutedProjectBrainEnvelope>> {
    void ctx;
    return this.deps.uow.read(async (tx) => {
      const project = await this.requireProject(tx, projectId);
      if (!project.ok) {
        return project;
      }
      const stored = await this.ports.bindings.list(tx, projectId);
      if (!stored.ok) {
        return stored;
      }
      return this.compile(tx, project.value, project.value.teamRoutingMode, stored.value);
    });
  }

  /** Runs before any storage write; a scope outside the envelope is refused. */
  assertWithinEnvelope(
    envelope: RoutedProjectBrainEnvelope,
    request: EnvelopeRequest,
  ): Result<void> {
    const checked = assertWithinEnvelope(envelope, request);
    if (checked.ok) {
      return checked;
    }
    return err(
      appError('forbidden', 'target outside the project brain routing envelope', {
        code: 'envelope_scope_violation',
        ...(checked.error.details ?? {}),
      }),
    );
  }

  private async requireProject(tx: Tx, projectId: string): Promise<Result<ProjectRoutingRow>> {
    const project = await this.ports.bindings.getProject(tx, projectId);
    if (!project.ok) {
      return project;
    }
    if (project.value === null) {
      return err(appError('not_found', 'project not found', { projectId }));
    }
    return ok(project.value);
  }

  private async compile(
    tx: Tx,
    project: ProjectRoutingRow,
    mode: TeamRoutingMode,
    bindings: readonly RoutedProjectBrainBinding[],
  ): Promise<Result<RoutedProjectBrainEnvelope>> {
    const mounts = await this.ports.mounts.list(tx);
    if (!mounts.ok) {
      return mounts;
    }
    const sidecar = await this.ports.packages.mountsIngestingSidecar(tx, project.id);
    if (!sidecar.ok) {
      return sidecar;
    }
    return compileProjectBrainRoutingEnvelope({
      project: {
        id: project.id,
        slug: project.slug,
        teamRoutingMode: mode,
        classificationCeiling: project.classificationCeiling,
        usesExternalSidecarPackage: sidecar.value,
      },
      mounts: mounts.value,
      bindings,
    });
  }
}

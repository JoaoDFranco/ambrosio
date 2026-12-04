// SPDX-License-Identifier: Apache-2.0
// Compiles the immutable per-project brain routing envelope and routes write targets.

import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import type {
  BrainScopeValue,
  Classification,
  FederatedBrainMount,
  RoutedProjectBrainBinding,
  RoutedProjectBrainEnvelope,
  RoutingTarget,
  TeamRoutingMode,
} from '@ambrosio/schemas';

import { isAtMost } from './classification';

/** Default chosen: eight bound teams keeps review cards readable. */
export const MAX_MULTI_TEAM_TARGETS = 8;

export interface EnvelopeInput {
  readonly project: {
    readonly id: string;
    readonly slug: string;
    readonly teamRoutingMode: TeamRoutingMode;
    readonly classificationCeiling: Classification;
    readonly usesExternalSidecarPackage: boolean;
  };
  readonly mounts: readonly FederatedBrainMount[];
  readonly bindings: readonly RoutedProjectBrainBinding[];
}

export interface RoutedWriteTargets {
  readonly personal: boolean;
  readonly teams: readonly BrainScopeValue[];
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

function isWriteRole(role: RoutedProjectBrainBinding['bindingRole']): boolean {
  return role === 'write_team' || role === 'shared_fanout';
}

function writeCountAllowed(mode: TeamRoutingMode, count: number): boolean {
  switch (mode) {
    case 'personal_only':
    case 'sidecar_isolated':
      return count === 0;
    case 'single_team':
      return count === 1;
    case 'multi_team':
      return count >= 2 && count <= MAX_MULTI_TEAM_TARGETS;
  }
}

/** Builds the frozen envelope; every rule violation fails closed. */
export function compileProjectBrainRoutingEnvelope(
  input: EnvelopeInput,
): Result<RoutedProjectBrainEnvelope> {
  const { project } = input;
  if (project.usesExternalSidecarPackage && project.teamRoutingMode !== 'sidecar_isolated') {
    return err(
      appError('precondition_failed', 'external sidecar packages require sidecar isolation', {
        reason: 'sidecar_requires_isolation',
      }),
    );
  }
  const mounts = new Map(input.mounts.map((mount) => [mount.brainId, mount] as const));
  const seen = new Set<string>();
  for (const binding of input.bindings) {
    if (binding.projectId !== project.id) {
      return err(
        appError('validation_failed', 'binding belongs to another project', {
          reason: 'binding_project_mismatch',
          brainId: binding.brainId,
        }),
      );
    }
    if (binding.brainId === 'personal') {
      return err(
        appError('validation_failed', 'the personal brain is implicit and cannot be bound', {
          reason: 'personal_not_bindable',
        }),
      );
    }
    if (seen.has(binding.brainId)) {
      return err(
        appError('validation_failed', 'brain is bound more than once', {
          reason: 'duplicate_binding',
          brainId: binding.brainId,
        }),
      );
    }
    seen.add(binding.brainId);
    const mount = mounts.get(binding.brainId);
    if (mount === undefined) {
      return err(
        appError('precondition_failed', 'bound brain is not mounted', {
          reason: 'brain_not_mounted',
          brainId: binding.brainId,
        }),
      );
    }
    if (mount.accessMode === 'read_only_archive' && isWriteRole(binding.bindingRole)) {
      return err(
        appError('forbidden', 'an archive brain cannot receive writes', {
          reason: 'archive_not_writable',
          brainId: binding.brainId,
        }),
      );
    }
  }
  const ordered = [...input.bindings].sort(
    (a, b) => a.bindingOrder - b.bindingOrder || compareText(a.brainId, b.brainId),
  );
  const writeBindings = ordered.filter((binding) => isWriteRole(binding.bindingRole));
  if (!writeCountAllowed(project.teamRoutingMode, writeBindings.length)) {
    return err(
      appError('precondition_failed', 'write binding count does not fit the routing mode', {
        reason: 'binding_count_mismatch',
        mode: project.teamRoutingMode,
        writeBindings: writeBindings.length,
      }),
    );
  }
  let ceiling = project.classificationCeiling;
  for (const binding of ordered) {
    const mountCeiling = mounts.get(binding.brainId)?.classificationCeiling;
    if (mountCeiling !== undefined && !isAtMost(ceiling, mountCeiling)) {
      ceiling = mountCeiling;
    }
  }
  const isolated = project.teamRoutingMode === 'sidecar_isolated';
  const targets: RoutingTarget[] = isolated
    ? []
    : writeBindings.map((binding) => ({
        brainId: binding.brainId,
        bindingRole: binding.bindingRole,
        repoFilter: [...binding.scopeFilter.repoFilter],
        pathGlobs: [...binding.scopeFilter.pathGlobs],
        domainPrefixes: [...binding.scopeFilter.domainPrefixes],
        catalogFilter: [...binding.scopeFilter.catalogFilter],
      }));
  const allowedReadScopes: BrainScopeValue[] = ['personal', ...ordered.map((b) => b.brainId)];
  const readOnlyArchiveScopes = ordered
    .filter((binding) => mounts.get(binding.brainId)?.accessMode === 'read_only_archive')
    .map((binding) => binding.brainId);
  const body = {
    projectId: project.id,
    projectSlug: project.slug,
    teamRoutingMode: project.teamRoutingMode,
    allowedReadScopes,
    readOnlyArchiveScopes,
    personalWriteEnabled: !isolated,
    targetTeamBrains: targets,
    classificationCeiling: ceiling,
    sidecarAirgap: isolated,
  };
  return ok(deepFreeze({ ...body, envelopeHash: hashPayload(body) }));
}

function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index);
    if (char === '*') {
      if (glob.charAt(index + 1) === '*') {
        if (glob.charAt(index + 2) === '/') {
          source += '(?:.*/)?';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

function targetMatches(
  target: RoutingTarget,
  artifact: { readonly repoSlug?: string; readonly path?: string; readonly domainKey?: string },
): boolean {
  const { repoSlug, path, domainKey } = artifact;
  if (repoSlug !== undefined && target.repoFilter.includes(repoSlug)) {
    return true;
  }
  if (path !== undefined && target.pathGlobs.some((glob) => globToRegExp(glob).test(path))) {
    return true;
  }
  return (
    domainKey !== undefined && target.domainPrefixes.some((prefix) => domainKey.startsWith(prefix))
  );
}

/** Chooses the personal and team brains an artifact may be written to. */
export function routeWriteTargets(
  envelope: RoutedProjectBrainEnvelope,
  artifact: {
    readonly repoSlug?: string;
    readonly path?: string;
    readonly domainKey?: string;
    readonly sharedContract: boolean;
  },
): RoutedWriteTargets {
  const teams = new Set<BrainScopeValue>();
  switch (envelope.teamRoutingMode) {
    case 'single_team':
      for (const target of envelope.targetTeamBrains) {
        teams.add(target.brainId);
      }
      break;
    case 'multi_team':
      for (const target of envelope.targetTeamBrains) {
        if (
          targetMatches(target, artifact) ||
          (artifact.sharedContract && target.bindingRole === 'shared_fanout')
        ) {
          teams.add(target.brainId);
        }
      }
      break;
    case 'personal_only':
    case 'sidecar_isolated':
      break;
  }
  return { personal: envelope.personalWriteEnabled, teams: [...teams].sort(compareText) };
}

/** Rejects any read or write outside the envelope. */
export function assertWithinEnvelope(
  envelope: RoutedProjectBrainEnvelope,
  request: {
    readonly readScopes?: readonly BrainScopeValue[];
    readonly writeTargets?: readonly BrainScopeValue[];
  },
): Result<void> {
  const violation = (scope: string): Result<void> =>
    err(
      appError('forbidden', 'scope is outside the project routing envelope', {
        reason: 'envelope_scope_violation',
        scope,
      }),
    );
  for (const scope of request.readScopes ?? []) {
    if (!envelope.allowedReadScopes.includes(scope)) {
      return violation(scope);
    }
  }
  const writable: ReadonlySet<string> = new Set(envelope.targetTeamBrains.map((t) => t.brainId));
  for (const scope of request.writeTargets ?? []) {
    const allowed = scope === 'personal' ? envelope.personalWriteEnabled : writable.has(scope);
    if (!allowed) {
      return violation(scope);
    }
  }
  return ok(undefined);
}

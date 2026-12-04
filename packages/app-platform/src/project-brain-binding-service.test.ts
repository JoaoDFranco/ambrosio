// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { routeWriteTargets } from '@ambrosio/domain-platform';
import { toIso } from '@ambrosio/kernel';
import type {
  FederatedBrainMount,
  RoutedProjectBrainBinding,
  RoutedProjectBrainEnvelope,
} from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { ProjectBrainBindingService } from './project-brain-binding-service';
import {
  InMemoryBrainMounts,
  InMemoryProjectBindings,
  StaticPackageScopes,
} from './testing/brain-binding-fakes';

const ctx: UseCaseContext = {
  actor: 'user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const AT = toIso(new Date('2026-02-01T09:00:00.000Z'));

function mount(
  brainId: string,
  accessMode: FederatedBrainMount['accessMode'] = 'read_write',
  classificationCeiling: FederatedBrainMount['classificationCeiling'] = 'internal',
): FederatedBrainMount {
  return { brainId, accessMode, classificationCeiling, mountedAt: AT };
}

function binding(
  brainId: string,
  bindingRole: RoutedProjectBrainBinding['bindingRole'],
  order: number,
  scope: Partial<RoutedProjectBrainBinding['scopeFilter']> = {},
): RoutedProjectBrainBinding {
  return {
    projectId: 'project-1',
    brainId,
    bindingRole,
    bindingOrder: order,
    scopeFilter: { repoFilter: [], pathGlobs: [], domainPrefixes: [], catalogFilter: [], ...scope },
  };
}

function setup() {
  const mounts = new InMemoryBrainMounts([
    mount('personal'),
    mount('team:alpha'),
    mount('team:beta'),
    mount('team:archive', 'read_only_archive'),
  ]);
  const bindings = new InMemoryProjectBindings();
  bindings.seedProject({
    id: 'project-1',
    slug: 'checkout',
    teamRoutingMode: 'personal_only',
    classificationCeiling: 'confidential',
  });
  const packages = new StaticPackageScopes();
  const uow = new InMemoryUnitOfWork();
  const clock = { now: () => new Date('2026-02-01T09:00:00.000Z') };
  const deps: AppDeps = {
    clock,
    ids: { next: () => 'id-1' },
    uow,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const service = new ProjectBrainBindingService(deps, { mounts, bindings, packages });
  return { service, mounts, bindings, packages, uow };
}

function unwrap(
  result: { ok: true; value: RoutedProjectBrainEnvelope } | { ok: false },
): RoutedProjectBrainEnvelope {
  if (!result.ok) {
    throw new Error('expected an envelope');
  }
  return result.value;
}

describe('mounting brains', () => {
  it('mounts a team brain and stamps the mount time from the clock', async () => {
    const { service, mounts } = setup();
    const result = await service.mount(ctx, {
      brainId: 'team:gamma',
      accessMode: 'read_write',
      classificationCeiling: 'internal',
    });
    expect(result.ok && result.value.mountedAt).toBe(AT);
    expect(mounts.rows.map((row) => row.brainId)).toContain('team:gamma');
  });

  it('allows at most one company brain', async () => {
    const { service } = setup();
    const request = { accessMode: 'read_write', classificationCeiling: 'internal' } as const;
    expect((await service.mount(ctx, { brainId: 'company:acme', ...request })).ok).toBe(true);
    const second = await service.mount(ctx, { brainId: 'company:other', ...request });
    expect(!second.ok && second.error.details?.['code']).toBe('company_brain_limit');
  });

  it('accepts a read-only archive and refuses a duplicate mount or an invalid brain id', async () => {
    const { service } = setup();
    const archive = await service.mount(ctx, {
      brainId: 'team:old',
      accessMode: 'read_only_archive',
      classificationCeiling: 'internal',
    });
    expect(archive.ok).toBe(true);
    const duplicate = await service.mount(ctx, {
      brainId: 'team:alpha',
      accessMode: 'read_write',
      classificationCeiling: 'internal',
    });
    expect(!duplicate.ok && duplicate.error.code).toBe('conflict');
    const invalid = await service.mount(ctx, {
      brainId: 'Team Alpha',
      accessMode: 'read_write',
      classificationCeiling: 'internal',
    });
    expect(!invalid.ok && invalid.error.code).toBe('validation_failed');
  });

  it('never removes the personal mount', async () => {
    const { service, mounts } = setup();
    const result = await service.unmount(ctx, 'personal');
    expect(!result.ok && result.error.details?.['code']).toBe('personal_mount_required');
    expect(mounts.rows.map((row) => row.brainId)).toContain('personal');
  });

  it('unmounts an unbound brain and refuses one that a project still binds', async () => {
    const { service, mounts } = setup();
    await service.bind(ctx, 'project-1', 'single_team', [binding('team:alpha', 'write_team', 0)]);
    const bound = await service.unmount(ctx, 'team:alpha');
    expect(!bound.ok && bound.error.details?.['code']).toBe('brain_still_bound');
    expect((await service.unmount(ctx, 'team:beta')).ok).toBe(true);
    expect(mounts.rows.map((row) => row.brainId)).not.toContain('team:beta');
    const missing = await service.unmount(ctx, 'team:beta');
    expect(!missing.ok && missing.error.code).toBe('not_found');
  });
});

describe('binding and envelope compilation', () => {
  it('compiles a personal-only envelope with no team targets', async () => {
    const { service } = setup();
    const envelope = unwrap(await service.bind(ctx, 'project-1', 'personal_only', []));
    expect(envelope.allowedReadScopes).toEqual(['personal']);
    expect(envelope.targetTeamBrains).toEqual([]);
    expect(envelope.personalWriteEnabled).toBe(true);
  });

  it('rejects a binding that belongs to another project', async () => {
    const { service } = setup();
    const result = await service.bind(ctx, 'project-1', 'single_team', [
      { ...binding('team:alpha', 'write_team', 0), projectId: 'project-2' },
    ]);
    expect(!result.ok && result.error.details?.['code']).toBe('binding_project_mismatch');
  });

  it('compiles a single-team envelope with one write target and read access', async () => {
    const { service } = setup();
    const envelope = unwrap(
      await service.bind(ctx, 'project-1', 'single_team', [binding('team:alpha', 'write_team', 0)]),
    );
    expect(envelope.targetTeamBrains.map((target) => target.brainId)).toEqual(['team:alpha']);
    expect(envelope.allowedReadScopes).toEqual(['personal', 'team:alpha']);
  });

  it('routes multi-team writes by scope filter and fans shared contracts out', async () => {
    const { service } = setup();
    const envelope = unwrap(
      await service.bind(ctx, 'project-1', 'multi_team', [
        binding('team:alpha', 'write_team', 0, { repoFilter: ['api'] }),
        binding('team:beta', 'shared_fanout', 1),
      ]),
    );
    expect(envelope.targetTeamBrains.map((target) => [target.brainId, target.bindingRole])).toEqual(
      [
        ['team:alpha', 'write_team'],
        ['team:beta', 'shared_fanout'],
      ],
    );
    expect(routeWriteTargets(envelope, { repoSlug: 'api', sharedContract: false }).teams).toEqual([
      'team:alpha',
    ]);
    expect(routeWriteTargets(envelope, { repoSlug: 'web', sharedContract: true }).teams).toEqual([
      'team:beta',
    ]);
    expect(routeWriteTargets(envelope, { repoSlug: 'web', sharedContract: false }).teams).toEqual(
      [],
    );
  });

  it('keeps a sidecar-isolated project at zero write targets and no personal writes', async () => {
    const { service, packages } = setup();
    packages.sidecar = true;
    const envelope = unwrap(await service.bind(ctx, 'project-1', 'sidecar_isolated', []));
    expect(envelope.personalWriteEnabled).toBe(false);
    expect(envelope.targetTeamBrains).toEqual([]);
    expect(envelope.sidecarAirgap).toBe(true);
    const write = service.assertWithinEnvelope(envelope, { writeTargets: ['personal'] });
    expect(!write.ok && write.error.details?.['code']).toBe('envelope_scope_violation');
  });

  it('forces isolation for a sidecar package and stores nothing otherwise', async () => {
    const { service, packages, bindings } = setup();
    packages.sidecar = true;
    const result = await service.bind(ctx, 'project-1', 'single_team', [
      binding('team:alpha', 'write_team', 0),
    ]);
    expect(!result.ok && result.error.code).toBe('precondition_failed');
    expect(bindings.writes).toBe(0);
  });

  it('lets an archive brain be searched but never targeted', async () => {
    const { service } = setup();
    const refused = await service.bind(ctx, 'project-1', 'single_team', [
      binding('team:archive', 'write_team', 0),
    ]);
    expect(!refused.ok && refused.error.code).toBe('forbidden');
    const envelope = unwrap(
      await service.bind(ctx, 'project-1', 'single_team', [
        binding('team:alpha', 'write_team', 0),
        binding('team:archive', 'read_only', 1),
      ]),
    );
    expect(envelope.allowedReadScopes).toContain('team:archive');
    expect(envelope.readOnlyArchiveScopes).toEqual(['team:archive']);
    expect(envelope.targetTeamBrains.map((target) => target.brainId)).not.toContain('team:archive');
  });

  it('rejects a binding for an unmounted brain or a schema-invalid binding without writing', async () => {
    const { service, bindings } = setup();
    const unmounted = await service.bind(ctx, 'project-1', 'single_team', [
      binding('team:gamma', 'write_team', 0),
    ]);
    expect(!unmounted.ok && unmounted.error.code).toBe('precondition_failed');
    const invalid = await service.bind(ctx, 'project-1', 'single_team', [
      { ...binding('team:alpha', 'write_team', 0), extra: true } as RoutedProjectBrainBinding,
    ]);
    expect(!invalid.ok && invalid.error.code).toBe('validation_failed');
    expect(bindings.writes).toBe(0);
  });

  it('rejects a write count that does not fit the mode', async () => {
    const { service } = setup();
    const result = await service.bind(ctx, 'project-1', 'single_team', [
      binding('team:alpha', 'write_team', 0),
      binding('team:beta', 'write_team', 1),
    ]);
    expect(!result.ok && result.error.details?.['reason']).toBe('binding_count_mismatch');
  });

  it('rejects an unknown project', async () => {
    const { service } = setup();
    const result = await service.compileEnvelope(ctx, 'missing');
    expect(!result.ok && result.error.code).toBe('not_found');
  });

  it('compiles the same hashed envelope from stored state on every read', async () => {
    const { service } = setup();
    await service.bind(ctx, 'project-1', 'single_team', [binding('team:alpha', 'write_team', 0)]);
    const first = unwrap(await service.compileEnvelope(ctx, 'project-1'));
    const second = unwrap(await service.compileEnvelope(ctx, 'project-1'));
    expect(first.envelopeHash).toBe(second.envelopeHash);
    expect(first.envelopeHash).toMatch(/^sha256:/);
  });

  it('returns an envelope that cannot be mutated', async () => {
    const { service } = setup();
    const envelope = unwrap(
      await service.bind(ctx, 'project-1', 'single_team', [binding('team:alpha', 'write_team', 0)]),
    );
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.isFrozen(envelope.allowedReadScopes)).toBe(true);
    expect(Object.isFrozen(envelope.targetTeamBrains[0])).toBe(true);
    expect(Reflect.set(envelope, 'personalWriteEnabled', false)).toBe(false);
    expect(Reflect.set(envelope.allowedReadScopes, 0, 'team:beta')).toBe(false);
    expect(envelope.personalWriteEnabled).toBe(true);
  });
});

describe('envelope scope checks', () => {
  async function bound() {
    const s = setup();
    const envelope = unwrap(
      await s.service.bind(ctx, 'project-1', 'single_team', [
        binding('team:alpha', 'write_team', 0),
      ]),
    );
    return { ...s, envelope };
  }

  it('rejects a write to an unbound team with a stable code before any storage write', async () => {
    const { service, envelope, bindings } = await bound();
    const writesBefore = bindings.writes;
    const result = service.assertWithinEnvelope(envelope, { writeTargets: ['team:gamma'] });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(!result.ok && result.error.message).toBe(
      'target outside the project brain routing envelope',
    );
    expect(!result.ok && result.error.details?.['code']).toBe('envelope_scope_violation');
    expect(bindings.writes).toBe(writesBefore);
  });

  it('rejects a read of an unmounted scope and accepts in-envelope reads and writes', async () => {
    const { service, envelope } = await bound();
    const read = service.assertWithinEnvelope(envelope, { readScopes: ['team:beta'] });
    expect(!read.ok && read.error.details?.['code']).toBe('envelope_scope_violation');
    const fine = service.assertWithinEnvelope(envelope, {
      readScopes: ['personal', 'team:alpha'],
      writeTargets: ['personal', 'team:alpha'],
    });
    expect(fine.ok).toBe(true);
  });
});

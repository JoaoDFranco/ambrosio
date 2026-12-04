// SPDX-License-Identifier: Apache-2.0
import type {
  BrainScopeValue,
  FederatedBrainMount,
  RoutedProjectBrainBinding,
  RoutingScopeFilter,
  TeamRoutingMode,
} from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  MAX_MULTI_TEAM_TARGETS,
  assertWithinEnvelope,
  compileProjectBrainRoutingEnvelope,
  routeWriteTargets,
  type EnvelopeInput,
} from './project-brain-routing-envelope';

const noFilter: RoutingScopeFilter = {
  repoFilter: [],
  pathGlobs: [],
  domainPrefixes: [],
  catalogFilter: [],
};

function mount(
  brainId: BrainScopeValue,
  accessMode: FederatedBrainMount['accessMode'] = 'read_write',
): FederatedBrainMount {
  return {
    brainId,
    accessMode,
    classificationCeiling: 'confidential',
    mountedAt: '2026-01-01T00:00:00Z',
  };
}

function binding(
  brainId: BrainScopeValue,
  bindingRole: RoutedProjectBrainBinding['bindingRole'],
  bindingOrder: number,
  scopeFilter: Partial<RoutingScopeFilter> = {},
): RoutedProjectBrainBinding {
  return {
    projectId: 'project-one',
    brainId,
    bindingRole,
    bindingOrder,
    scopeFilter: { ...noFilter, ...scopeFilter },
  };
}

function input(
  mode: TeamRoutingMode,
  mounts: readonly FederatedBrainMount[],
  bindings: readonly RoutedProjectBrainBinding[],
  usesExternalSidecarPackage = false,
): EnvelopeInput {
  return {
    project: {
      id: 'project-one',
      slug: 'project-one',
      teamRoutingMode: mode,
      classificationCeiling: 'internal',
      usesExternalSidecarPackage,
    },
    mounts,
    bindings,
  };
}

function compiled(request: EnvelopeInput) {
  const result = compileProjectBrainRoutingEnvelope(request);
  if (!result.ok) {
    throw new Error(`compile failed: ${result.error.message}`);
  }
  return result.value;
}

function failureOf(request: EnvelopeInput) {
  const result = compileProjectBrainRoutingEnvelope(request);
  if (result.ok) {
    throw new Error('expected failure');
  }
  return result.error;
}

describe('project brain routing envelope', () => {
  it('routes a single bound team for every artifact and keeps personal writes on', () => {
    const envelope = compiled(
      input('single_team', [mount('team:alpha')], [binding('team:alpha', 'write_team', 0)]),
    );
    expect(envelope.allowedReadScopes).toEqual(['personal', 'team:alpha']);
    expect(envelope.personalWriteEnabled).toBe(true);
    expect(envelope.sidecarAirgap).toBe(false);
    expect(routeWriteTargets(envelope, { sharedContract: false })).toEqual({
      personal: true,
      teams: ['team:alpha'],
    });
  });

  it('routes multi-team writes by repo filter and fans shared contracts out', () => {
    const envelope = compiled(
      input(
        'multi_team',
        [mount('team:alpha'), mount('team:beta'), mount('team:gamma')],
        [
          binding('team:alpha', 'write_team', 0, { repoFilter: ['acme/app'] }),
          binding('team:beta', 'write_team', 1, { repoFilter: ['acme/web'] }),
          binding('team:gamma', 'shared_fanout', 2),
        ],
      ),
    );
    expect(
      routeWriteTargets(envelope, { repoSlug: 'acme/app', sharedContract: false }).teams,
    ).toEqual(['team:alpha']);
    expect(
      routeWriteTargets(envelope, { repoSlug: 'acme/web', sharedContract: true }).teams,
    ).toEqual(['team:beta', 'team:gamma']);
    expect(
      routeWriteTargets(envelope, { repoSlug: 'acme/other', sharedContract: false }).teams,
    ).toEqual([]);
  });

  it('matches path globs and domain prefixes without regular expressions from input', () => {
    const envelope = compiled(
      input(
        'multi_team',
        [mount('team:alpha'), mount('team:beta')],
        [
          binding('team:alpha', 'write_team', 0, { pathGlobs: ['services/*/api/**'] }),
          binding('team:beta', 'write_team', 1, {
            domainPrefixes: ['billing.'],
            pathGlobs: ['a.b(c'],
          }),
        ],
      ),
    );
    expect(
      routeWriteTargets(envelope, { path: 'services/orders/api/orders/x.ts', sharedContract: false })
        .teams,
    ).toEqual(['team:alpha']);
    expect(
      routeWriteTargets(envelope, { path: 'services/orders/web/x.ts', sharedContract: false })
        .teams,
    ).toEqual([]);
    expect(
      routeWriteTargets(envelope, { domainKey: 'billing.invoice', sharedContract: false }).teams,
    ).toEqual(['team:beta']);
    expect(routeWriteTargets(envelope, { path: 'a.b(c', sharedContract: false }).teams).toEqual([
      'team:beta',
    ]);
  });

  it('keeps a personal-only project away from every team write', () => {
    const envelope = compiled(input('personal_only', [], []));
    expect(envelope.allowedReadScopes).toEqual(['personal']);
    expect(routeWriteTargets(envelope, { sharedContract: true })).toEqual({
      personal: true,
      teams: [],
    });
  });

  it('isolates a sidecar project from every write target', () => {
    const envelope = compiled(input('sidecar_isolated', [], [], true));
    expect(envelope.sidecarAirgap).toBe(true);
    expect(envelope.personalWriteEnabled).toBe(false);
    expect(envelope.targetTeamBrains).toEqual([]);
    expect(routeWriteTargets(envelope, { sharedContract: true })).toEqual({
      personal: false,
      teams: [],
    });
  });

  it('makes an archive brain searchable but never a write target', () => {
    const envelope = compiled(
      input(
        'single_team',
        [mount('team:alpha'), mount('company:acme', 'read_only_archive')],
        [binding('team:alpha', 'write_team', 0), binding('company:acme', 'read_only', 1)],
      ),
    );
    expect(envelope.allowedReadScopes).toEqual(['personal', 'team:alpha', 'company:acme']);
    expect(envelope.readOnlyArchiveScopes).toEqual(['company:acme']);
    expect(envelope.targetTeamBrains.map((t) => t.brainId)).toEqual(['team:alpha']);
    const violation = assertWithinEnvelope(envelope, { writeTargets: ['company:acme'] });
    expect(violation.ok).toBe(false);
  });

  it('rejects binding an archive brain as a write role', () => {
    const error = failureOf(
      input(
        'single_team',
        [mount('team:alpha', 'read_only_archive')],
        [binding('team:alpha', 'write_team', 0)],
      ),
    );
    expect(error.code).toBe('forbidden');
    expect(error.details?.reason).toBe('archive_not_writable');
  });

  it('rejects a write to an unbound team and a read outside the allowed scopes', () => {
    const envelope = compiled(
      input('single_team', [mount('team:alpha')], [binding('team:alpha', 'write_team', 0)]),
    );
    const write = assertWithinEnvelope(envelope, { writeTargets: ['team:gamma'] });
    expect(write.ok).toBe(false);
    if (!write.ok) {
      expect(write.error.code).toBe('forbidden');
      expect(write.error.details).toEqual({
        reason: 'envelope_scope_violation',
        scope: 'team:gamma',
      });
    }
    expect(assertWithinEnvelope(envelope, { readScopes: ['team:gamma'] }).ok).toBe(false);
    expect(
      assertWithinEnvelope(envelope, {
        readScopes: ['personal', 'team:alpha'],
        writeTargets: ['team:alpha', 'personal'],
      }).ok,
    ).toBe(true);
  });

  it('rejects personal writes under sidecar isolation', () => {
    const envelope = compiled(input('sidecar_isolated', [], []));
    expect(assertWithinEnvelope(envelope, { writeTargets: ['personal'] }).ok).toBe(false);
  });

  it('rejects a binding whose brain is not mounted', () => {
    const error = failureOf(input('single_team', [], [binding('team:alpha', 'write_team', 0)]));
    expect(error.code).toBe('precondition_failed');
    expect(error.details?.reason).toBe('brain_not_mounted');
  });

  it('requires isolation for projects that use an external sidecar package', () => {
    const error = failureOf(input('personal_only', [], [], true));
    expect(error.code).toBe('precondition_failed');
    expect(error.details?.reason).toBe('sidecar_requires_isolation');
  });

  it('enforces the write binding count of each mode', () => {
    const mounts = [mount('team:alpha'), mount('team:beta')];
    expect(
      failureOf(input('personal_only', mounts, [binding('team:alpha', 'write_team', 0)])).code,
    ).toBe('precondition_failed');
    expect(failureOf(input('single_team', mounts, [])).code).toBe('precondition_failed');
    expect(
      failureOf(
        input('single_team', mounts, [
          binding('team:alpha', 'write_team', 0),
          binding('team:beta', 'write_team', 1),
        ]),
      ).code,
    ).toBe('precondition_failed');
    expect(
      failureOf(input('multi_team', mounts, [binding('team:alpha', 'write_team', 0)])).code,
    ).toBe('precondition_failed');
    const many = Array.from(
      { length: MAX_MULTI_TEAM_TARGETS + 1 },
      (_, i) => `team:t${String(i).padStart(2, '0')}`,
    );
    expect(
      failureOf(
        input(
          'multi_team',
          many.map((id) => mount(id)),
          many.map((id, i) => binding(id, 'write_team', i)),
        ),
      ).code,
    ).toBe('precondition_failed');
  });

  it('admits read-only reference brains only through read_only bindings', () => {
    const envelope = compiled(
      input(
        'single_team',
        [mount('team:alpha'), mount('team:ref'), mount('company:acme')],
        [binding('team:alpha', 'write_team', 0), binding('team:ref', 'read_only', 1)],
      ),
    );
    expect(envelope.allowedReadScopes).toEqual(['personal', 'team:alpha', 'team:ref']);
    expect(envelope.targetTeamBrains.map((t) => t.brainId)).toEqual(['team:alpha']);
  });

  it('orders scopes by binding order then brain id', () => {
    const envelope = compiled(
      input(
        'multi_team',
        [mount('team:alpha'), mount('team:beta'), mount('team:gamma')],
        [
          binding('team:gamma', 'write_team', 0),
          binding('team:beta', 'write_team', 1),
          binding('team:alpha', 'write_team', 1),
        ],
      ),
    );
    expect(envelope.allowedReadScopes).toEqual([
      'personal',
      'team:gamma',
      'team:alpha',
      'team:beta',
    ]);
  });

  it('rejects duplicate and cross-project bindings and the personal brain as a binding', () => {
    const mounts = [mount('team:alpha')];
    expect(
      failureOf(
        input('multi_team', mounts, [
          binding('team:alpha', 'write_team', 0),
          binding('team:alpha', 'read_only', 1),
        ]),
      ).code,
    ).toBe('validation_failed');
    expect(
      failureOf(
        input('single_team', mounts, [
          { ...binding('team:alpha', 'write_team', 0), projectId: 'other' },
        ]),
      ).code,
    ).toBe('validation_failed');
    expect(
      failureOf(input('single_team', mounts, [binding('personal', 'write_team', 0)])).code,
    ).toBe('validation_failed');
  });

  it('lowers the ceiling to the most restrictive bound mount', () => {
    const lowMount: FederatedBrainMount = {
      ...mount('team:alpha'),
      classificationCeiling: 'public',
    };
    const envelope = compiled(
      input('single_team', [lowMount], [binding('team:alpha', 'write_team', 0)]),
    );
    expect(envelope.classificationCeiling).toBe('public');
  });

  it('freezes the envelope and derives a stable hash from its content', () => {
    const request = input(
      'single_team',
      [mount('team:alpha')],
      [binding('team:alpha', 'write_team', 0)],
    );
    const first = compiled(request);
    const second = compiled(request);
    expect(first.envelopeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.envelopeHash).toBe(second.envelopeHash);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.targetTeamBrains)).toBe(true);
    expect(Object.isFrozen(first.targetTeamBrains[0])).toBe(true);
    const other = compiled(input('personal_only', [], []));
    expect(other.envelopeHash).not.toBe(first.envelopeHash);
  });
});

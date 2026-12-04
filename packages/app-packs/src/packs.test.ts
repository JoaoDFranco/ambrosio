// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { canonicalJson, sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { PacksService, type PackInstallSource } from './packs';
import type { PacksPorts } from './ports/packs';
import {
  InMemoryPackInstallRepository,
  InMemoryPackSource,
  InMemorySettingRepository,
  seedTrustedPackInstallsForWorkspace,
} from './testing/packs-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: WORKSPACE,
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'Pack',
    metadata: { id: 'core', version: '1.0.0', visibility: 'public' },
    spec: {
      requires: { ambrosio: '>=1.0.0' },
      dependsOn: [],
      layer: 'core',
      locked: [],
      contents: ['policies.yaml'],
    },
    ...overrides,
  };
}

describe('PacksService', () => {
  it('merges layers in precedence order regardless of load order and explain lists provenance', async () => {
    const teamFirst = {
      layer: 'brain' as const,
      manifestRaw: {
        ...baseManifest({ metadata: { id: 'team', version: '1.0.0', visibility: 'private' } }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'brain',
          locked: [],
          contents: ['marker.yaml'],
        },
      },
      files: [
        {
          path: 'marker.yaml',
          data: { marker: 'team', shared: 'from-team' },
        },
      ],
      declaredContentHash: 'sha256:00',
      source: 'local',
      trusted: true,
    };
    const personalSecond = {
      layer: 'personal' as const,
      manifestRaw: {
        ...baseManifest({ metadata: { id: 'me', version: '1.0.0', visibility: 'private' } }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: [],
          contents: ['x.yaml'],
        },
      },
      files: [{ path: 'x.yaml', data: { marker: 'personal' } }],
      declaredContentHash: 'sha256:11',
      source: 'local',
      trusted: true,
    };
    const orgThird = {
      layer: 'org' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'org', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: [],
          contents: ['y.yaml'],
        },
      },
      files: [{ path: 'y.yaml', data: { shared: 'from-org' } }],
      declaredContentHash: 'sha256:22',
      source: 'local',
      trusted: true,
    };
    const coreLast = {
      layer: 'core' as const,
      manifestRaw: baseManifest(),
      files: [{ path: 'policies.yaml', data: { base: 1 } }],
      declaredContentHash: 'sha256:33',
      source: 'local',
      trusted: true,
    };

    const loads = [teamFirst, personalSecond, orgThird, coreLast];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    const effective = loaded.value.merge.effective as {
      base: number;
      shared: string;
      marker: string;
    };
    expect(effective.base).toBe(1);
    expect(effective.shared).toBe('from-team');
    expect(effective.marker).toBe('personal');

    const explained = await service.explain(ctx);
    expect(explained.ok).toBe(true);
    if (!explained.ok) {
      return;
    }
    const markerEntry = explained.value.find((e) => e.path === 'marker');
    expect(markerEntry?.setBy.file).toBe('x.yaml');
    expect(markerEntry?.overridden.length).toBeGreaterThan(0);
    const paths = explained.value.map((e) => e.path);
    expect(paths).toEqual([...paths].sort());

    const filteredExplain = await service.explain(ctx, 'policies');
    expect(filteredExplain.ok).toBe(true);
    if (!filteredExplain.ok) {
      return;
    }
    for (const entry of filteredExplain.value) {
      expect(entry.path === 'policies' || entry.path.startsWith('policies.')).toBe(true);
    }
  });

  it('keeps org-locked policy switches true when a personal pack weakens them and reports violations', async () => {
    const core = {
      layer: 'core' as const,
      manifestRaw: baseManifest(),
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: { requireApproval: true },
              classification: { blockRestricted: true },
              gates: { preventRemoval: true },
            },
          },
        },
      ],
      declaredContentHash: 'sha256:aa',
      source: 'local',
      trusted: true,
    };
    const org = {
      layer: 'org' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'org', version: '1.0.0', visibility: 'private' },
          spec: {
            requires: { ambrosio: '>=1.0.0' },
            dependsOn: [],
            layer: 'org',
            locked: [
              'policies.externalWrites.requireApproval',
              'policies.classification.blockRestricted',
              'policies.gates.preventRemoval',
            ],
            contents: ['policies.yaml'],
          },
        }),
      },
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: { requireApproval: true },
              classification: { blockRestricted: true },
              gates: { preventRemoval: true },
            },
          },
        },
      ],
      declaredContentHash: 'sha256:bb',
      source: 'local',
      trusted: true,
    };
    const personal = {
      layer: 'personal' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'me', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: [],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: { requireApproval: false },
              classification: { blockRestricted: false },
              gates: { preventRemoval: false },
            },
          },
        },
      ],
      declaredContentHash: 'sha256:cc',
      source: 'local',
      trusted: true,
    };
    const loads = [personal, org, core];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    const effective = loaded.value.merge.effective as {
      policies: {
        externalWrites: { requireApproval: boolean };
        classification: { blockRestricted: boolean };
        gates: { preventRemoval: boolean };
      };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
    expect(effective.policies.classification.blockRestricted).toBe(true);
    expect(effective.policies.gates.preventRemoval).toBe(true);
    const violationPaths = loaded.value.merge.violations.map((v) => v.path);
    expect(violationPaths).toContain('policies.externalWrites.requireApproval');
    expect(violationPaths).toContain('policies.classification.blockRestricted');
    expect(violationPaths).toContain('policies.gates.preventRemoval');

    const linted = await service.lint(ctx);
    expect(linted.ok).toBe(true);
    if (!linted.ok) {
      return;
    }
    expect(
      linted.value.issues.some(
        (i) => i.rule === 'locked-key-violation' && i.path === 'policies.gates.preventRemoval',
      ),
    ).toBe(true);
  });

  it('keeps true when a team pack sets preventRemoval false', async () => {
    const org = {
      layer: 'org' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'org', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: ['policies.gates.preventRemoval'],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: { policies: { gates: { preventRemoval: true } } },
        },
      ],
      declaredContentHash: 'sha256:dd',
      source: 'local',
      trusted: true,
    };
    const team = {
      layer: 'brain' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'team', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'brain',
          locked: [],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: { policies: { gates: { preventRemoval: false } } },
        },
      ],
      declaredContentHash: 'sha256:ee',
      source: 'local',
      trusted: true,
    };
    const loads = [team, org];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    const effective = loaded.value.merge.effective as {
      policies: { gates: { preventRemoval: boolean } };
    };
    expect(effective.policies.gates.preventRemoval).toBe(true);
    expect(
      loaded.value.merge.violations.some((v) => v.path === 'policies.gates.preventRemoval'),
    ).toBe(true);
  });

  it('excludes an incompatible manifest from the merge and reports it', async () => {
    const bad = {
      layer: 'org' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'late', version: '2.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=99.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: [],
          contents: ['x.yaml'],
        },
      },
      files: [{ path: 'x.yaml', data: { injected: true } }],
      declaredContentHash: 'sha256:ff',
      source: 'local',
      trusted: true,
    };
    const core = {
      layer: 'core' as const,
      manifestRaw: baseManifest(),
      files: [{ path: 'policies.yaml', data: { ok: true } }],
      declaredContentHash: 'sha256:gg',
      source: 'local',
      trusted: true,
    };
    const loads = [bad, core];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, [core]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.excluded.some((e) => e.packId === 'late')).toBe(true);
    expect((loaded.value.merge.effective as Record<string, unknown>).injected).toBeUndefined();
  });

  it('rejects install when declared hash mismatches content', async () => {
    const manifest = baseManifest({
      metadata: { id: 'side', version: '0.1.0', visibility: 'public' },
    });
    const files: { path: string; data: unknown }[] = [];
    const wrongHash = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([]),
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const source: PackInstallSource = {
      manifestRaw: manifest,
      files,
      declaredHash: wrongHash,
      source: 'archive',
    };
    const installed = await service.install(ctx, source);
    expect(installed.ok).toBe(false);
    if (installed.ok) {
      return;
    }
    expect(installed.error.code).toBe('validation_failed');
  });

  it('trust applies only when the hash matches the installed row', async () => {
    const manifest = baseManifest({
      metadata: { id: 'side', version: '0.2.0', visibility: 'public' },
    });
    const files: { path: string; data: unknown }[] = [];
    const hash = `sha256:${sha256Hex(canonicalJson({ manifest, files }))}`;
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([]),
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const installOk = await service.install(ctx, {
      manifestRaw: manifest,
      files,
      declaredHash: hash,
      source: 'archive',
    });
    expect(installOk.ok).toBe(true);
    const before = await ports.installs.findByPackAndVersion(WORKSPACE, 'side', '0.2.0');
    expect(before.ok && before.value?.trusted).toBe(false);
    const trustOk = await service.trust(ctx, 'side', '0.2.0');
    expect(trustOk.ok).toBe(true);
    const row = await ports.installs.findByPackAndVersion(WORKSPACE, 'side', '0.2.0');
    expect(row.ok).toBe(true);
    if (!row.ok) {
      return;
    }
    expect(row.value?.trusted).toBe(true);
    expect(row.value?.trustedBy).toBe(ctx.actor);
    expect(row.value?.trustedAt).toEqual(new Date('2026-01-01T12:00:00.000Z'));
    expect(row.value?.contentHash).toBe(hash);
  });

  it('keeps hooks stripped when loaded content differs from the trusted installed hash', async () => {
    const manifest = {
      ...baseManifest({
        metadata: { id: 'drift', version: '1.0.0', visibility: 'private' },
      }),
      spec: {
        requires: { ambrosio: '>=1.0.0' },
        dependsOn: [],
        layer: 'org',
        locked: [],
        contents: ['config.yaml', 'hooks/run.ts'],
      },
    };
    const installedFiles = [
      { path: 'config.yaml', data: { kept: 1 } },
      { path: 'hooks/run.ts', data: { hook: 'reviewed' } },
    ];
    const installedHash = `sha256:${sha256Hex(canonicalJson({ manifest, files: installedFiles }))}`;
    const changedFiles = [
      { path: 'config.yaml', data: { kept: 1 } },
      { path: 'hooks/run.ts', data: { hook: 'changed on disk' } },
    ];
    const source = new InMemoryPackSource([
      {
        layer: 'org',
        manifestRaw: manifest,
        files: installedFiles,
        declaredContentHash: installedHash,
        source: 'local',
        trusted: true,
      },
    ]);
    const ports: PacksPorts = {
      packs: source,
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const installed = await service.install(ctx, {
      manifestRaw: manifest,
      files: installedFiles,
      declaredHash: installedHash,
      source: 'local',
    });
    expect(installed.ok).toBe(true);
    const trusted = await service.trust(ctx, 'drift', '1.0.0');
    expect(trusted.ok).toBe(true);

    const matching = await service.loadLayers(ctx);
    expect(matching.ok).toBe(true);
    if (!matching.ok) {
      return;
    }
    expect(matching.value.hookStrippedPacks).toEqual([]);

    source.loads = [
      {
        layer: 'org',
        manifestRaw: manifest,
        files: changedFiles,
        declaredContentHash: installedHash,
        source: 'local',
        trusted: true,
      },
    ];
    const drifted = await service.loadLayers(ctx);
    expect(drifted.ok).toBe(true);
    if (!drifted.ok) {
      return;
    }
    expect(drifted.value.hookStrippedPacks).toEqual([
      { packId: 'drift', removedPaths: ['hooks/run.ts'] },
    ]);
    expect((drifted.value.merge.effective as { kept: number }).kept).toBe(1);
  });

  it('pins always-true policy switches when a core pack weakens or replaces them', async () => {
    const core = {
      layer: 'core' as const,
      manifestRaw: baseManifest(),
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: { requireApproval: false },
              classification: { blockRestricted: 'no', other: 2 },
              gates: null,
            },
          },
        },
      ],
      declaredContentHash: 'sha256:core-weak',
      source: 'local',
      trusted: true,
    };
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, [core]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([core]),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const effective = await service.effectiveConfig(ctx);
    expect(effective.ok).toBe(true);
    if (!effective.ok) {
      return;
    }
    expect(effective.value).toEqual({
      policies: {
        externalWrites: { requireApproval: true },
        classification: { blockRestricted: true, other: 2 },
        gates: { preventRemoval: true },
      },
    });

    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.merge.violations).toEqual(
      expect.arrayContaining([
        {
          path: 'policies.externalWrites.requireApproval',
          layer: 'core',
          packId: 'core',
          attemptedValue: false,
        },
        {
          path: 'policies.classification.blockRestricted',
          layer: 'core',
          packId: 'core',
          attemptedValue: 'no',
        },
        {
          path: 'policies.gates.preventRemoval',
          layer: 'core',
          packId: 'core',
          attemptedValue: null,
        },
      ]),
    );

    const explained = await service.explain(ctx, 'policies.externalWrites.requireApproval');
    expect(explained.ok).toBe(true);
    if (!explained.ok) {
      return;
    }
    expect(explained.value).toHaveLength(1);
    expect(explained.value[0]?.value).toBe(true);
    expect(explained.value[0]?.locked).toBe(true);
    expect(explained.value[0]?.overridden.some((entry) => entry.packId === 'core')).toBe(true);
  });

  it('lint reports packs it could not check and sets hasErrors', async () => {
    const invalid = {
      layer: 'org' as const,
      manifestRaw: { not: 'a pack manifest' },
      files: [],
      declaredContentHash: 'sha256:lint-inv',
      source: 'local',
      trusted: true,
    };
    const misplaced = {
      layer: 'personal' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'claims-org', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: [],
          contents: ['p.yaml'],
        },
      },
      files: [{ path: 'p.yaml', data: { a: 1 } }],
      declaredContentHash: 'sha256:lint-mis',
      source: 'local',
      trusted: true,
    };
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([invalid, misplaced]),
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const linted = await service.lint(ctx);
    expect(linted.ok).toBe(true);
    if (!linted.ok) {
      return;
    }
    expect(linted.value.issues).toEqual([]);
    expect(linted.value.hasErrors).toBe(true);
    expect(linted.value.excluded.map((entry) => entry.packId).sort()).toEqual([
      '(invalid manifest)',
      'claims-org',
    ]);

    const filtered = await service.lint(ctx, 'policies');
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) {
      return;
    }
    expect(filtered.value.hasErrors).toBe(true);
    expect(filtered.value.excluded).toHaveLength(2);
  });

  it('strips hook paths from untrusted packs while still merging other files', async () => {
    const pack = {
      layer: 'org' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'untrusted', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: [],
          contents: ['hooks/x.ts', 'config.yaml'],
        },
      },
      files: [
        { path: 'hooks/run.ts', data: { hook: true } },
        { path: 'config.yaml', data: { kept: 1 } },
      ],
      declaredContentHash: 'sha256:hh',
      source: 'local',
      trusted: false,
    };
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([pack]),
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.hookStrippedPacks[0]?.removedPaths).toContain('hooks/run.ts');
    expect((loaded.value.merge.effective as { kept: number }).kept).toBe(1);
  });

  it('keeps mandatory policy switches true with only core and personal when personal weakens them', async () => {
    const core = {
      layer: 'core' as const,
      manifestRaw: baseManifest(),
      files: [{ path: 'policies.yaml', data: { policies: { classification: { other: 1 } } } }],
      declaredContentHash: 'sha256:core-pol',
      source: 'local',
      trusted: true,
    };
    const personal = {
      layer: 'personal' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'me', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'personal',
          locked: [],
          contents: ['policies.yaml'],
        },
      },
      files: [
        {
          path: 'policies.yaml',
          data: {
            policies: {
              externalWrites: { requireApproval: false },
              classification: { blockRestricted: false },
              gates: { preventRemoval: false },
            },
          },
        },
      ],
      declaredContentHash: 'sha256:per-pol',
      source: 'local',
      trusted: true,
    };
    const loads = [personal, core];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    const policies = (loaded.value.merge.effective as { policies: Record<string, unknown> })
      .policies as {
      externalWrites: { requireApproval: boolean };
      classification: { blockRestricted: boolean; other?: number };
      gates: { preventRemoval: boolean };
    };
    expect(policies.externalWrites.requireApproval).toBe(true);
    expect(policies.classification.blockRestricted).toBe(true);
    expect(policies.gates.preventRemoval).toBe(true);
    expect(policies.classification.other).toBe(1);
    const violationPaths = loaded.value.merge.violations.map((v) => v.path);
    expect(violationPaths).toContain('policies.externalWrites.requireApproval');
  });

  it('excludes a pack when workspace layer does not match manifest layer', async () => {
    const pack = {
      layer: 'personal' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'fake-org', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: ['policies.externalWrites.requireApproval'],
          contents: ['p.yaml'],
        },
      },
      files: [
        { path: 'p.yaml', data: { policies: { externalWrites: { requireApproval: false } } } },
      ],
      declaredContentHash: 'sha256:lay',
      source: 'local',
      trusted: true,
    };
    const loads = [pack];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.excluded.some((e) => e.packId === 'fake-org')).toBe(true);
    const effective = loaded.value.merge.effective as {
      policies: { externalWrites: { requireApproval: boolean } };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
  });

  it('returns not_found when trusting an uninstalled pack', async () => {
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([]),
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const outcome = await service.trust(ctx, 'missing', '1.0.0');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('not_found');
    }
  });

  it('treats a newly installed version as untrusted until trust is recorded', async () => {
    const manifestV1 = {
      ...baseManifest({
        metadata: { id: 'verpack', version: '1.0.0', visibility: 'public' },
      }),
      spec: {
        requires: { ambrosio: '>=1.0.0' },
        dependsOn: [],
        layer: 'org',
        locked: [],
        contents: ['empty.yaml'],
      },
    };
    const manifestV2 = {
      ...baseManifest({
        metadata: { id: 'verpack', version: '2.0.0', visibility: 'public' },
      }),
      spec: {
        requires: { ambrosio: '>=1.0.0' },
        dependsOn: [],
        layer: 'org',
        locked: [],
        contents: ['empty.yaml', 'hooks/x.ts'],
      },
    };
    const filesV1: { path: string; data: unknown }[] = [{ path: 'empty.yaml', data: { x: 1 } }];
    const filesV2: { path: string; data: unknown }[] = [
      { path: 'empty.yaml', data: { x: 1 } },
      { path: 'hooks/x.ts', data: { x: 1 } },
    ];
    const hash1 = `sha256:${sha256Hex(canonicalJson({ manifest: manifestV1, files: filesV1 }))}`;
    const hash2 = `sha256:${sha256Hex(canonicalJson({ manifest: manifestV2, files: filesV2 }))}`;
    const installs = new InMemoryPackInstallRepository();
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([
        {
          layer: 'org',
          manifestRaw: manifestV2,
          files: filesV2,
          declaredContentHash: hash2,
          source: 'local',
          trusted: true,
        },
      ]),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const inst1 = await service.install(ctx, {
      manifestRaw: manifestV1,
      files: filesV1,
      declaredHash: hash1,
      source: 'a',
    });
    expect(inst1.ok).toBe(true);
    const trust1 = await service.trust(ctx, 'verpack', '1.0.0');
    expect(trust1.ok).toBe(true);
    const inst2 = await service.install(ctx, {
      manifestRaw: manifestV2,
      files: filesV2,
      declaredHash: hash2,
      source: 'b',
    });
    expect(inst2.ok).toBe(true);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.hookStrippedPacks.some((p) => p.packId === 'verpack')).toBe(true);
    const trust2 = await service.trust(ctx, 'verpack', '2.0.0');
    expect(trust2.ok).toBe(true);
    const loadedTrusted = await service.loadLayers(ctx);
    expect(loadedTrusted.ok).toBe(true);
    if (!loadedTrusted.ok) {
      return;
    }
    expect(loadedTrusted.value.hookStrippedPacks.some((p) => p.packId === 'verpack')).toBe(false);
  });

  it('returns conflict when install repeats id and version with a different hash', async () => {
    const manifest = baseManifest({
      metadata: { id: 'dup', version: '1.0.0', visibility: 'public' },
    });
    const filesA: { path: string; data: unknown }[] = [];
    const filesB: { path: string; data: unknown }[] = [{ path: 'x.yaml', data: { a: 1 } }];
    const hashA = `sha256:${sha256Hex(canonicalJson({ manifest, files: filesA }))}`;
    const hashB = `sha256:${sha256Hex(canonicalJson({ manifest, files: filesB }))}`;
    const ports: PacksPorts = {
      packs: new InMemoryPackSource([]),
      installs: new InMemoryPackInstallRepository(),
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const first = await service.install(ctx, {
      manifestRaw: manifest,
      files: filesA,
      declaredHash: hashA,
      source: 'archive',
    });
    expect(first.ok).toBe(true);
    const second = await service.install(ctx, {
      manifestRaw: manifest,
      files: filesB,
      declaredHash: hashB,
      source: 'archive',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('conflict');
    }
  });

  it('excludes invalid manifests and unresolved dependsOn from the merge', async () => {
    const invalid = {
      layer: 'org' as const,
      manifestRaw: { not: 'a pack manifest' },
      files: [],
      declaredContentHash: 'sha256:inv',
      source: 'local',
      trusted: true,
    };
    const needsDep = {
      layer: 'brain' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'needs-peer', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['peer-only@^1.0.0'],
          layer: 'brain',
          locked: [],
          contents: ['x.yaml'],
        },
      },
      files: [{ path: 'x.yaml', data: { bad: true } }],
      declaredContentHash: 'sha256:dep',
      source: 'local',
      trusted: true,
    };
    const core = {
      layer: 'core' as const,
      manifestRaw: baseManifest(),
      files: [{ path: 'policies.yaml', data: { ok: true } }],
      declaredContentHash: 'sha256:okc',
      source: 'local',
      trusted: true,
    };
    const loads = [invalid, needsDep, core];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, [needsDep, core]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.0.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const loaded = await service.loadLayers(ctx);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.excluded.some((e) => e.packId === '(invalid manifest)')).toBe(true);
    expect(loaded.value.excluded.some((e) => e.packId === 'needs-peer')).toBe(true);
    expect((loaded.value.merge.effective as Record<string, unknown>).bad).toBeUndefined();
  });

  it('lint path prefix returns only matching issues and hasErrors follows filtered errors', async () => {
    const orgPack = {
      layer: 'org' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'lint-org', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'org',
          locked: ['policies.externalWrites.requireApproval'],
          contents: ['org.yaml'],
        },
      },
      files: [
        {
          path: 'org.yaml',
          data: { policies: { externalWrites: { requireApproval: true } } },
        },
      ],
      declaredContentHash: 'sha256:lint-org',
      source: 'local',
      trusted: true,
    };
    const teamPack = {
      layer: 'brain' as const,
      manifestRaw: {
        ...baseManifest({
          metadata: { id: 'lint-team', version: '1.0.0', visibility: 'private' },
        }),
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: [],
          layer: 'brain',
          locked: [],
          contents: ['team.yaml'],
        },
      },
      files: [
        {
          path: 'team.yaml',
          data: { policies: { externalWrites: { requireApproval: false } } },
        },
      ],
      declaredContentHash: 'sha256:lint-team',
      source: 'local',
      trusted: true,
    };
    const loads = [teamPack, orgPack];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings: new InMemorySettingRepository(),
      coreVersion: '1.2.0',
    };
    const service = new PacksService(buildDeps(), ports);
    const full = await service.lint(ctx);
    expect(full.ok).toBe(true);
    if (!full.ok) {
      return;
    }
    expect(full.value.hasErrors).toBe(true);
    const filtered = await service.lint(ctx, 'policies');
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) {
      return;
    }
    for (const issue of filtered.value.issues) {
      const dotted = issue.path.replaceAll('/', '.');
      expect(
        dotted === 'policies' ||
          dotted.startsWith('policies.') ||
          issue.path.startsWith('policies'),
      ).toBe(true);
    }
    expect(filtered.value.hasErrors).toBe(
      filtered.value.issues.some((issue) => issue.severity === 'error'),
    );
  });
});

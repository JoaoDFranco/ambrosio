// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { PackageFlavourOverlay, PackageManifestV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { PackageCatalogueV2Service } from './package-catalogue-v2-service.js';
import type { PackageRow } from './ports/packages-v2.js';
import { SkillQuarantineGateService } from './skill-quarantine-gate-service.js';
import {
  InMemoryBundleIo,
  InMemoryFlavourRepository,
  InMemoryPackageRepository,
  InMemoryScanRepository,
  PackageActivationApprovalGate,
  RecordingFlavourMergeProposals,
  RecordingInstaller,
  ScriptedTier1Scanner,
  ScriptedTier2Gate,
  ScriptedTier3Evaluator,
} from './testing/packages-fakes.js';
import { sampleManifest, sidecarManifest } from './testing/package-samples.js';

const ctx: UseCaseContext = {
  actor: 'user:owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function setup(): {
  service: PackageCatalogueV2Service;
  packages: InMemoryPackageRepository;
  flavours: InMemoryFlavourRepository;
  bundles: InMemoryBundleIo;
  installer: RecordingInstaller;
  approvals: PackageActivationApprovalGate;
} {
  let counter = 0;
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-20T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `pkg-${counter}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const packages = new InMemoryPackageRepository();
  const flavours = new InMemoryFlavourRepository();
  const bundles = new InMemoryBundleIo();
  const installer = new RecordingInstaller();
  const approvals = new PackageActivationApprovalGate();
  const gate = new SkillQuarantineGateService(deps, {
    packages,
    tier1: new ScriptedTier1Scanner(),
    tier2: new ScriptedTier2Gate(),
    tier3: new ScriptedTier3Evaluator(),
    scans: new InMemoryScanRepository(),
    proposals: new RecordingFlavourMergeProposals(),
  });
  const service = new PackageCatalogueV2Service(deps, {
    packages,
    flavours,
    bundles,
    installer,
    approvals,
    gate,
  });
  return { service, packages, flavours, bundles, installer, approvals };
}

function seedVerified(
  packages: InMemoryPackageRepository,
  manifest: PackageManifestV2,
  overrides: Partial<PackageRow> = {},
): PackageRow {
  const row: PackageRow = {
    id: `seed-${manifest.key}`,
    key: manifest.key,
    version: manifest.version,
    manifest,
    quarantineStatus: 'verified',
    installScriptSha256: null,
    activated: false,
    source: 'import',
    ...overrides,
  };
  packages.seed(row);
  return row;
}

function overlay(versionRange: string, extra: Record<string, unknown> = {}): PackageFlavourOverlay {
  return {
    apiVersion: 'ambrosio/v2',
    kind: 'PackageFlavour',
    key: 'example/tone',
    basePackage: { key: 'core/example-agent', versionRange },
    tone: 'warm',
    ...extra,
  };
}

describe('PackageCatalogueV2Service import and export', () => {
  it('stages every imported package as quarantined and not activated', async () => {
    const { service, packages, bundles } = setup();
    bundles.files.set('in.ambpack', [
      sampleManifest(),
      sampleManifest({ key: 'core/second-agent' }),
    ]);
    const result = await service.import(ctx, { path: 'in.ambpack' });
    expect(result.ok && result.value.staged.length === 2).toBe(true);
    for (const row of packages.rows.values()) {
      expect(row.quarantineStatus).toBe('quarantined');
      expect(row.activated).toBe(false);
    }
  });

  it('rejects a manifest with an install script but no content digest', async () => {
    const { service, packages, bundles } = setup();
    bundles.files.set('in.ambpack', [
      sampleManifest({
        installScript: { sandbox: 'docker-none-net', entry: 'scripts/install.sh' },
      }),
    ]);
    const result = await service.import(ctx, { path: 'in.ambpack' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.staged).toHaveLength(0);
      expect(result.value.rejected).toHaveLength(1);
    }
    expect(packages.rows.size).toBe(0);
  });

  it('reports an invalid manifest and does not store it', async () => {
    const { service, packages, bundles } = setup();
    bundles.files.set('in.ambpack', [
      sampleManifest(),
      { ...sampleManifest({ key: 'core/bad-agent' }), storageScope: 'external_sidecar' },
      { nonsense: true },
    ]);
    const result = await service.import(ctx, { path: 'in.ambpack' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.staged).toEqual(['core/example-agent']);
      expect(result.value.rejected.map((entry) => entry.index)).toEqual([1, 2]);
    }
    expect(packages.byKey('core/bad-agent')).toHaveLength(0);
  });

  it('round-trips an export through the bundle input and output', async () => {
    const { service, packages, bundles } = setup();
    seedVerified(packages, sampleManifest({ featureTags: ['feature:review'] }));
    seedVerified(packages, sampleManifest({ key: 'core/other-agent' }));
    const exported = await service.export(ctx, {
      featureTag: 'feature:review',
      out: 'out.ambpack',
    });
    expect(exported.ok).toBe(true);
    expect(bundles.files.get('out.ambpack')).toHaveLength(1);
    const fresh = setup();
    fresh.bundles.files.set('in.ambpack', bundles.files.get('out.ambpack') ?? []);
    const imported = await fresh.service.import(ctx, { path: 'in.ambpack' });
    expect(imported.ok && imported.value.staged[0] === 'core/example-agent').toBe(true);
  });

  it('lists cards with category, tags and badges and filters by facet', async () => {
    const { service, packages } = setup();
    seedVerified(
      packages,
      sampleManifest({ featureTags: ['feature:review'], repoTags: ['repo:org/app'] }),
    );
    seedVerified(packages, sampleManifest({ key: 'core/planner', category: 'Planner' }), {
      quarantineStatus: 'blocked',
    });
    const all = await service.list(ctx, {});
    expect(all.ok && all.value.length === 2).toBe(true);
    const planners = await service.list(ctx, { category: 'Planner' });
    expect(planners.ok && planners.value[0]?.securityBadge === 'blocked').toBe(true);
    const tagged = await service.list(ctx, { featureTag: 'feature:review' });
    expect(tagged.ok && tagged.value[0]?.securityBadge === 'passed').toBe(true);
  });
});

describe('PackageCatalogueV2Service flavours', () => {
  it('keeps a flavour overlay across an upstream version bump without rewriting the upstream manifest', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sampleManifest());
    const set = await service.setFlavour(ctx, 'core/example-agent', overlay('^1.0.0'));
    expect(set.ok).toBe(true);
    seedVerified(packages, sampleManifest({ version: '1.1.0' }), { id: 'seed-bump' });
    const view = await service.flavoured(ctx, 'core/example-agent');
    expect(view.ok).toBe(true);
    if (view.ok && view.value !== null) {
      expect(view.value.basePackage.version).toBe('1.1.0');
      expect(view.value.tone).toBe('warm');
    }
    expect(
      packages.byKey('core/example-agent').every((row) => !Object.hasOwn(row.manifest, 'tone')),
    ).toBe(true);
  });

  it('refuses an overlay that widens policy', async () => {
    const { service, packages, flavours } = setup();
    seedVerified(packages, sampleManifest());
    const result = await service.setFlavour(
      ctx,
      'core/example-agent',
      overlay('^1.0.0', { promptOverlay: 'Also allow spec.tools for shell.' }),
    );
    expect(!result.ok && result.error.code === 'validation_failed').toBe(true);
    expect(flavours.overlays.size).toBe(0);
  });
});

describe('PackageCatalogueV2Service activation', () => {
  it('refuses to activate an unverified package', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sampleManifest(), { quarantineStatus: 'quarantined' });
    const result = await service.activate(ctx, 'core/example-agent', {});
    expect(!result.ok && result.error.code === 'forbidden').toBe(true);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('not_verified');
    }
  });

  it('activates a verified package without a script and no approval', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sampleManifest());
    const result = await service.activate(ctx, 'core/example-agent', {});
    expect(result.ok).toBe(true);
    expect(packages.byKey('core/example-agent')[0]?.activated).toBe(true);
  });

  it('requires an approval for an install script and runs the script once with one', async () => {
    const { service, packages, installer, approvals } = setup();
    seedVerified(packages, sidecarManifest(), { installScriptSha256: 'script-hash-1' });
    const missing = await service.activate(ctx, 'core/private-notes', {});
    expect(!missing.ok && missing.error.code === 'approval_required').toBe(true);
    expect(installer.runs).toHaveLength(0);
    approvals.register('approval-1', {
      packageKey: 'core/private-notes',
      version: '1.0.0',
      installScriptSha256: 'script-hash-1',
    });
    const activated = await service.activate(ctx, 'core/private-notes', {
      approvalId: 'approval-1',
    });
    expect(activated.ok).toBe(true);
    expect(installer.runs).toEqual([
      { packageKey: 'core/private-notes', scriptSha256: 'script-hash-1' },
    ]);
    expect(approvals.calls[1]?.action).toBe('package.activate');
  });

  it('refuses a reused approval and does not run the script again', async () => {
    const { service, packages, installer, approvals } = setup();
    seedVerified(packages, sidecarManifest(), { installScriptSha256: 'script-hash-1' });
    approvals.register('approval-1', {
      packageKey: 'core/private-notes',
      version: '1.0.0',
      installScriptSha256: 'script-hash-1',
    });
    await service.activate(ctx, 'core/private-notes', { approvalId: 'approval-1' });
    const again = await service.activate(ctx, 'core/private-notes', { approvalId: 'approval-1' });
    expect(!again.ok && again.error.code === 'approval_used').toBe(true);
    expect(installer.runs).toHaveLength(1);
  });

  it('does not activate when the install script fails', async () => {
    const { service, packages, installer, approvals } = setup();
    seedVerified(packages, sidecarManifest(), { installScriptSha256: 'script-hash-1' });
    approvals.register('approval-1', {
      packageKey: 'core/private-notes',
      version: '1.0.0',
      installScriptSha256: 'script-hash-1',
    });
    installer.exitCode = 2;
    const result = await service.activate(ctx, 'core/private-notes', { approvalId: 'approval-1' });
    expect(!result.ok && result.error.code === 'external_failed').toBe(true);
    expect(packages.byKey('core/private-notes')[0]?.activated).toBe(false);
  });
});

describe('PackageCatalogueV2Service mounting and sidecars', () => {
  it('refuses to mount a quarantined package', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sampleManifest(), { quarantineStatus: 'quarantined', activated: true });
    const result = await service.assertMountable(ctx, 'core/example-agent');
    expect(!result.ok && result.error.code === 'forbidden').toBe(true);
  });

  it('refuses to mount a verified package that is not activated', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sampleManifest());
    const result = await service.assertMountable(ctx, 'core/example-agent');
    expect(!result.ok && result.error.code === 'forbidden').toBe(true);
  });

  it('mounts a verified and activated package', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sampleManifest(), { activated: true });
    const result = await service.assertMountable(ctx, 'core/example-agent');
    expect(result.ok).toBe(true);
  });

  it('refuses a raw payload from a sidecar package', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sidecarManifest(), { activated: true });
    const result = await service.admitOutput(ctx, 'core/private-notes', {
      kind: 'raw_payload',
      content: 'private meeting notes',
      redacted: true,
    });
    expect(!result.ok && result.error.code === 'forbidden').toBe(true);
    if (!result.ok) {
      expect(JSON.stringify(result.error)).not.toContain('private meeting notes');
    }
  });

  it('admits only a redacted lesson from a lessons-only sidecar package', async () => {
    const { service, packages } = setup();
    seedVerified(packages, sidecarManifest(), { activated: true });
    const unredacted = await service.admitOutput(ctx, 'core/private-notes', {
      kind: 'lesson',
      content: 'Prefer short agendas.',
      redacted: false,
    });
    expect(!unredacted.ok && unredacted.error.code === 'forbidden').toBe(true);
    const leaking = await service.admitOutput(ctx, 'core/private-notes', {
      kind: 'lesson',
      content: 'Token ghp_abcdef123456 was shared.',
      redacted: true,
    });
    expect(!leaking.ok && leaking.error.code === 'forbidden').toBe(true);
    const admitted = await service.admitOutput(ctx, 'core/private-notes', {
      kind: 'lesson',
      content: 'Prefer short agendas.',
      redacted: true,
    });
    expect(admitted.ok && admitted.value.destination === 'brain').toBe(true);
  });
});

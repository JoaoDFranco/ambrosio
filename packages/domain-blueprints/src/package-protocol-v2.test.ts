// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { PackageManifestV2 } from '@ambrosio/schemas';

import {
  applyFlavourOverlay,
  preferredRoleToRouterRole,
  upgradeLegacyManifests,
  validatePackageV2,
} from './package-protocol-v2';

function baseManifest(overrides: Partial<PackageManifestV2> = {}): PackageManifestV2 {
  return {
    apiVersion: 'ambrosio/v2',
    kind: 'AgentPackage',
    key: 'core/example-agent',
    version: '1.0.0',
    description: 'Example.',
    license: 'Apache-2.0',
    category: 'Implementer',
    writingStandard: 'ASD-STE100',
    preferredModelRole: 'carbon_max',
    featureTags: [],
    repoTags: [],
    requiredPorts: [],
    storageScope: 'brain',
    brainIngest: 'full',
    spec: {
      lane: 'interactive',
      modelClass: 'fast-coder',
      thinking: 'medium',
      runtime: ['cursor-sdk-local'],
      instructions: 'instructions.md',
      skills: [],
      rubrics: [],
      context: { knowledgeFlavours: [], scope: 'none', maxTokens: 1000 },
      tools: { shell: { allow: [], deny: [] }, mcp: [], network: false },
      inputs: { schema: 'schemas/in.json' },
      outputs: [{ path: 'out.md', schema: 'schemas/out.json' }],
      budgets: { maxTurns: 5, timeoutSec: 100 },
      evals: '',
    },
    ...overrides,
  };
}

describe('validatePackageV2', () => {
  it('rejects sidecar and ingest mismatches', () => {
    expect(
      validatePackageV2(
        baseManifest({ sidecar: { encryption: 'age-keychain', relativeDir: 'sidecars/notes' } }),
      ).ok,
    ).toBe(false);
    expect(
      validatePackageV2(
        baseManifest({
          storageScope: 'external_sidecar',
          brainIngest: 'full',
          sidecar: { encryption: 'age-keychain', relativeDir: 'sidecars/notes' },
        }),
      ).ok,
    ).toBe(false);
    expect(
      validatePackageV2(
        baseManifest({
          installScript: { sandbox: 'docker-none-net', entry: 'scripts/install.sh' },
        }),
      ).ok,
    ).toBe(false);
  });
});

describe('applyFlavourOverlay', () => {
  it('keeps inputs frozen and allows a minor bump', () => {
    const base = baseManifest();
    const overlay = {
      apiVersion: 'ambrosio/v2' as const,
      kind: 'PackageFlavour' as const,
      key: 'example/tone',
      basePackage: { key: base.key, versionRange: '^1.0.0' },
      tone: 'direct' as const,
    };
    const frozenBase = Object.freeze(structuredClone(base));
    const frozenOverlay = Object.freeze(structuredClone(overlay));
    const result = applyFlavourOverlay(frozenBase, frozenOverlay);
    expect(result.ok).toBe(true);
    expect(frozenBase).toEqual(base);
    expect(frozenOverlay).toEqual(overlay);
    const bumped = applyFlavourOverlay(
      { ...base, version: '1.1.0' },
      { ...overlay, basePackage: { key: base.key, versionRange: '^1.0.0' } },
    );
    expect(bumped.ok).toBe(true);
  });

  it('rejects versions below a caret or tilde range', () => {
    const base = baseManifest({ version: '1.1.9' });
    const overlay = {
      apiVersion: 'ambrosio/v2' as const,
      kind: 'PackageFlavour' as const,
      key: 'example/tone',
      basePackage: { key: base.key, versionRange: '^1.2.0' },
    };
    expect(applyFlavourOverlay(base, overlay).ok).toBe(false);
    const patchBase = baseManifest({ version: '1.2.2' });
    const tildeOverlay = {
      ...overlay,
      basePackage: { key: base.key, versionRange: '~1.2.3' },
    };
    expect(applyFlavourOverlay(patchBase, tildeOverlay).ok).toBe(false);
    const zeroBase = baseManifest({ version: '0.2.5' });
    const zeroOverlay = {
      ...overlay,
      basePackage: { key: base.key, versionRange: '^0.2.3' },
    };
    expect(applyFlavourOverlay(zeroBase, zeroOverlay).ok).toBe(true);
    expect(applyFlavourOverlay(baseManifest({ version: '0.3.0' }), zeroOverlay).ok).toBe(false);
  });

  it('rejects overlay base mismatches', () => {
    const base = baseManifest();
    const overlay = {
      apiVersion: 'ambrosio/v2' as const,
      kind: 'PackageFlavour' as const,
      key: 'example/tone',
      basePackage: { key: 'other/key', versionRange: '^1.0.0' },
    };
    expect(applyFlavourOverlay(base, overlay).ok).toBe(false);
    expect(
      applyFlavourOverlay(base, {
        ...overlay,
        basePackage: { key: base.key, versionRange: '^2.0.0' },
      }).ok,
    ).toBe(false);
  });
});

describe('upgradeLegacyManifests', () => {
  it('upgrades a legacy pair and rejects key conflict', () => {
    const blueprint = {
      apiVersion: 'ambrosio/v1' as const,
      kind: 'Blueprint' as const,
      metadata: {
        key: 'core/reviewer',
        version: '1.0.0',
        role: 'reviewer',
        description: 'Reviews.',
      },
      spec: baseManifest().spec,
    };
    const agent = {
      apiVersion: 'ambrosio/v1' as const,
      kind: 'AgentPackage' as const,
      metadata: {
        key: 'core/reviewer',
        version: '1.0.0',
        description: 'Reviews.',
        license: 'Apache-2.0',
        source: { kind: 'local' as const },
        contentHash: `sha256:${'a'.repeat(64)}`,
      },
      spec: {
        blueprint: 'blueprint.yaml',
        card: {
          whenToUse: [],
          notFor: [],
          inputs: [],
          outputs: [],
          typicalCost: { minutes: 1, cursorUsage: 'low' as const },
        },
        permissions: { shell: [], mcp: [], network: false, scripts: [] },
        knowledgeBag: { required: false as const, layers: ['public' as const], tokenBudget: 1000 },
        compat: { ambrosio: '>=1.1.0' },
      },
    };
    const upgraded = upgradeLegacyManifests({ blueprint, agent });
    expect(upgraded.ok).toBe(true);
    if (upgraded.ok) {
      expect(upgraded.value.manifest.category).toBe('Reviewer');
      expect(upgraded.value.manifest.preferredModelRole).toBe('opus_max');
      expect(upgraded.value.upgradeNotes.length).toBeGreaterThan(0);
    }
    expect(preferredRoleToRouterRole('local_jev')).toBe('local_l2');
    const conflict = upgradeLegacyManifests({
      blueprint,
      agent: {
        ...agent,
        metadata: { ...agent.metadata, key: 'other/key' },
      },
    });
    expect(conflict.ok).toBe(false);
  });

  it('rejects an agent with an empty license', () => {
    const blueprint = {
      apiVersion: 'ambrosio/v1' as const,
      kind: 'Blueprint' as const,
      metadata: {
        key: 'core/example',
        version: '1.0.0',
        role: 'coder',
        description: 'Example.',
      },
      spec: baseManifest().spec,
    };
    const agent = {
      apiVersion: 'ambrosio/v1' as const,
      kind: 'AgentPackage' as const,
      metadata: {
        key: 'core/example',
        version: '1.0.0',
        description: 'Example.',
        license: '',
        source: { kind: 'local' as const },
        contentHash: `sha256:${'b'.repeat(64)}`,
      },
      spec: {
        blueprint: 'blueprint.yaml',
        card: {
          whenToUse: [],
          notFor: [],
          inputs: [],
          outputs: [],
          typicalCost: { minutes: 1, cursorUsage: 'low' as const },
        },
        permissions: { shell: [], mcp: [], network: false, scripts: [] },
        knowledgeBag: { required: false as const, layers: ['public' as const], tokenBudget: 1000 },
        compat: { ambrosio: '>=1.1.0' },
      },
    };
    expect(upgradeLegacyManifests({ blueprint, agent }).ok).toBe(false);
  });
});
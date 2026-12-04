// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { getSchema } from '../registry';
import { validate } from '../validate';
import {
  PACKAGE_CATEGORIES,
  PackageFlavourOverlaySchema,
  PackageManifestV2Schema,
  type PackageManifestV2,
} from './package-manifest-v2';

function manifest(overrides: Record<string, unknown> = {}): unknown {
  const base: PackageManifestV2 = {
    apiVersion: 'ambrosio/v2',
    kind: 'AgentPackage',
    key: 'core/refute-debate-agent',
    version: '1.0.0',
    description: 'Challenges a claim with cited counter-evidence.',
    license: 'Apache-2.0',
    category: 'Debater/Refuter',
    writingStandard: 'ASD-STE100',
    preferredModelRole: 'opus_max',
    featureTags: ['feature:debate'],
    repoTags: ['repo:example/service'],
    requiredPorts: ['KnowledgePort'],
    storageScope: 'brain',
    brainIngest: 'full',
    spec: {
      lane: 'interactive',
      modelClass: 'reviewer',
      thinking: 'medium',
      runtime: ['cursor-sdk-local'],
      instructions: 'instructions.md',
      skills: [],
      rubrics: [],
      context: { knowledgeFlavours: [], scope: 'none', maxTokens: 8000 },
      tools: { shell: { allow: [], deny: [] }, mcp: [], network: false },
      inputs: { schema: 'schemas/in.json' },
      outputs: [{ path: 'out.md', schema: 'schemas/out.json' }],
      budgets: { maxTurns: 10, timeoutSec: 300 },
      evals: '',
    },
  };
  return { ...base, ...overrides };
}

describe('package manifest v2 schema', () => {
  it('accepts a complete manifest for every category', () => {
    for (const category of PACKAGE_CATEGORIES) {
      expect(validate(PackageManifestV2Schema, manifest({ category })).ok).toBe(true);
    }
  });

  it('rejects an apiVersion other than the v2 literal', () => {
    expect(validate(PackageManifestV2Schema, manifest({ apiVersion: 'ambrosio/v1' })).ok).toBe(
      false,
    );
  });

  it('rejects malformed feature and repo tags', () => {
    expect(validate(PackageManifestV2Schema, manifest({ featureTags: ['debate'] })).ok).toBe(
      false,
    );
    expect(validate(PackageManifestV2Schema, manifest({ repoTags: ['example/service'] })).ok).toBe(
      false,
    );
  });

  it('rejects duplicate tags', () => {
    expect(
      validate(PackageManifestV2Schema, manifest({ featureTags: ['feature:a', 'feature:a'] })).ok,
    ).toBe(false);
  });

  it('rejects a sidecar directory outside the sidecars folder', () => {
    const bad = manifest({
      storageScope: 'external_sidecar',
      brainIngest: 'none',
      sidecar: { encryption: 'age-keychain', relativeDir: '../notes' },
    });
    expect(validate(PackageManifestV2Schema, bad).ok).toBe(false);
  });

  it('accepts a flavour overlay and rejects unknown fields', () => {
    const overlay = {
      apiVersion: 'ambrosio/v2',
      kind: 'PackageFlavour',
      key: 'example/direct-refute',
      basePackage: { key: 'core/refute-debate-agent', versionRange: '^1.0.0' },
      tone: 'direct',
    };
    expect(validate(PackageFlavourOverlaySchema, overlay).ok).toBe(true);
    expect(validate(PackageFlavourOverlaySchema, { ...overlay, tools: {} }).ok).toBe(false);
  });

  it('resolves both registry ids', () => {
    expect(getSchema('ambrosio.package-manifest@2').ok).toBe(true);
    expect(getSchema('ambrosio.package-flavour@1').ok).toBe(true);
  });
});

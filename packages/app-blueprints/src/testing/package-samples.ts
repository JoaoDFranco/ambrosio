// SPDX-License-Identifier: Apache-2.0
// Sample package manifests for tests.

import type { PackageManifestV2 } from '@ambrosio/schemas';

export function sampleManifest(overrides: Partial<PackageManifestV2> = {}): PackageManifestV2 {
  return {
    apiVersion: 'ambrosio/v2',
    kind: 'AgentPackage',
    key: 'core/example-agent',
    version: '1.0.0',
    description: 'Example agent.',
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

export function sidecarManifest(overrides: Partial<PackageManifestV2> = {}): PackageManifestV2 {
  return sampleManifest({
    key: 'core/private-notes',
    storageScope: 'external_sidecar',
    brainIngest: 'lessons_only',
    sidecar: { encryption: 'age-keychain', relativeDir: 'sidecars/notes' },
    ...overrides,
  });
}

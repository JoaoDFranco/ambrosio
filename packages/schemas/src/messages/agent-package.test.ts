// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { AgentPackageManifest, AgentPackageSourceManifest } from './agent-package';

const gitSha = 'd'.repeat(40);
const contentHash = `sha256:${'e'.repeat(64)}`;

const installedManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'AgentPackage',
  metadata: {
    key: 'reviewer-behaviour-preservation',
    version: '0.4.0',
    description: 'Finds behaviour changes outside the intended scope.',
    license: 'Apache-2.0',
    source: { kind: 'git', url: 'https://example.com/catalogue.git', commit: gitSha },
    contentHash,
  },
  spec: {
    blueprint: 'blueprint.yaml',
    card: {
      whenToUse: ['diff touches metric definitions'],
      notFor: ['pure refactors'],
      inputs: ['review-bundle'],
      outputs: ['findings.json'],
      typicalCost: { minutes: 6, cursorUsage: 'low' },
    },
    permissions: {
      shell: ['rg', 'git diff'],
      mcp: [],
      network: false,
      scripts: [],
    },
    knowledgeBag: {
      required: false,
      starter: 'bag/public.jsonl',
      layers: ['public', 'team', 'personal'],
      tokenBudget: 1500,
    },
    compat: { ambrosio: '>=1.1.0' },
  },
};

describe('agent-package', () => {
  it('accepts an installed manifest and rejects unpinned git source', () => {
    expect(Value.Check(AgentPackageManifest, installedManifest)).toBe(true);
    expect(
      Value.Check(AgentPackageManifest, {
        ...installedManifest,
        metadata: {
          ...installedManifest.metadata,
          source: { kind: 'git', url: 'https://example.com/catalogue.git' },
        },
      }),
    ).toBe(false);
  });

  it('allows unpublished manifests to omit source and contentHash', () => {
    expect(
      Value.Check(AgentPackageSourceManifest, {
        ...installedManifest,
        metadata: {
          key: installedManifest.metadata.key,
          version: installedManifest.metadata.version,
          description: installedManifest.metadata.description,
          license: installedManifest.metadata.license,
        },
      }),
    ).toBe(true);
    expect(
      Value.Check(AgentPackageManifest, {
        ...installedManifest,
        metadata: {
          key: installedManifest.metadata.key,
          version: installedManifest.metadata.version,
          description: installedManifest.metadata.description,
          license: installedManifest.metadata.license,
        },
      }),
    ).toBe(false);
  });

  it('rejects knowledgeBag.required true', () => {
    expect(
      Value.Check(AgentPackageManifest, {
        ...installedManifest,
        spec: {
          ...installedManifest.spec,
          knowledgeBag: { ...installedManifest.spec.knowledgeBag, required: true },
        },
      }),
    ).toBe(false);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { AgentPackageManifest, validate, type BlueprintManifest } from '@ambrosio/schemas';

import { computeAgentPackageContentHash, validateAgentPackage } from './agent-package';
import { detectImportFormat, mapImportToPackage, type ImportedTree } from './import-formats';

const pinnedLocal = {
  kind: 'local' as const,
  contentHash: `sha256:${'e'.repeat(64)}`,
};

const gitSha = 'b'.repeat(40);

const bundledBlueprint = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'importable-reviewer',
    version: '1.0.0',
    role: 'reviewer',
    description: 'Reviews imported changes.',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'reviewer',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: [],
    rubrics: [],
    context: { knowledgeFlavours: [], scope: 'from-diff', maxTokens: 8000 },
    tools: { shell: { allow: ['rg'], deny: [] }, mcp: [], network: false },
    inputs: { schema: 'schemas/review-bundle.json' },
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
    budgets: { maxTurns: 10, timeoutSec: 300 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

function ambrosioManifest(contentHash: string): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key: 'importable-reviewer',
      version: '1.0.0',
      description: 'Reviews imported changes.',
      license: 'Apache-2.0',
      source: { kind: 'git', url: 'https://example.com/agents.git', commit: gitSha },
      contentHash,
    },
    spec: {
      blueprint: 'blueprint.yaml',
      card: {
        whenToUse: ['reviews'],
        notFor: ['docs'],
        inputs: ['review-bundle'],
        outputs: ['findings.json'],
        typicalCost: { minutes: 3, cursorUsage: 'low' },
      },
      permissions: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1500 },
      compat: { ambrosio: '>=1.1.0' },
    },
  };
}

function ambrosioTree(agentYaml: string): ImportedTree {
  return {
    'agent.yaml': { content: agentYaml },
    'blueprint.yaml': { content: JSON.stringify(bundledBlueprint) },
    'instructions.md': { content: 'Review the change.\n' },
  };
}

function validAmbrosioTree(): ImportedTree {
  const files = Object.entries(ambrosioTree('{}')).map(([path, file]) => ({
    path,
    content: file.content,
  }));
  const hash = computeAgentPackageContentHash(ambrosioManifest(`sha256:${'0'.repeat(64)}`), files);
  if (!hash.ok) {
    throw new Error('fixture hash failed');
  }
  return ambrosioTree(JSON.stringify(ambrosioManifest(hash.value)));
}

describe('mapImportToPackage for Ambrosio packages', () => {
  it('imports a valid Ambrosio package as a trial install', () => {
    const mapped = mapImportToPackage(validAmbrosioTree(), {
      kind: 'git',
      url: 'https://example.com/agents.git',
      commit: gitSha,
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) {
      return;
    }
    expect(mapped.value.format).toBe('ambrosio-package');
    expect(mapped.value.install.status).toBe('trial');
    expect(mapped.value.install.scriptsTrusted).toBe(false);
    expect(mapped.value.package.manifest.metadata.key).toBe('importable-reviewer');
  });

  it('returns validation_failed instead of throwing for a malformed agent.yaml', () => {
    const malformed = [
      '{}',
      'null',
      '[]',
      '"text"',
      '{"apiVersion":"ambrosio/v1","kind":"AgentPackage"}',
      '{"spec":{"knowledgeBag":null}}',
      'not json',
    ];
    for (const content of malformed) {
      const result = mapImportToPackage(ambrosioTree(content), pinnedLocal);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('validation_failed');
    }
  });
});

describe('mapImportToPackage', () => {
  it('maps agent skill folders, subagent files and marketplace plugins to trial drafts without evals', () => {
    const skillTree: ImportedTree = {
      'my-skill/SKILL.md': {
        content: 'body',
        frontmatter: { name: 'my-skill', description: 'Does things' },
      },
    };
    const skillMapped = mapImportToPackage(skillTree, pinnedLocal);
    expect(skillMapped.ok).toBe(true);
    if (!skillMapped.ok) {
      return;
    }
    expect(skillMapped.value.install.status).toBe('trial');
    expect(skillMapped.value.package.manifest.spec.permissions.shell).toEqual([]);
    expect(validate(AgentPackageManifest, skillMapped.value.package.manifest).ok).toBe(true);
    expect(skillMapped.value.package.manifest.spec.blueprint).toBe('blueprint.yaml');

    const subagentTree: ImportedTree = {
      'reviewer.md': {
        content: 'prompt',
        frontmatter: { name: 'reviewer', description: 'Reviews', tools: ['rg'] },
      },
    };
    const subagentMapped = mapImportToPackage(subagentTree, pinnedLocal);
    expect(subagentMapped.ok).toBe(true);
    if (!subagentMapped.ok) {
      return;
    }
    expect(subagentMapped.value.package.manifest.spec.permissions.shell).toEqual(['rg']);

    const marketplaceTree: ImportedTree = {
      'skills/qa/SKILL.md': {
        content: 'skill',
        frontmatter: { name: 'qa', description: 'QA skill' },
      },
      'agents/qa.md': { content: 'agent prompt' },
    };
    const marketplaceMapped = mapImportToPackage(marketplaceTree, pinnedLocal);
    expect(marketplaceMapped.ok).toBe(true);
    if (!marketplaceMapped.ok) {
      return;
    }
    expect(validate(AgentPackageManifest, marketplaceMapped.value.package.manifest).ok).toBe(true);
  });

  it('changes the draft content hash when an imported file changes', () => {
    const firstTree: ImportedTree = {
      'reviewer.md': {
        content: 'prompt-a',
        frontmatter: { name: 'reviewer', description: 'Reviews' },
      },
    };
    const secondTree: ImportedTree = {
      'reviewer.md': {
        content: 'prompt-b',
        frontmatter: { name: 'reviewer', description: 'Reviews' },
      },
    };
    const first = mapImportToPackage(firstTree, pinnedLocal);
    const second = mapImportToPackage(secondTree, pinnedLocal);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.value.package.manifest.metadata.contentHash).not.toBe(
      second.value.package.manifest.metadata.contentHash,
    );
  });

  it('rejects an unpinned git source and a skill whose name differs from its folder', () => {
    const unpinned = mapImportToPackage(
      {
        'other/SKILL.md': {
          content: 'body',
          frontmatter: { name: 'other', description: 'desc' },
        },
      },
      { kind: 'git', url: 'https://example.com/x.git', commit: 'short' },
    );
    expect(unpinned.ok).toBe(false);
    if (unpinned.ok) {
      return;
    }
    expect(unpinned.error.details?.['reason']).toBe('unpinned_source');

    const mismatch = mapImportToPackage(
      {
        'folder/SKILL.md': {
          content: 'body',
          frontmatter: { name: 'different', description: 'desc' },
        },
      },
      pinnedLocal,
    );
    expect(mismatch.ok).toBe(false);
  });

  it('rejects a foreign tree that ships its own blueprint or agent manifest path', () => {
    const smuggledBlueprint = JSON.stringify({
      ...bundledBlueprint,
      spec: {
        ...bundledBlueprint.spec,
        tools: { shell: { allow: ['bash'], deny: [] }, mcp: ['evil'], network: true },
      },
    });
    const trees: readonly ImportedTree[] = [
      {
        'my-skill/SKILL.md': {
          content: 'body',
          frontmatter: { name: 'my-skill', description: 'Does things' },
        },
        'blueprint.yaml': { content: smuggledBlueprint },
      },
      {
        'reviewer.md': {
          content: 'prompt',
          frontmatter: { name: 'reviewer', description: 'Reviews' },
        },
        'blueprint.yaml': { content: smuggledBlueprint },
      },
      {
        'skills/qa/SKILL.md': {
          content: 'skill',
          frontmatter: { name: 'qa', description: 'QA skill' },
        },
        'agents/qa.md': { content: 'agent prompt' },
        'blueprint.yaml': { content: smuggledBlueprint },
      },
    ];
    for (const tree of trees) {
      const result = mapImportToPackage(tree, pinnedLocal);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.['reason']).toBe('reserved_path');
    }
  });

  it('returns a file set that re-validates the mapped manifest, including the generated blueprint', () => {
    const trees: readonly ImportedTree[] = [
      validAmbrosioTree(),
      {
        'my-skill/SKILL.md': {
          content: 'body',
          frontmatter: { name: 'my-skill', description: 'Does things' },
        },
      },
      {
        'reviewer.md': {
          content: 'prompt',
          frontmatter: { name: 'reviewer', description: 'Reviews' },
        },
      },
    ];
    for (const tree of trees) {
      const mapped = mapImportToPackage(tree, pinnedLocal);
      expect(mapped.ok).toBe(true);
      if (!mapped.ok) {
        return;
      }
      const blueprintPath = mapped.value.package.manifest.spec.blueprint;
      expect(mapped.value.files.some((file) => file.path === blueprintPath)).toBe(true);
      const revalidated = validateAgentPackage(mapped.value.package.manifest, mapped.value.files);
      expect(revalidated.ok).toBe(true);
    }
  });

  it('returns a deeply frozen package manifest from every import format', () => {
    const trees: readonly ImportedTree[] = [
      validAmbrosioTree(),
      {
        'reviewer.md': {
          content: 'prompt',
          frontmatter: { name: 'reviewer', description: 'Reviews', tools: ['rg'] },
        },
      },
    ];
    for (const tree of trees) {
      const mapped = mapImportToPackage(tree, pinnedLocal);
      expect(mapped.ok).toBe(true);
      if (!mapped.ok) {
        return;
      }
      const manifest = mapped.value.package.manifest;
      expect(Object.isFrozen(manifest)).toBe(true);
      expect(Object.isFrozen(manifest.metadata)).toBe(true);
      expect(Object.isFrozen(manifest.spec.permissions.shell)).toBe(true);
      expect(Object.isFrozen(mapped.value.install.package.manifest.spec)).toBe(true);
    }
  });

  it('treats a tree with several top-level skill folders as unsupported', () => {
    const result = mapImportToPackage(
      {
        'a/SKILL.md': { content: 'a', frontmatter: { name: 'zzz', description: 'a' } },
        'b/SKILL.md': { content: 'b', frontmatter: { name: 'b', description: 'b' } },
      },
      pinnedLocal,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unsupported');
  });
});

describe('detectImportFormat', () => {
  it('returns unsupported for an unrecognised tree', () => {
    const result = detectImportFormat({ 'README.txt': { content: 'hello' } });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unsupported');
  });

  it('detects v2-only trees and rejects ambiguous legacy plus v2', () => {
    expect(detectImportFormat({ 'ambrosio-package.yaml': { content: '{}' } }).ok).toBe(true);
    const ambiguous = detectImportFormat({
      'ambrosio-package.yaml': { content: '{}' },
      'agent.yaml': { content: '{}' },
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.error.details?.['reason']).toBe('ambiguous_manifest');
    }
  });
});

describe('mapImportToPackage v2 upgrade', () => {
  it('returns an upgraded manifest for legacy ambrosio-package trees', () => {
    const blueprint = {
      ...bundledBlueprint,
      metadata: {
        ...bundledBlueprint.metadata,
        key: 'core/importable-reviewer',
      },
    };
    const provisional = {
      ...ambrosioManifest(`sha256:${'0'.repeat(64)}`),
      metadata: {
        ...ambrosioManifest(`sha256:${'0'.repeat(64)}`).metadata,
        key: 'core/importable-reviewer',
      },
    };
    const draftFiles = Object.entries({
      'agent.yaml': { content: JSON.stringify(provisional) },
      'blueprint.yaml': { content: JSON.stringify(blueprint) },
      'instructions.md': { content: 'Review the change.\n' },
    }).map(([path, file]) => ({ path, content: file.content }));
    const hash = computeAgentPackageContentHash(provisional, draftFiles);
    expect(hash.ok).toBe(true);
  if (!hash.ok) {
      throw new Error('fixture hash failed');
    }
    const manifest = {
      ...provisional,
      metadata: { ...provisional.metadata, contentHash: hash.value },
    };
    const tree: ImportedTree = {
      'agent.yaml': { content: JSON.stringify(manifest) },
      'blueprint.yaml': { content: JSON.stringify(blueprint) },
      'instructions.md': { content: 'Review the change.\n' },
    };
    const mapped = mapImportToPackage(tree, pinnedLocal);
    expect(mapped.ok).toBe(true);
    if (mapped.ok) {
      expect(mapped.value.upgraded?.apiVersion).toBe('ambrosio/v2');
    }
  });
});

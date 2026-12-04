// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { AgentPackageManifest, BlueprintManifest } from '@ambrosio/schemas';

import {
  computeAgentPackageContentHash,
  diffVersions,
  installNewVersion,
  proposeNewVersion,
  rollbackInstall,
  validateAgentPackage,
  type AgentPackage,
  type AgentPackageFile,
} from './agent-package';
import { canRunAgent, trustVersion } from './trust';

const gitSha = 'a'.repeat(40);

const blueprintManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'reviewer-behaviour-preservation',
    version: '0.3.0',
    role: 'reviewer',
    description: 'Finds behaviour changes.',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'reviewer',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: ['skills/core'],
    rubrics: ['rubrics/core.yaml'],
    context: {
      knowledgeFlavours: ['business-rule'],
      scope: 'from-diff',
      maxTokens: 12000,
    },
    tools: { shell: { allow: ['rg'], deny: [] }, mcp: [], network: false },
    inputs: { schema: 'schemas/review-bundle.json' },
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
    budgets: { maxTurns: 40, timeoutSec: 900 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

function buildPackageFiles(instructionsContent = 'Role prompt\n'): readonly AgentPackageFile[] {
  return Object.freeze([
    Object.freeze({
      path: 'blueprint.yaml',
      content: JSON.stringify(blueprintManifest),
    }),
    Object.freeze({ path: 'instructions.md', content: instructionsContent }),
    Object.freeze({ path: 'skills/core/SKILL.md', content: 'skill body' }),
  ]);
}

function buildManifest(contentHash: string): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key: 'reviewer-behaviour-preservation',
      version: '0.4.0',
      description: 'Finds behaviour changes.',
      license: 'Apache-2.0',
      source: { kind: 'git', url: 'https://example.com/repo.git', commit: gitSha },
      contentHash,
    },
    spec: {
      blueprint: 'blueprint.yaml',
      card: {
        whenToUse: ['metrics'],
        notFor: ['docs'],
        inputs: ['review-bundle'],
        outputs: ['findings.json'],
        typicalCost: { minutes: 6, cursorUsage: 'low' },
      },
      permissions: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1500 },
      compat: { ambrosio: '>=1.1.0' },
    },
  };
}

function validPackage(): { manifest: AgentPackageManifest; files: readonly AgentPackageFile[] } {
  const files = buildPackageFiles();
  const provisional = buildManifest(`sha256:${'0'.repeat(64)}`);
  const hash = computeAgentPackageContentHash(provisional, files);
  if (!hash.ok) {
    throw new Error('fixture hash failed');
  }
  return { manifest: buildManifest(hash.value), files };
}

describe('validateAgentPackage', () => {
  it('validates a manifest with matching content hash and rejects a required knowledge bag', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);

    const requiredBag = validateAgentPackage(
      {
        ...manifest,
        spec: {
          ...manifest.spec,
          knowledgeBag: { ...manifest.spec.knowledgeBag, required: true },
        },
      },
      files,
    );
    expect(requiredBag.ok).toBe(false);
    if (requiredBag.ok) {
      return;
    }
    expect(requiredBag.error.code).toBe('validation_failed');
  });

  it('defaults knowledgeBag.tokenBudget to 1500 when it is absent', () => {
    const { files } = validPackage();
    const withoutBudget = buildManifest(`sha256:${'0'.repeat(64)}`);
    const manifest = {
      ...withoutBudget,
      spec: {
        ...withoutBudget.spec,
        knowledgeBag: { required: false as const, layers: ['public'] as const },
      },
    } as unknown as AgentPackageManifest;
    const hash = computeAgentPackageContentHash(manifest, files);
    expect(hash.ok).toBe(true);
    if (!hash.ok) {
      return;
    }
    const validated = validateAgentPackage(
      {
        ...manifest,
        metadata: { ...manifest.metadata, contentHash: hash.value },
      },
      files,
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    expect(validated.value.manifest.spec.knowledgeBag.tokenBudget).toBe(1500);
  });

  it('returns validation_failed for manifest data missing spec or knowledgeBag', () => {
    const { manifest, files } = validPackage();
    const malformed: readonly unknown[] = [
      null,
      {},
      'agent',
      { ...manifest, spec: undefined },
      { ...manifest, spec: { ...manifest.spec, knowledgeBag: undefined } },
      { ...manifest, spec: { ...manifest.spec, knowledgeBag: null } },
    ];
    for (const candidate of malformed) {
      const validated = validateAgentPackage(candidate, files);
      expect(validated.ok).toBe(false);
      if (validated.ok) {
        return;
      }
      expect(validated.error.code).toBe('validation_failed');
      const hash = computeAgentPackageContentHash(candidate, files);
      expect(hash.ok).toBe(false);
    }
  });

  it('computes the same content hash when only metadata.source differs', () => {
    const { manifest, files } = validPackage();
    const localManifest = {
      ...manifest,
      metadata: {
        ...manifest.metadata,
        source: { kind: 'local' as const },
      },
    };
    const gitHash = computeAgentPackageContentHash(manifest, files);
    const localHash = computeAgentPackageContentHash(localManifest, files);
    expect(gitHash.ok && localHash.ok).toBe(true);
    if (!gitHash.ok || !localHash.ok) {
      return;
    }
    expect(gitHash.value).toBe(localHash.value);
  });

  it('rejects duplicate paths including reserved manifest paths', () => {
    const { manifest, files } = validPackage();
    const duplicateBlueprint = Object.freeze([
      ...files,
      Object.freeze({ path: 'blueprint.yaml', content: '{"tampered":true}' }),
    ]);
    const hash = computeAgentPackageContentHash(manifest, duplicateBlueprint);
    expect(hash.ok).toBe(false);
    if (hash.ok) {
      return;
    }
    expect(hash.error.code).toBe('validation_failed');
  });

  it('fails validation with content_hash_mismatch when a bundled file is tampered', () => {
    const { manifest } = validPackage();
    const tampered = validateAgentPackage(manifest, buildPackageFiles('Tampered\n'));
    expect(tampered.ok).toBe(false);
    if (tampered.ok) {
      return;
    }
    expect(tampered.error.details?.['reason']).toBe('content_hash_mismatch');
  });

  it('returns a higher-version draft from proposeNewVersion without mutating the original', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const originalVersion = validated.value.manifest.metadata.version;
    const nextManifestBase = {
      ...manifest,
      metadata: { ...manifest.metadata, version: '0.5.0' },
    };
    const nextHash = computeAgentPackageContentHash(nextManifestBase, files);
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const proposed = proposeNewVersion(
      validated.value,
      {
        ...nextManifestBase,
        metadata: { ...nextManifestBase.metadata, contentHash: nextHash.value },
      },
      files,
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) {
      return;
    }
    expect(proposed.value.kind).toBe('draft');
    expect(proposed.value.requiresHumanDecision).toBe(true);
    expect(proposed.value.package.manifest.metadata.version).toBe('0.5.0');
    expect(validated.value.manifest.metadata.version).toBe(originalVersion);
    expect(proposed.value.package).not.toBe(validated.value);
  });

  it('returns a deeply frozen manifest that later changes to the input cannot reach', () => {
    const { manifest, files } = validPackage();
    const input = structuredClone(manifest);
    const validated = validateAgentPackage(input, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const validatedManifest = validated.value.manifest;
    expect(validatedManifest).not.toBe(input);
    expect(Object.isFrozen(validatedManifest)).toBe(true);
    expect(Object.isFrozen(validatedManifest.metadata)).toBe(true);
    expect(Object.isFrozen(validatedManifest.metadata.source)).toBe(true);
    expect(Object.isFrozen(validatedManifest.spec.permissions)).toBe(true);
    expect(Object.isFrozen(validatedManifest.spec.permissions.shell)).toBe(true);
    expect(Object.isFrozen(validatedManifest.spec.card.whenToUse)).toBe(true);

    input.spec.permissions.shell.push('bash');
    input.metadata.version = '9.9.9';
    expect(validatedManifest.spec.permissions.shell).toEqual(['rg']);
    expect(validatedManifest.metadata.version).toBe('0.4.0');

    expect(() => {
      (validatedManifest.spec.permissions.shell as string[]).push('bash');
    }).toThrow(TypeError);
    expect(() => {
      (validatedManifest.metadata as { version: string }).version = '9.9.9';
    }).toThrow(TypeError);
  });

  it('accepts an upgrade from a prerelease to its release and rejects the reverse', () => {
    const { manifest, files } = validPackage();
    const prereleaseBase = {
      ...manifest,
      metadata: { ...manifest.metadata, version: '1.0.0-rc.1' },
    };
    const prereleaseHash = computeAgentPackageContentHash(prereleaseBase, files);
    const releaseBase = { ...manifest, metadata: { ...manifest.metadata, version: '1.0.0' } };
    const releaseHash = computeAgentPackageContentHash(releaseBase, files);
    expect(prereleaseHash.ok && releaseHash.ok).toBe(true);
    if (!prereleaseHash.ok || !releaseHash.ok) {
      return;
    }
    const prerelease = validateAgentPackage(
      {
        ...prereleaseBase,
        metadata: { ...prereleaseBase.metadata, contentHash: prereleaseHash.value },
      },
      files,
    );
    const release = validateAgentPackage(
      { ...releaseBase, metadata: { ...releaseBase.metadata, contentHash: releaseHash.value } },
      files,
    );
    expect(prerelease.ok && release.ok).toBe(true);
    if (!prerelease.ok || !release.ok) {
      return;
    }
    const upgraded = proposeNewVersion(prerelease.value, release.value.manifest, files);
    expect(upgraded.ok).toBe(true);
    const downgraded = proposeNewVersion(release.value, prerelease.value.manifest, files);
    expect(downgraded.ok).toBe(false);
  });
});

describe('installNewVersion', () => {
  it('clears script trust when a new package version is installed', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const install = Object.freeze({
      agentKey: manifest.metadata.key,
      version: manifest.metadata.version,
      status: 'trusted' as const,
      pinned: false,
      scriptsTrusted: true,
      versionHistory: Object.freeze([]),
      package: validated.value,
    });
    const nextHash = computeAgentPackageContentHash(
      { ...manifest, metadata: { ...manifest.metadata, version: '0.4.1' } },
      files,
    );
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const next: AgentPackage = Object.freeze({
      manifest: {
        ...manifest,
        metadata: { ...manifest.metadata, version: '0.4.1', contentHash: nextHash.value },
      },
    });
    const updated = installNewVersion(install, next, '2026-01-01T00:00:00Z');
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    expect(updated.value.scriptsTrusted).toBe(false);
    expect(updated.value.status).toBe('trial');
    expect(updated.value.versionHistory.length).toBe(1);

    const pinned = installNewVersion({ ...install, pinned: true }, next, '2026-01-01T00:00:00Z');
    expect(pinned.ok).toBe(false);
    if (pinned.ok) {
      return;
    }
    expect(pinned.error.code).toBe('precondition_failed');
  });

  it('rejects same-version and lower-version updates', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const install = Object.freeze({
      agentKey: manifest.metadata.key,
      version: manifest.metadata.version,
      status: 'trusted' as const,
      pinned: false,
      scriptsTrusted: true,
      versionHistory: Object.freeze([]),
      package: validated.value,
    });
    const sameVersion = installNewVersion(install, validated.value, '2026-01-01T00:00:00Z');
    expect(sameVersion.ok).toBe(false);
    const lower = installNewVersion(
      install,
      Object.freeze({
        manifest: { ...manifest, metadata: { ...manifest.metadata, version: '0.3.9' } },
      }),
      '2026-01-01T00:00:00Z',
    );
    expect(lower.ok).toBe(false);
  });
});

describe('diffVersions', () => {
  function diffPair(
    previousPackage: AgentPackage,
    nextPackage: AgentPackage,
    previousFiles: readonly AgentPackageFile[],
    nextFiles: readonly AgentPackageFile[],
  ) {
    return diffVersions(
      previousPackage,
      nextPackage,
      blueprintManifest,
      blueprintManifest,
      previousFiles,
      nextFiles,
    );
  }

  it('detects instruction content changes', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const nextFiles = buildPackageFiles('Changed prompt\n');
    const nextHash = computeAgentPackageContentHash(manifest, nextFiles);
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const nextPackage: AgentPackage = Object.freeze({
      manifest: { ...manifest, metadata: { ...manifest.metadata, contentHash: nextHash.value } },
    });
    const diff = diffPair(validated.value, nextPackage, files, nextFiles);
    expect(diff.instructionsChanged).toBe(true);
    expect(diff.skillsChanged).toBe(false);
    expect(diff.permissionsChanged).toBe(false);
    expect(diff.scriptsChanged).toBe(false);
    expect(diff.evaluationChanged).toBe(false);
  });

  it('detects changes under a skill directory beyond SKILL.md', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const nextFiles = Object.freeze([
      ...files,
      Object.freeze({ path: 'skills/core/references/note.md', content: 'ref' }),
    ]);
    const nextHash = computeAgentPackageContentHash(manifest, nextFiles);
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const nextPackage: AgentPackage = Object.freeze({
      manifest: { ...manifest, metadata: { ...manifest.metadata, contentHash: nextHash.value } },
    });
    const diff = diffPair(validated.value, nextPackage, files, nextFiles);
    expect(diff.skillsChanged).toBe(true);
    expect(diff.instructionsChanged).toBe(false);
  });

  it('detects permission manifest changes', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const nextManifest = {
      ...manifest,
      spec: {
        ...manifest.spec,
        permissions: { ...manifest.spec.permissions, shell: ['rg', 'git'] },
      },
    };
    const nextHash = computeAgentPackageContentHash(nextManifest, files);
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const nextPackage: AgentPackage = Object.freeze({
      manifest: {
        ...nextManifest,
        metadata: { ...nextManifest.metadata, contentHash: nextHash.value },
      },
    });
    const diff = diffPair(validated.value, nextPackage, files, files);
    expect(diff.permissionsChanged).toBe(true);
  });

  it('detects bundled script file changes', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const withScriptManifest = {
      ...manifest,
      spec: {
        ...manifest.spec,
        permissions: { ...manifest.spec.permissions, scripts: ['scripts/run.sh'] },
      },
    };
    const baseFiles = Object.freeze([
      ...files,
      Object.freeze({ path: 'scripts/run.sh', content: 'echo one' }),
    ]);
    const validatedBase = validateAgentPackage(
      {
        ...withScriptManifest,
        metadata: {
          ...withScriptManifest.metadata,
          contentHash: (() => {
            const hash = computeAgentPackageContentHash(withScriptManifest, baseFiles);
            if (!hash.ok) {
              throw new Error('fixture hash failed');
            }
            return hash.value;
          })(),
        },
      },
      baseFiles,
    );
    expect(validatedBase.ok).toBe(true);
    if (!validatedBase.ok) {
      return;
    }
    const nextFiles = Object.freeze([
      ...baseFiles.filter((file) => file.path !== 'scripts/run.sh'),
      Object.freeze({ path: 'scripts/run.sh', content: 'echo two' }),
    ]);
    const nextHash = computeAgentPackageContentHash(withScriptManifest, nextFiles);
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const nextPackage: AgentPackage = Object.freeze({
      manifest: {
        ...withScriptManifest,
        metadata: { ...withScriptManifest.metadata, contentHash: nextHash.value },
      },
    });
    const diff = diffPair(validatedBase.value, nextPackage, baseFiles, nextFiles);
    expect(diff.scriptsChanged).toBe(true);
  });

  it('detects evaluation directory content changes', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const nextFiles = Object.freeze([
      ...files,
      Object.freeze({ path: 'evals/smoke.yaml', content: 'cases: []\n' }),
    ]);
    const nextHash = computeAgentPackageContentHash(manifest, nextFiles);
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const nextPackage: AgentPackage = Object.freeze({
      manifest: { ...manifest, metadata: { ...manifest.metadata, contentHash: nextHash.value } },
    });
    const diff = diffPair(validated.value, nextPackage, files, nextFiles);
    expect(diff.evaluationChanged).toBe(true);
  });
});

describe('rollbackInstall', () => {
  it('restores the previous package from version history', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const nextHash = computeAgentPackageContentHash(
      { ...manifest, metadata: { ...manifest.metadata, version: '0.4.1' } },
      files,
    );
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const install = Object.freeze({
      agentKey: manifest.metadata.key,
      version: manifest.metadata.version,
      status: 'trusted' as const,
      pinned: false,
      scriptsTrusted: false,
      versionHistory: Object.freeze([]),
      package: validated.value,
    });
    const updated = installNewVersion(
      install,
      Object.freeze({
        manifest: {
          ...manifest,
          metadata: { ...manifest.metadata, version: '0.4.1', contentHash: nextHash.value },
        },
      }),
      '2026-01-01T00:00:00Z',
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    const rolled = rollbackInstall(updated.value);
    expect(rolled.ok).toBe(true);
    if (!rolled.ok) {
      return;
    }
    expect(rolled.value.version).toBe('0.4.0');
    expect(rolled.value.package.manifest.metadata.version).toBe('0.4.0');
    expect(rolled.value.status).toBe('trusted');
    expect(rolled.value.scriptsTrusted).toBe(false);
  });

  it('restores the replaced version status on rollback without inheriting trust from the current version', () => {
    const { manifest, files } = validPackage();
    const validated = validateAgentPackage(manifest, files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const trialInstall = Object.freeze({
      agentKey: manifest.metadata.key,
      version: manifest.metadata.version,
      status: 'trial' as const,
      pinned: false,
      scriptsTrusted: false,
      versionHistory: Object.freeze([]),
      package: validated.value,
    });
    const nextHash = computeAgentPackageContentHash(
      { ...manifest, metadata: { ...manifest.metadata, version: '0.4.1' } },
      files,
    );
    expect(nextHash.ok).toBe(true);
    if (!nextHash.ok) {
      return;
    }
    const updated = installNewVersion(
      trialInstall,
      Object.freeze({
        manifest: {
          ...manifest,
          metadata: { ...manifest.metadata, version: '0.4.1', contentHash: nextHash.value },
        },
      }),
      '2026-01-01T00:00:00Z',
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    const trusted = trustVersion(updated.value, {
      version: '0.4.1',
      evalSummary: { passed: true },
      approval: { id: 'approval-trust', action: 'agent.trust' },
      decidedBy: 'me',
    });
    expect(trusted.ok).toBe(true);
    if (!trusted.ok) {
      return;
    }
    const rolled = rollbackInstall(trusted.value);
    expect(rolled.ok).toBe(true);
    if (!rolled.ok) {
      return;
    }
    expect(rolled.value.version).toBe('0.4.0');
    expect(rolled.value.status).toBe('trial');
    expect(rolled.value.scriptsTrusted).toBe(false);
    expect(canRunAgent(rolled.value, { namedByUser: false, shadow: false }).allowed).toBe(false);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { BlueprintManifest } from '@ambrosio/schemas';

import { validateBlueprint } from './blueprint';
import { composeEffectiveBlueprint, type BlueprintOverlay } from './compose';

const TEST_CONTENT_HASH = `sha256:${'0'.repeat(64)}`;

const coreManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'reviewer-behaviour-preservation',
    version: '0.3.0',
    role: 'reviewer',
    description: 'Finds behaviour changes outside the intended scope, flag, or population.',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'reviewer',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: ['skills/core-skill'],
    rubrics: ['rubrics/core.yaml'],
    context: {
      knowledgeFlavours: ['business-rule'],
      scope: 'from-diff',
      maxTokens: 12000,
    },
    tools: {
      shell: { allow: ['rg', 'git diff'], deny: ['git push'] },
      mcp: ['github'],
      network: true,
    },
    inputs: { schema: 'schemas/review-bundle.json' },
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
    budgets: { maxTurns: 40, timeoutSec: 900 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

function coreBlueprint() {
  const validated = validateBlueprint(coreManifest);
  if (!validated.ok) {
    throw new Error('fixture invalid');
  }
  return validated.value;
}

describe('composeEffectiveBlueprint', () => {
  it('applies overlays org, team, repo and personal regardless of input order without duplicating skills', () => {
    const overlays: BlueprintOverlay[] = [
      {
        layer: 'personal',
        patch: { skills: ['skills/personal-only'] },
      },
      {
        layer: 'org',
        patch: { skills: ['skills/org-skill', 'skills/shared'] },
      },
      {
        layer: 'repo',
        patch: { skills: ['skills/shared', 'skills/repo-skill'] },
      },
      {
        layer: 'team',
        patch: { skills: ['skills/team-skill'] },
      },
    ];
    const result = composeEffectiveBlueprint(coreBlueprint(), overlays, [], TEST_CONTENT_HASH);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.skills).toEqual([
      'skills/core-skill',
      'skills/org-skill',
      'skills/shared',
      'skills/team-skill',
      'skills/repo-skill',
      'skills/personal-only',
    ]);
    expect(result.value.overlays.map((entry) => entry.layer)).toEqual([
      'org',
      'team',
      'repo',
      'personal',
    ]);
  });

  it('rejects overlays that touch a locked key or remove a shell deny entry with forbidden', () => {
    const locked = composeEffectiveBlueprint(
      coreBlueprint(),
      [],
      ['spec.modelClass'],
      TEST_CONTENT_HASH,
    );
    expect(locked.ok).toBe(true);
    if (!locked.ok) {
      return;
    }
    const lockedPatch = composeEffectiveBlueprint(
      coreBlueprint(),
      [{ layer: 'team', patch: { modelClass: 'writer' } }],
      ['spec.modelClass'],
      TEST_CONTENT_HASH,
    );
    expect(lockedPatch.ok).toBe(false);
    if (!lockedPatch.ok) {
      expect(lockedPatch.error.code).toBe('forbidden');
      expect(lockedPatch.error.details?.layer).toBe('team');
    }

    const removeDeny = composeEffectiveBlueprint(
      coreBlueprint(),
      [
        {
          layer: 'org',
          patch: { tools: { shell: { deny: [] } } },
        },
      ],
      [],
      TEST_CONTENT_HASH,
    );
    expect(removeDeny.ok).toBe(false);
    if (!removeDeny.ok) {
      expect(removeDeny.error.code).toBe('forbidden');
      expect(removeDeny.error.details?.path).toBe('spec.tools.shell.deny');
    }
  });

  it('rejects enabling network or adding allow entries while accepting added deny entries', () => {
    const enableNetwork = composeEffectiveBlueprint(
      coreBlueprint(),
      [{ layer: 'org', patch: { tools: { network: true } } }],
      [],
      TEST_CONTENT_HASH,
    );
    expect(enableNetwork.ok).toBe(false);
    if (!enableNetwork.ok) {
      expect(enableNetwork.error.code).toBe('forbidden');
    }

    const addAllow = composeEffectiveBlueprint(
      coreBlueprint(),
      [
        {
          layer: 'org',
          patch: { tools: { shell: { allow: ['rg', 'git diff', 'npm test'] } } },
        },
      ],
      [],
      TEST_CONTENT_HASH,
    );
    expect(addAllow.ok).toBe(false);
    if (!addAllow.ok) {
      expect(addAllow.error.code).toBe('forbidden');
    }

    const addDeny = composeEffectiveBlueprint(
      coreBlueprint(),
      [
        {
          layer: 'org',
          patch: { tools: { shell: { denyAdd: ['rm -rf'] }, network: false } },
        },
      ],
      [],
      TEST_CONTENT_HASH,
    );
    expect(addDeny.ok).toBe(true);
    if (addDeny.ok) {
      expect(addDeny.value.tools.shell.deny).toContain('rm -rf');
      expect(addDeny.value.tools.network).toBe(false);
    }
  });

  it('keeps repo guidance as pointers and records provenance for overrides', () => {
    const result = composeEffectiveBlueprint(
      coreBlueprint(),
      [
        {
          layer: 'repo',
          patch: {
            repoGuidance: ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/ambrosio.mdc'],
            thinking: 'high',
          },
        },
      ],
      [],
      TEST_CONTENT_HASH,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.repoGuidance).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      '.cursor/rules/ambrosio.mdc',
    ]);
    expect(result.value.provenance['spec.thinking']).toEqual({ layer: 'repo' });
    expect(result.value.provenance.repoGuidance).toEqual({ layer: 'repo' });
  });

  it('rejects overlays that touch finer-grained locked tool, skill and rubric keys', () => {
    const lockedNetwork = composeEffectiveBlueprint(
      coreBlueprint(),
      [{ layer: 'org', patch: { tools: { network: false } } }],
      ['spec.tools.network'],
      TEST_CONTENT_HASH,
    );
    expect(lockedNetwork.ok).toBe(false);
    if (!lockedNetwork.ok) {
      expect(lockedNetwork.error.code).toBe('forbidden');
      expect(lockedNetwork.error.details?.path).toBe('spec.tools.network');
    }

    const lockedSkill = composeEffectiveBlueprint(
      coreBlueprint(),
      [{ layer: 'team', patch: { skills: ['skills/extra'] } }],
      ['spec.skills'],
      TEST_CONTENT_HASH,
    );
    expect(lockedSkill.ok).toBe(false);

    const lockedMcp = composeEffectiveBlueprint(
      coreBlueprint(),
      [{ layer: 'org', patch: { tools: { mcp: [] } } }],
      ['spec.tools.mcp'],
      TEST_CONTENT_HASH,
    );
    expect(lockedMcp.ok).toBe(false);
    if (!lockedMcp.ok) {
      expect(lockedMcp.error.details?.path).toBe('spec.tools.mcp');
    }
  });

  it('returns an error without applying a later overlay when an earlier overlay fails', () => {
    const result = composeEffectiveBlueprint(
      coreBlueprint(),
      [
        { layer: 'org', patch: { skills: ['skills/org-only'] } },
        { layer: 'team', patch: { modelClass: 'writer' } },
      ],
      ['spec.modelClass'],
      TEST_CONTENT_HASH,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.layer).toBe('team');
    }
  });

  it('rejects invalid content hashes and repo guidance from non-repo layers', () => {
    const invalidHash = composeEffectiveBlueprint(coreBlueprint(), [], [], '');
    expect(invalidHash.ok).toBe(false);
    if (!invalidHash.ok) {
      expect(invalidHash.error.code).toBe('validation_failed');
    }

    const orgGuidance = composeEffectiveBlueprint(
      coreBlueprint(),
      [{ layer: 'org', patch: { repoGuidance: ['AGENTS.md'] } }],
      [],
      TEST_CONTENT_HASH,
    );
    expect(orgGuidance.ok).toBe(false);
  });
});

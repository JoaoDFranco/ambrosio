// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { BlueprintManifest } from '@ambrosio/schemas';

import { transitionBlueprintStatus, validateBlueprint, type Blueprint } from './blueprint';

const reviewerManifest = {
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
    skills: ['skills/legacy-path-analysis'],
    rubrics: ['rubrics/behaviour-preservation.yaml'],
    context: {
      knowledgeFlavours: ['business-rule', 'metric-definition', 'decision', 'pitfall'],
      scope: 'from-diff',
      maxTokens: 12000,
    },
    tools: {
      shell: { allow: ['rg', 'git diff', 'git log', 'git show'], deny: ['git push', 'gh pr'] },
      mcp: [],
      network: false,
    },
    inputs: { schema: 'schemas/review-bundle.json' },
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
    budgets: { maxTurns: 40, timeoutSec: 900 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

function asDraft(manifest: BlueprintManifest): Blueprint {
  const validated = validateBlueprint(manifest);
  if (!validated.ok) {
    throw new Error('fixture invalid');
  }
  return validated.value;
}

describe('validateBlueprint', () => {
  it('accepts a valid manifest with lane background', () => {
    const result = validateBlueprint({
      ...reviewerManifest,
      spec: { ...reviewerManifest.spec, lane: 'background' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.manifest.spec.lane).toBe('background');
      expect(result.value.status).toBe('draft');
    }
  });

  it('rejects missing lane, unknown model class or non-semver version with validation_failed', () => {
    const missingLane = validateBlueprint({
      ...reviewerManifest,
      spec: { ...reviewerManifest.spec, lane: undefined },
    });
    expect(missingLane.ok).toBe(false);
    if (!missingLane.ok) {
      expect(missingLane.error.code).toBe('validation_failed');
    }

    const unknownClass = validateBlueprint({
      ...reviewerManifest,
      spec: { ...reviewerManifest.spec, modelClass: 'unknown-class' },
    });
    expect(unknownClass.ok).toBe(false);
    if (!unknownClass.ok) {
      expect(unknownClass.error.code).toBe('validation_failed');
    }

    const badVersion = validateBlueprint({
      ...reviewerManifest,
      metadata: { ...reviewerManifest.metadata, version: 'v0.3' },
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('validation_failed');
    }
  });
});

describe('transitionBlueprintStatus', () => {
  it('rejects published to draft with invariant_violated', () => {
    const draft = asDraft(reviewerManifest);
    const published = transitionBlueprintStatus(draft, 'published');
    expect(published.ok).toBe(true);
    if (!published.ok) {
      return;
    }
    const backToDraft = transitionBlueprintStatus(published.value, 'draft');
    expect(backToDraft.ok).toBe(false);
    if (!backToDraft.ok) {
      expect(backToDraft.error.code).toBe('invariant_violated');
    }
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { BLUEPRINT_LANES, BlueprintManifest } from './blueprint-manifest';

const reviewerBlueprint = {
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
};

describe('blueprint-manifest', () => {
  it('validates the example blueprint with required lane interactive', () => {
    expect(Value.Check(BlueprintManifest, reviewerBlueprint)).toBe(true);
    expect(
      Value.Check(BlueprintManifest, {
        ...reviewerBlueprint,
        spec: { ...reviewerBlueprint.spec, lane: 'background' },
      }),
    ).toBe(true);
  });

  it('rejects missing or invalid lane values', () => {
    expect(
      Value.Check(BlueprintManifest, {
        ...reviewerBlueprint,
        spec: {
          modelClass: reviewerBlueprint.spec.modelClass,
          thinking: reviewerBlueprint.spec.thinking,
          runtime: reviewerBlueprint.spec.runtime,
          instructions: reviewerBlueprint.spec.instructions,
          skills: reviewerBlueprint.spec.skills,
          rubrics: reviewerBlueprint.spec.rubrics,
          context: reviewerBlueprint.spec.context,
          tools: reviewerBlueprint.spec.tools,
          inputs: reviewerBlueprint.spec.inputs,
          outputs: reviewerBlueprint.spec.outputs,
          budgets: reviewerBlueprint.spec.budgets,
          evals: reviewerBlueprint.spec.evals,
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(BlueprintManifest, {
        ...reviewerBlueprint,
        spec: { ...reviewerBlueprint.spec, lane: 'batch' },
      }),
    ).toBe(false);
    expect(BLUEPRINT_LANES).toContain('interactive');
  });
});

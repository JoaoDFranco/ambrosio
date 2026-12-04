// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { BlueprintManifest, ModelProfiles } from '@ambrosio/schemas';

import { validateBlueprint } from './blueprint';
import { composeEffectiveBlueprint } from './compose';
import { resolveModel, type ModelClassMapping } from './model-policy';

const TEST_CONTENT_HASH = `sha256:${'0'.repeat(64)}`;

const interactiveManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'planner-ticket',
    version: '1.0.0',
    role: 'planner',
    description: 'Plans implementation work.',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'planner',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: [],
    rubrics: [],
    context: { knowledgeFlavours: [], scope: 'ticket', maxTokens: 8000 },
    tools: { shell: { allow: ['rg'], deny: [] }, mcp: [], network: false },
    inputs: { schema: 'schemas/in.json' },
    outputs: [{ path: 'plan.json', schema: 'schemas/plan.json' }],
    budgets: { maxTurns: 10, timeoutSec: 600 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

const backgroundManifest = {
  ...interactiveManifest,
  metadata: { ...interactiveManifest.metadata, key: 'extractor-background' },
  spec: {
    ...interactiveManifest.spec,
    lane: 'background',
    modelClass: 'writer',
    thinking: 'low',
  },
} satisfies BlueprintManifest;

const profiles: ModelProfiles = {
  jobs: {
    summary: { provider: 'local', model: 'mid-local', fallback: 'cursor', modelClass: 'writer' },
  },
  dataPolicy: {
    allowCode: false,
    allowedClassifications: ['internal'],
    neverSend: ['restricted'],
  },
  providers: {
    local: { baseUrl: 'http://127.0.0.1:11434/v1' },
  },
};

const mapping: ModelClassMapping = {
  planner: { model: 'GPT-5.5', thinkingLevel: 'medium' },
  writer: { model: 'GPT-5.5', thinkingLevel: 'low' },
  'fast-coder': { model: 'Composer 2.5', thinkingLevel: 'medium' },
};

function effectiveFrom(manifest: BlueprintManifest) {
  const validated = validateBlueprint(manifest);
  if (!validated.ok) {
    throw new Error('fixture invalid');
  }
  const composed = composeEffectiveBlueprint(validated.value, [], [], TEST_CONTENT_HASH);
  if (!composed.ok) {
    throw new Error('compose failed');
  }
  return composed.value;
}

describe('resolveModel', () => {
  it('routes interactive blueprints to Cursor and never to a models.yaml profile', () => {
    const effective = effectiveFrom(interactiveManifest);
    const resolved = resolveModel(effective, mapping, profiles);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value.lane).toBe('interactive');
    if (resolved.value.lane !== 'interactive') {
      return;
    }
    expect(resolved.value.runner).toBe('cursor');
    expect(resolved.value.cursorModel).toBe('GPT-5.5');
    expect('profile' in resolved.value).toBe(false);
  });

  it('keeps interactive blueprints on Cursor even when the class has a background profile', () => {
    const writerInteractive = validateBlueprint({
      ...interactiveManifest,
      spec: { ...interactiveManifest.spec, modelClass: 'writer' },
    });
    expect(writerInteractive.ok).toBe(true);
    if (!writerInteractive.ok) {
      return;
    }
    const effective = composeEffectiveBlueprint(writerInteractive.value, [], [], TEST_CONTENT_HASH);
    expect(effective.ok).toBe(true);
    if (!effective.ok) {
      return;
    }
    const resolved = resolveModel(effective.value, mapping, profiles);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value.lane).toBe('interactive');
    if (resolved.value.lane !== 'interactive') {
      return;
    }
    expect(resolved.value.runner).toBe('cursor');
    expect('profile' in resolved.value).toBe(false);
  });

  it('uses a background profile when mapped and falls back to Cursor with fallback true when not', () => {
    const withProfile = resolveModel(effectiveFrom(backgroundManifest), mapping, profiles);
    expect(withProfile.ok).toBe(true);
    if (!withProfile.ok) {
      return;
    }
    expect(withProfile.value.lane).toBe('background');
    if (withProfile.value.lane !== 'background' || !('profile' in withProfile.value)) {
      return;
    }
    expect(withProfile.value.profile.model).toBe('mid-local');

    const unmappedBackground = validateBlueprint({
      ...backgroundManifest,
      spec: { ...backgroundManifest.spec, modelClass: 'fast-coder' },
    });
    expect(unmappedBackground.ok).toBe(true);
    if (!unmappedBackground.ok) {
      return;
    }
    const composed = composeEffectiveBlueprint(unmappedBackground.value, [], [], TEST_CONTENT_HASH);
    expect(composed.ok).toBe(true);
    if (!composed.ok) {
      return;
    }
    const fallback = resolveModel(composed.value, mapping, profiles);
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) {
      return;
    }
    expect(fallback.value.lane).toBe('background');
    if (fallback.value.lane !== 'background') {
      return;
    }
    expect('fallback' in fallback.value && fallback.value.fallback).toBe(true);
    if ('cursorModel' in fallback.value) {
      expect(fallback.value.cursorModel).toBe('Composer 2.5');
    }
  });

  it('uses blueprint thinking ahead of the class mapping and fails closed on unknown classes', () => {
    const highThinking = validateBlueprint({
      ...interactiveManifest,
      spec: { ...interactiveManifest.spec, thinking: 'high' },
    });
    expect(highThinking.ok).toBe(true);
    if (!highThinking.ok) {
      return;
    }
    const composed = composeEffectiveBlueprint(highThinking.value, [], [], TEST_CONTENT_HASH);
    expect(composed.ok).toBe(true);
    if (!composed.ok) {
      return;
    }
    const resolved = resolveModel(composed.value, mapping, profiles);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value.thinking).toBe('high');

    const unknownClass = composeEffectiveBlueprint(
      {
        manifest: {
          ...interactiveManifest,
          spec: { ...interactiveManifest.spec, modelClass: 'not-a-class' as 'planner' },
        },
        status: 'draft',
      },
      [],
      [],
      TEST_CONTENT_HASH,
    );
    expect(unknownClass.ok).toBe(true);
    if (!unknownClass.ok) {
      return;
    }
    const failed = resolveModel(unknownClass.value, mapping, profiles);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('validation_failed');
    }

    const noMappingBackground = validateBlueprint({
      ...backgroundManifest,
      spec: { ...backgroundManifest.spec, modelClass: 'verifier' },
    });
    expect(noMappingBackground.ok).toBe(true);
    if (!noMappingBackground.ok) {
      return;
    }
    const backgroundEffective = composeEffectiveBlueprint(
      noMappingBackground.value,
      [],
      [],
      TEST_CONTENT_HASH,
    );
    expect(backgroundEffective.ok).toBe(true);
    if (!backgroundEffective.ok) {
      return;
    }
    const noFallback = resolveModel(backgroundEffective.value, mapping, profiles);
    expect(noFallback.ok).toBe(false);
    if (!noFallback.ok) {
      expect(noFallback.error.code).toBe('validation_failed');
    }
  });
});

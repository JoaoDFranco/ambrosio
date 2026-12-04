// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { BlueprintManifest } from '@ambrosio/schemas';

import {
  blueprintContentHash,
  effectiveBlueprintHash,
  pinBlueprint,
  verifyPin,
} from './content-hash';
import { validateBlueprint } from './blueprint';
import { composeEffectiveBlueprint } from './compose';

const manifest = {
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

describe('blueprintContentHash', () => {
  it('is identical for permuted file order and changes on a one-byte edit', () => {
    const filesA = [
      { path: 'instructions.md', content: 'Role prompt\n' },
      { path: 'skills/a/SKILL.md', content: 'skill a' },
    ];
    const filesB = [
      { path: 'skills/a/SKILL.md', content: 'skill a' },
      { path: 'instructions.md', content: 'Role prompt\n' },
    ];
    const hashA = blueprintContentHash(manifest, filesA);
    const hashB = blueprintContentHash(manifest, filesB);
    expect(hashA.ok).toBe(true);
    expect(hashB.ok).toBe(true);
    if (!hashA.ok || !hashB.ok) {
      return;
    }
    expect(hashA.value).toBe(hashB.value);
    expect(hashA.value.startsWith('sha256:')).toBe(true);

    const changed = blueprintContentHash(manifest, [
      { path: 'instructions.md', content: 'Role prompt.\n' },
      { path: 'skills/a/SKILL.md', content: 'skill a' },
    ]);
    expect(changed.ok).toBe(true);
    if (!changed.ok) {
      return;
    }
    expect(changed.value).not.toBe(hashA.value);
  });

  it('sorts paths by code unit order and rejects duplicate paths', () => {
    const punctuated = blueprintContentHash(manifest, [
      { path: 'Z-file.md', content: 'z' },
      { path: 'a-file.md', content: 'a' },
      { path: '_file.md', content: 'underscore' },
    ]);
    expect(punctuated.ok).toBe(true);
    if (!punctuated.ok) {
      return;
    }

    const reversedInput = blueprintContentHash(manifest, [
      { path: '_file.md', content: 'underscore' },
      { path: 'Z-file.md', content: 'z' },
      { path: 'a-file.md', content: 'a' },
    ]);
    expect(reversedInput.ok).toBe(true);
    if (!reversedInput.ok) {
      return;
    }
    expect(reversedInput.value).toBe(punctuated.value);

    const duplicate = blueprintContentHash(manifest, [
      { path: 'instructions.md', content: 'one' },
      { path: 'instructions.md', content: 'two' },
    ]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('validation_failed');
    }
  });
});

describe('verifyPin', () => {
  it('returns stale when the effective hash changes after an overlay edit', () => {
    const validated = validateBlueprint(manifest);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const contentHash = blueprintContentHash(manifest, [
      { path: 'instructions.md', content: 'Role prompt\n' },
    ]);
    expect(contentHash.ok).toBe(true);
    if (!contentHash.ok) {
      return;
    }
    const initial = composeEffectiveBlueprint(validated.value, [], [], contentHash.value);
    expect(initial.ok).toBe(true);
    if (!initial.ok) {
      return;
    }
    const pin = pinBlueprint(initial.value);
    expect(pin.effectiveHash).toBe(effectiveBlueprintHash(initial.value));

    const stillValid = verifyPin(pin, initial.value);
    expect(stillValid.ok).toBe(true);

    const edited = composeEffectiveBlueprint(
      validated.value,
      [{ layer: 'team', patch: { thinking: 'high' } }],
      [],
      contentHash.value,
    );
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const stale = verifyPin(pin, edited.value);
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('stale');
    }
  });

  it('returns stale when only the content hash differs', () => {
    const validated = validateBlueprint(manifest);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const originalFiles = [{ path: 'instructions.md', content: 'Role prompt\n' }];
    const contentHash = blueprintContentHash(manifest, originalFiles);
    expect(contentHash.ok).toBe(true);
    if (!contentHash.ok) {
      return;
    }
    const initial = composeEffectiveBlueprint(validated.value, [], [], contentHash.value);
    expect(initial.ok).toBe(true);
    if (!initial.ok) {
      return;
    }
    const pin = pinBlueprint(initial.value);

    const driftedHash = blueprintContentHash(manifest, [
      { path: 'instructions.md', content: 'Role prompt.\n' },
    ]);
    expect(driftedHash.ok).toBe(true);
    if (!driftedHash.ok) {
      return;
    }
    const sameEffective = composeEffectiveBlueprint(validated.value, [], [], driftedHash.value);
    expect(sameEffective.ok).toBe(true);
    if (!sameEffective.ok) {
      return;
    }
    const stale = verifyPin(pin, sameEffective.value);
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('stale');
    }
  });
});

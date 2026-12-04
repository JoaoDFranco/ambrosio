// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { createUnit, type CreateUnitInput } from './unit';

const baseInput: CreateUnitInput = {
  workspaceId: 'ws-1',
  key: 'acme/analytics/email/missing-pixel-outcome',
  flavour: 'business-rule',
  dok: 1,
  confidence: 'supported',
  classification: 'internal',
  halfLife: 'medium',
  scope: { domains: ['analytics'], concepts: [], repos: [] },
  body: {
    rule: 'Legacy open-rate semantics apply when the outcome field is missing.',
    rationale: 'Pre-enablement events omit the field.',
    enforcementPoints: [],
    exceptions: [],
  },
};

function sequentialIds(): { next(): string } {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

const fixedClock = { now: (): Date => new Date('2026-03-28T12:00:00.000Z') };

describe('createUnit', () => {
  it('rejects restricted classification and accepts a valid business-rule unit', () => {
    const restricted = createUnit(
      { ...baseInput, classification: 'restricted' },
      sequentialIds(),
      fixedClock,
    );
    expect(restricted.ok).toBe(false);
    if (!restricted.ok) {
      expect(restricted.error.code).toBe('validation_failed');
    }

    const created = createUnit(baseInput, sequentialIds(), fixedClock);
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.value.status).toBe('proposed');
      expect(created.value.flavour).toBe('business-rule');
      expect(created.value.dok).toBe(1);
    }
  });

  it('requires null dok for question flavour and dok one to four for other flavours', () => {
    const questionOk = createUnit(
      {
        ...baseInput,
        flavour: 'question',
        dok: null,
        body: { question: 'What is the open-rate rule?', whyItMatters: 'Analytics' },
      },
      sequentialIds(),
      fixedClock,
    );
    expect(questionOk.ok).toBe(true);

    const questionWithDok = createUnit(
      { ...baseInput, flavour: 'question', dok: 2, body: { question: 'Why?' } },
      sequentialIds(),
      fixedClock,
    );
    expect(questionWithDok.ok).toBe(false);

    const ruleWithoutDok = createUnit({ ...baseInput, dok: null }, sequentialIds(), fixedClock);
    expect(ruleWithoutDok.ok).toBe(false);
  });

  it('rejects skill frontmatter and bag reference payloads with validation_failed', () => {
    const skillPayload = createUnit(
      {
        ...baseInput,
        body: {
          name: 'review-helper',
          description: 'Reviews diffs',
          instructions: 'Read the diff first.',
        },
      },
      sequentialIds(),
      fixedClock,
    );
    expect(skillPayload.ok).toBe(false);
    if (!skillPayload.ok) {
      expect(skillPayload.error.code).toBe('validation_failed');
    }

    const explicitSkill = createUnit(
      { ...baseInput, kind: 'skill', body: { steps: ['one'] } },
      sequentialIds(),
      fixedClock,
    );
    expect(explicitSkill.ok).toBe(false);

    const bagReference = createUnit(
      {
        ...baseInput,
        body: {
          kind: 'convention',
          pointers: [{ kind: 'code', repo: 'org/repo', path: 'src/a.ts', sha: 'a'.repeat(40) }],
          agents: ['reviewer'],
          weight: 0.5,
        },
      },
      sequentialIds(),
      fixedClock,
    );
    expect(bagReference.ok).toBe(false);
  });

  it('rejects empty keys, invalid dok, and validity windows where validTo precedes validFrom', () => {
    const emptyKey = createUnit({ ...baseInput, key: '   ' }, sequentialIds(), fixedClock);
    expect(emptyKey.ok).toBe(false);

    const badDok = createUnit({ ...baseInput, dok: 5 as 1 }, sequentialIds(), fixedClock);
    expect(badDok.ok).toBe(false);

    const window = createUnit(
      {
        ...baseInput,
        validFrom: '2026-04-01T00:00:00.000Z',
        validTo: '2026-03-01T00:00:00.000Z',
      },
      sequentialIds(),
      fixedClock,
    );
    expect(window.ok).toBe(false);
  });
});

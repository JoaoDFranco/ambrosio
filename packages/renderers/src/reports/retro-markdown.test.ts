// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import { renderRetrospectiveMarkdown } from './retro-markdown';

const fiveLines = ['One', 'Two', 'Three', 'Four', 'Five'] as const;

describe('renderRetrospectiveMarkdown', () => {
  it('renders retrospective sections in order with cited units as key@rN', () => {
    const result = renderRetrospectiveMarkdown({
      whatHappened: [...fiveLines],
      deviations: [{ description: 'Skipped spike', reason: 'Timebox' }],
      knowledgeUsed: ['analytics/open-rate@r2'],
      knowledgeMissing: ['flag rollout timeline'],
      proposals: ['Add rubric for migrations'],
      studyPlanItems: ['Read ClickHouse docs'],
      followUpTicketDrafts: ['Clean up metrics naming'],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const happened = result.value.indexOf('## What happened');
    const deviations = result.value.indexOf('## Deviations from the plan and why');
    const used = result.value.indexOf('## Knowledge used');
    expect(happened).toBeLessThan(deviations);
    expect(deviations).toBeLessThan(used);
    expect(result.value).toContain('- analytics/open-rate@r2');
  });

  it('rejects a summary that is not exactly five lines', () => {
    const result = renderRetrospectiveMarkdown({
      whatHappened: ['Only one line'],
      deviations: [],
      knowledgeUsed: [],
      knowledgeMissing: [],
      proposals: [],
      studyPlanItems: [],
      followUpTicketDrafts: [],
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('renders human reflections in a separate section only when present', () => {
    const without = renderRetrospectiveMarkdown({
      whatHappened: [...fiveLines],
      deviations: [],
      knowledgeUsed: [],
      knowledgeMissing: [],
      proposals: [],
      studyPlanItems: [],
      followUpTicketDrafts: [],
    });
    const withReflections = renderRetrospectiveMarkdown({
      whatHappened: [...fiveLines],
      deviations: [],
      knowledgeUsed: [],
      knowledgeMissing: [],
      proposals: [],
      studyPlanItems: [],
      followUpTicketDrafts: [],
      myReflections: 'Would batch the reviews earlier.',
    });
    expect(isOk(without)).toBe(true);
    expect(isOk(withReflections)).toBe(true);
    if (!isOk(without) || !isOk(withReflections)) {
      return;
    }
    expect(without.value).not.toContain('## My reflections');
    expect(withReflections.value).toContain('## My reflections');
    expect(withReflections.value).toContain('Would batch the reviews earlier.');
  });
});

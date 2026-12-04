// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  countInlineTriageDecisions,
  markAlreadyRaised,
  nitFindingsForSummary,
  triageFinding,
} from './triage';

describe('colleague triage', () => {
  it('findings already raised by a person or bot are marked already_raised and never drafted', () => {
    const findings = markAlreadyRaised(
      [{ id: 'f1', severity: 'important', path: 'a.ts', line: 10 }],
      [{ path: 'a.ts', line: 10, authorKind: 'bot' }],
    );
    const finding = findings[0];
    expect(finding?.disposition).toBe('already_raised');
    if (finding === undefined) {
      return;
    }

    const triaged = triageFinding(finding, 'post', {
      commentBudget: 5,
      inlineCount: 0,
    });
    expect(triaged.ok).toBe(false);
  });

  it('post and edit decisions beyond the comment budget are rejected while nits go to the summary', () => {
    const important = {
      id: 'f2',
      severity: 'important' as const,
      path: 'b.ts',
      line: 4,
    };
    const first = triageFinding(important, 'post', { commentBudget: 1, inlineCount: 0 });
    expect(first.ok).toBe(true);

    const second = triageFinding(
      { id: 'f3', severity: 'important', path: 'c.ts', line: 8 },
      'edit',
      { commentBudget: 1, inlineCount: 1 },
    );
    expect(second.ok).toBe(false);

    const nit = triageFinding({ id: 'f4', severity: 'nit', path: 'd.ts', line: 2 }, 'post', {
      commentBudget: 1,
      inlineCount: 1,
    });
    expect(nit.ok).toBe(true);
    if (nit.ok) {
      const listed = nitFindingsForSummary([nit.value]);
      expect(listed).toHaveLength(1);
      expect(countInlineTriageDecisions([nit.value])).toBe(0);
    }
  });
});

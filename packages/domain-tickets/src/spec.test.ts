// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  FlavourRegistry,
  buildTicketSpec,
  confirmSpecVersion,
  newSpecVersion,
  requireConfirmed,
  resolveFlavour,
} from '@ambrosio/domain-tickets';

const spikeFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: { key: 'core/spike', version: '1.0.0' },
  spec: {
    target: { kind: 'Spike', requiredFields: ['components', 'estimate'] },
    title: { style: 'imperative', prefix: '[Spike] ', maxLength: 120 },
    sections: [
      { key: 'goal', heading: 'Goal', required: true, format: 'paragraph' as const },
      { key: 'background', heading: 'Background', required: true, format: 'paragraph' as const },
      {
        key: 'investigation_areas',
        heading: 'Investigation areas',
        required: true,
        format: 'bullets' as const,
      },
      { key: 'deliverables', heading: 'Deliverables', required: true, format: 'bullets' as const },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist' as const,
      },
      { key: 'references', heading: 'References', required: false, format: 'links' as const },
      { key: 'timebox', heading: 'Timebox', required: true, format: 'short' as const },
    ],
    rules: ['title-is-imperative'],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'spike',
  },
};

function resolvedSpike() {
  const registry = FlavourRegistry.build([spikeFlavour]);
  if (!registry.ok) {
    throw new Error('registry failed');
  }
  const resolved = resolveFlavour(registry.value, 'core/spike');
  if (!resolved.ok) {
    throw new Error('resolve failed');
  }
  return resolved.value;
}

describe('buildTicketSpec', () => {
  it('builds a studio spec with schema ambrosio.ticket/spike@1 and numbered acceptance criteria ids', () => {
    const built = buildTicketSpec(resolvedSpike(), {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: {
        provider: 'local_md',
        container: 'DEMO',
        kind: 'Spike',
        parentKey: 'DEMO-100',
      },
      title: '[Spike] Validate local streaming',
      sections: {
        goal: 'Confirm event streaming.',
        background: 'Local runs need console output.',
        investigation_areas: ['SDK wiring'],
        deliverables: ['Written summary of paths'],
        acceptance_criteria: [
          { text: 'Events stream to the console.' },
          { text: 'Run uses a worktree.' },
        ],
        timebox: 'Two days',
      },
      references: [{ kind: 'ku', ref: 'feature-flag@r1' }],
      classification: 'internal',
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.value.schema).toBe('ambrosio.ticket/spike@1');
      expect(built.value.origin).toBe('studio');
      const ac = built.value.sections.acceptance_criteria;
      expect(Array.isArray(ac)).toBe(true);
      if (Array.isArray(ac) && typeof ac[0] === 'object' && ac[0] !== null) {
        expect(ac[0].id).toBe('ac1');
        if (typeof ac[1] === 'object' && ac[1] !== null) {
          expect(ac[1].id).toBe('ac2');
        }
      }
      expect(built.value.sections.references).toBeUndefined();
    }
  });

  it('builds imported specs with per-section sources and omits empty optional sections', () => {
    const built = buildTicketSpec(resolvedSpike(), {
      origin: 'imported',
      source: { issue: 'DEMO-42', snapshot: 'snap-1' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: 'Imported spike title',
      sections: {
        goal: {
          value: 'Imported goal',
          sources: [{ kind: 'field', ref: 'description' }],
        },
        background: {
          value: 'Imported background',
          sources: [{ kind: 'comment', ref: 'comment-1' }],
        },
        investigation_areas: {
          value: ['Area one'],
          sources: [{ kind: 'field', ref: 'custom-1' }],
        },
        deliverables: {
          value: ['Summary note'],
          sources: [{ kind: 'history', ref: 'hist-1' }],
        },
        acceptance_criteria: {
          value: [{ id: 'ac1', text: 'Criterion one' }],
          sources: [{ kind: 'answer', ref: 'ans-1' }],
        },
        timebox: {
          value: 'One day',
          sources: [{ kind: 'field', ref: 'custom-timebox' }],
        },
      },
      references: [],
      classification: 'internal',
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect('draftId' in built.value).toBe(false);
      expect(built.value.origin).toBe('imported');
      if (built.value.origin === 'imported') {
        expect(built.value.source).toEqual({ issue: 'DEMO-42', snapshot: 'snap-1' });
      }
      expect(built.value.sections.references).toBeUndefined();
      const goal = built.value.sections.goal;
      expect(goal).toBeDefined();
      if (goal !== undefined && typeof goal === 'object' && goal !== null && 'sources' in goal) {
        expect(goal.sources.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('buildTicketSpec validation', () => {
  it('rejects unknown section keys, missing required sections and blank acceptance criteria', () => {
    const resolved = resolvedSpike();
    const unknownKey = buildTicketSpec(resolved, {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] Title',
      sections: {
        goal: 'Goal',
        background: 'Background',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [{ text: 'Done' }],
        timebox: 'One day',
        not_in_flavour: 'unexpected',
      },
      references: [],
      classification: 'internal',
    });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) {
      expect(unknownKey.error.code).toBe('validation_failed');
    }

    const missingRequired = buildTicketSpec(resolved, {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] Title',
      sections: {
        goal: 'Goal',
        background: 'Background',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [{ text: 'Done' }],
      },
      references: [],
      classification: 'internal',
    });
    expect(missingRequired.ok).toBe(false);
    if (!missingRequired.ok) {
      expect(missingRequired.error.code).toBe('validation_failed');
    }

    const emptyRequired = buildTicketSpec(resolved, {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] Title',
      sections: {
        goal: 'Goal',
        background: 'Background',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [{ text: 'Done' }],
        timebox: '   ',
      },
      references: [],
      classification: 'internal',
    });
    expect(emptyRequired.ok).toBe(false);
    if (!emptyRequired.ok) {
      expect(emptyRequired.error.code).toBe('validation_failed');
    }

    const blankCriterion = buildTicketSpec(resolved, {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] Title',
      sections: {
        goal: 'Goal',
        background: 'Background',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [{ text: 'Valid' }, { text: '   ' }],
        timebox: 'One day',
      },
      references: [],
      classification: 'internal',
    });
    expect(blankCriterion.ok).toBe(false);
    if (!blankCriterion.ok) {
      expect(blankCriterion.error.code).toBe('validation_failed');
    }
  });

  it('assigns positional acceptance criterion ids and preserves draft sources', () => {
    const built = buildTicketSpec(resolvedSpike(), {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] Title',
      sections: {
        goal: 'Goal',
        background: 'Background',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [
          { id: 'ac9', text: 'First', sources: ['answer:q1'] },
          { id: 'ac9', text: 'Second' },
        ],
        timebox: 'One day',
      },
      references: [],
      classification: 'internal',
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      const ac = built.value.sections.acceptance_criteria;
      expect(Array.isArray(ac)).toBe(true);
      if (Array.isArray(ac)) {
        const first = ac[0];
        const second = ac[1];
        if (typeof first === 'object' && first !== null) {
          expect(first.id).toBe('ac1');
          if ('sources' in first) {
            expect(first.sources).toEqual(['answer:q1']);
          }
        }
        if (typeof second === 'object' && second !== null) {
          expect(second.id).toBe('ac2');
        }
      }
    }
  });
});

describe('spec versioning', () => {
  it('requires confirmation before agent use and hashes content changes', () => {
    const first = buildTicketSpec(resolvedSpike(), {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] First title',
      sections: {
        goal: 'Goal text',
        background: 'Background text',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [{ text: 'Done when true' }],
        timebox: 'One day',
      },
      references: [],
      classification: 'internal',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const versionOne = newSpecVersion(undefined, first.value);
    const unconfirmed = requireConfirmed(versionOne);
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) {
      expect(unconfirmed.error.code).toBe('precondition_failed');
    }
    const confirmed = confirmSpecVersion(versionOne, 'owner', {
      now: () => new Date('2026-10-31T12:00:00.000Z'),
    });
    expect(requireConfirmed(confirmed).ok).toBe(true);

    const second = buildTicketSpec(resolvedSpike(), {
      origin: 'studio',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: '[Spike] Changed title',
      sections: {
        goal: 'Goal text',
        background: 'Background text',
        investigation_areas: ['Area'],
        deliverables: ['Deliverable'],
        acceptance_criteria: [{ text: 'Done when true' }],
        timebox: 'One day',
      },
      references: [],
      classification: 'internal',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const versionTwo = newSpecVersion(confirmed, second.value);
    expect(versionTwo.version).toBe(2);
    expect(versionTwo.contentHash).not.toBe(versionOne.contentHash);
  });
});

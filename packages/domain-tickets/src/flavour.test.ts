// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { FlavourRegistry, normaliseFlavourKey, validateFlavour } from '@ambrosio/domain-tickets';

const spikeFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: {
    key: 'core/spike',
    version: '1.0.0',
    description: 'Time-boxed investigation that ends in a written answer and broken-out tickets.',
  },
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
    rules: [
      'title-is-imperative',
      'acceptance-criteria-are-checklist',
      'one-testable-item-per-line',
      'deliverables-include-written-summary',
      'no-placeholder-text',
      'has-estimate',
    ],
    granularity: {
      maxAcceptanceCriteria: 8,
      splitWhen: ['multiple-deployables', 'multiple-team-dependencies'],
    },
    writer: { blueprint: 'ticket-writer', exemplars: ['exemplars/spike-01.json'] },
    workflow: 'spike',
  },
};

describe('validateFlavour', () => {
  it('validates the spike flavour configuration', () => {
    const result = validateFlavour(spikeFlavour);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.metadata.key).toBe('core/spike');
    }
  });

  it('rejects invalid key namespaces and duplicate key@version entries', () => {
    const normalised = normaliseFlavourKey('spike');
    expect(normalised.ok).toBe(true);
    if (normalised.ok) {
      expect(normalised.value).toBe('core/spike');
    }
    const badKey = normaliseFlavourKey('UPPER/task');
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('validation_failed');
    }

    const first = FlavourRegistry.build([spikeFlavour]);
    expect(first.ok).toBe(true);
    const duplicate = FlavourRegistry.build([spikeFlavour, spikeFlavour]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('conflict');
    }
  });
});

describe('FlavourRegistry lookups', () => {
  it('returns not_found for missing get and latest entries', () => {
    const built = FlavourRegistry.build([spikeFlavour]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const missingVersion = built.value.get('core/spike', '9.9.9');
    expect(missingVersion.ok).toBe(false);
    if (!missingVersion.ok) {
      expect(missingVersion.error.code).toBe('not_found');
    }
    const missingKey = built.value.latest('core/unknown');
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('not_found');
    }
  });
});

describe('FlavourRegistry.groupByProfile', () => {
  it('lists flavours for the active profile before other profiles', () => {
    const teamTask = {
      ...spikeFlavour,
      metadata: { key: 'team-a/task', version: '1.0.0' },
      spec: {
        ...spikeFlavour.spec,
        target: { kind: 'Task' },
      },
    };
    const built = FlavourRegistry.build([spikeFlavour, teamTask]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const grouped = built.value.groupByProfile('team-a');
    const order = [...grouped.keys()];
    expect(order[0]).toBe('team-a');
    expect(order).toContain('core');
  });
});

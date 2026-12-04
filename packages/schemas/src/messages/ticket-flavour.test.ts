// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { FeatureFlagPlanSectionSchema, TicketFlavour } from './ticket-flavour';

const spikeFlavour = {
  apiVersion: 'ambrosio/v1',
  kind: 'TicketFlavour',
  metadata: {
    key: 'spike',
    version: '1.0.0',
    extends: 'base-ticket',
    description: 'Time-boxed investigation that ends in a written answer and broken-out tickets.',
  },
  spec: {
    target: { kind: 'Spike', requiredFields: ['components', 'estimate'] },
    title: { style: 'imperative', prefix: '[Spike] ', maxLength: 120 },
    sections: [
      {
        key: 'goal',
        heading: 'Goal',
        required: true,
        format: 'paragraph',
        guidance: 'One or two sentences: the question this spike answers and why it matters now.',
      },
      { key: 'background', heading: 'Background', required: true, format: 'paragraph' },
      {
        key: 'investigation_areas',
        heading: 'Investigation areas',
        required: true,
        format: 'bullets',
      },
      {
        key: 'deliverables',
        heading: 'Deliverables',
        required: true,
        format: 'bullets',
        guidance:
          'Written summary of impacted code paths; broken-out tickets with T-shirt sizes; open questions and dependencies.',
      },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist',
      },
      { key: 'references', heading: 'References', required: false, format: 'links' },
      { key: 'timebox', heading: 'Timebox', required: true, format: 'short' },
    ],
    rules: [
      'title-is-imperative',
      'acceptance-criteria-are-checklist',
      'one-testable-item-per-line',
      'deliverables-include-written-summary',
      'no-placeholder-text',
    ],
    granularity: {
      maxAcceptanceCriteria: 8,
      splitWhen: ['multiple-deployables', 'multiple-team-dependencies'],
    },
    writer: { blueprint: 'ticket-writer', exemplars: ['exemplars/spike-01.json'] },
    workflow: 'spike',
  },
};

describe('ticket-flavour', () => {
  it('validates the spike flavour', () => {
    expect(Value.Check(TicketFlavour, spikeFlavour)).toBe(true);
  });

  it('validates board by name and workflow null for writing-only flavours', () => {
    expect(
      Value.Check(TicketFlavour, {
        ...spikeFlavour,
        spec: {
          ...spikeFlavour.spec,
          target: { ...spikeFlavour.spec.target, board: { name: 'Ana Apps' } },
          workflow: null,
        },
      }),
    ).toBe(true);
  });

  it('rejects standard sections missing both required and requiredWhen', () => {
    expect(
      Value.Check(TicketFlavour, {
        ...spikeFlavour,
        spec: {
          ...spikeFlavour.spec,
          sections: [{ key: 'goal', heading: 'Goal', format: 'paragraph' }],
        },
      }),
    ).toBe(false);
  });

  it('rejects standard sections with both required and requiredWhen', () => {
    expect(
      Value.Check(TicketFlavour, {
        ...spikeFlavour,
        spec: {
          ...spikeFlavour.spec,
          sections: [
            {
              key: 'goal',
              heading: 'Goal',
              required: true,
              requiredWhen: 'always',
              format: 'paragraph',
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it('preserves the featureFlagPlan id field', () => {
    const section = {
      id: 'featureFlagPlan',
      requiredWhen: 'changesUserVisibleBehaviour || touchesHotPath || changesDataSemantics',
      fields: ['flagName', 'type', 'scope', 'default', 'rolloutSteps', 'cleanupTicket'],
    };
    expect(Value.Check(FeatureFlagPlanSectionSchema, section)).toBe(true);
    expect(
      Value.Check(TicketFlavour, {
        ...spikeFlavour,
        metadata: { ...spikeFlavour.metadata, key: 'demo-team/task', extends: 'core/task' },
        spec: {
          ...spikeFlavour.spec,
          target: { kind: 'Task', board: { id: null }, iteration: { allowBacklog: false } },
          sections: [section],
          policyBundles: ['good-code', 'feature-flags', 'analytics-correctness'],
        },
      }),
    ).toBe(true);
  });
});

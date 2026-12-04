// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { FlavourRegistry, resolveFlavour } from '@ambrosio/domain-tickets';
import type { TicketSpec } from '@ambrosio/schemas';

import { checkWritingStandard, MAX_SENTENCE_WORDS } from './writing-standard';

const spikeFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: { key: 'core/spike', version: '1.0.0' },
  spec: {
    target: { kind: 'Spike' },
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
    rules: [],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'spike',
  },
};

const taskWithFeatureFlag = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: { key: 'core/task', version: '1.0.0' },
  spec: {
    target: { kind: 'Task' },
    title: { style: 'imperative', maxLength: 120 },
    sections: [
      {
        key: 'goal_or_background',
        heading: 'Goal or Background',
        required: true,
        format: 'paragraph' as const,
      },
      { key: 'scope', heading: 'Scope', required: true, format: 'bullets' as const },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist' as const,
      },
      {
        id: 'featureFlagPlan' as const,
        requiredWhen: 'changesUserVisibleBehaviour',
        fields: ['flagName', 'type', 'scope', 'default', 'rolloutSteps', 'cleanupTicket'],
      },
    ],
    rules: [],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'feature-task',
  },
};

function resolvedTask() {
  const registry = FlavourRegistry.build([taskWithFeatureFlag]);
  if (!registry.ok) {
    throw new Error('registry failed');
  }
  const resolved = resolveFlavour(registry.value, 'core/task');
  if (!resolved.ok) {
    throw new Error('resolve failed');
  }
  return resolved.value;
}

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

function orderedSpikeSpec(sections: TicketSpec['sections']): TicketSpec {
  return {
    schema: 'ambrosio.ticket/spike@1',
    draftId: '018f1234-5678-7890-abcd-ef1234567890',
    origin: 'studio',
    flavour: { key: 'core/spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title: '[Spike] Validate streaming',
    sections,
    references: [],
    classification: 'internal',
  } as TicketSpec;
}

describe('checkWritingStandard placeholders', () => {
  it('flags TBD and ellipsis placeholder text with the section key', () => {
    const resolved = resolvedSpike();
    const withTbd = checkWritingStandard(
      orderedSpikeSpec({
        goal: 'TBD',
        background: 'Known context.',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(withTbd.results.some((issue) => issue.path === 'sections.goal')).toBe(true);

    const withEllipsis = checkWritingStandard(
      orderedSpikeSpec({
        goal: 'Answer the question.',
        background: 'More to follow...',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(withEllipsis.results.some((issue) => issue.path === 'sections.background')).toBe(true);
  });
});

describe('checkWritingStandard section order and optional sections', () => {
  it('errors on sections out of flavour order, wrong headings, and empty optional sections', () => {
    const resolved = resolvedSpike();
    const wrongOrder = checkWritingStandard(
      orderedSpikeSpec({
        background: 'Comes first.',
        goal: 'Should follow background in flavour order.',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(wrongOrder.results.some((issue) => issue.path === 'sections.background')).toBe(true);

    const wrongHeading = checkWritingStandard(
      orderedSpikeSpec({
        goal: '# Wrong heading\nBody text.',
        background: 'Known context.',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(wrongHeading.results.some((issue) => issue.path === 'sections.goal')).toBe(true);

    const emptyOptional = checkWritingStandard(
      orderedSpikeSpec({
        goal: 'Answer the question.',
        background: 'Known context.',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        references: [],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(emptyOptional.results.some((issue) => issue.path === 'sections.references')).toBe(true);
  });

  it('accepts a markdown heading that matches the flavour heading text', () => {
    const resolved = resolvedSpike();
    const matching = checkWritingStandard(
      orderedSpikeSpec({
        goal: '# Goal\nAnswer the question.',
        background: 'Known context.',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(matching.results.some((issue) => issue.path === 'sections.goal')).toBe(false);
  });
});

describe('checkWritingStandard featureFlagPlan section', () => {
  it('does not report featureFlagPlan as an undeclared section', () => {
    const resolved = resolvedTask();
    const report = checkWritingStandard(
      {
        schema: 'ambrosio.ticket/task@1',
        draftId: '018f1234-5678-7890-abcd-ef1234567890',
        origin: 'studio',
        flavour: { key: 'core/task', version: '1.0.0' },
        target: { provider: 'local_md', container: 'DEMO', kind: 'Task' },
        title: 'Ship behind a flag',
        sections: {
          goal_or_background: 'User-visible change.',
          scope: ['Handler'],
          acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
          featureFlagPlan: {
            flagName: 'demo',
            type: 'project',
            scope: 'handler',
            default: 'off',
            rolloutSteps: ['Enable in staging'],
            cleanupTicket: 'follow-up cleanup task',
          },
        },
        references: [],
        classification: 'internal',
      } as unknown as TicketSpec,
      resolved,
    );
    expect(
      report.results.some((issue) => issue.message.includes('featureFlagPlan is not declared')),
    ).toBe(false);
  });
});

describe('checkWritingStandard sentence length', () => {
  it('warns when a sentence exceeds the configured word limit', () => {
    const resolved = resolvedSpike();
    const longSentence = Array.from(
      { length: MAX_SENTENCE_WORDS + 5 },
      (_, index) => `word${String(index)}`,
    ).join(' ');
    const report = checkWritingStandard(
      orderedSpikeSpec({
        goal: `${longSentence}.`,
        background: 'Known context.',
        investigation_areas: ['Area'],
        deliverables: ['Written summary'],
        acceptance_criteria: [{ id: 'ac1', text: 'Done.' }],
        timebox: 'One day',
      }),
      resolved,
    );
    expect(report.results.some((issue) => issue.severity === 'warning')).toBe(true);
  });
});

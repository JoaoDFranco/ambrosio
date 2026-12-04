// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { FlavourRegistry, resolveFlavour } from '@ambrosio/domain-tickets';
import type { TicketSpec } from '@ambrosio/schemas';

import { DEFAULT_MAX_ACCEPTANCE_CRITERIA, validateTicket } from './validation';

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
        requiredWhen: 'changesUserVisibleBehaviour || touchesHotPath || changesDataSemantics',
        fields: ['flagName', 'type', 'scope', 'default', 'rolloutSteps', 'cleanupTicket'],
      },
    ],
    rules: ['title-is-imperative'],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'feature-task',
  },
};

const storyFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: { key: 'core/story', version: '1.0.0' },
  spec: {
    target: { kind: 'Story' },
    title: { style: 'imperative', maxLength: 120 },
    sections: [
      { key: 'background', heading: 'Background', required: true, format: 'paragraph' as const },
      {
        key: 'proposed_solution',
        heading: 'Proposed solution',
        required: true,
        format: 'paragraph' as const,
      },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist' as const,
      },
      { key: 'out_of_scope', heading: 'Out of scope', required: true, format: 'bullets' as const },
    ],
    rules: ['title-is-imperative', 'has-out-of-scope'],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'feature-task',
  },
};

function resolvedFrom(doc: typeof spikeFlavour | typeof taskWithFeatureFlag | typeof storyFlavour) {
  const registry = FlavourRegistry.build([doc]);
  if (!registry.ok) {
    throw new Error('registry build failed');
  }
  const resolved = resolveFlavour(registry.value, doc.metadata.key);
  if (!resolved.ok) {
    throw new Error('resolve failed');
  }
  return resolved.value;
}

function baseSpikeSpec(title: string, acceptanceCount: number): TicketSpec {
  const acceptance_criteria = Array.from({ length: acceptanceCount }, (_, index) => ({
    id: `ac${String(index + 1)}`,
    text: `Criterion ${String(index + 1)} is met.`,
  }));
  return {
    schema: 'ambrosio.ticket/spike@1',
    draftId: '018f1234-5678-7890-abcd-ef1234567890',
    origin: 'studio',
    flavour: { key: 'core/spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title,
    sections: {
      goal: 'Answer the question.',
      background: 'Context for the spike.',
      investigation_areas: ['Area one'],
      deliverables: ['Written summary of findings'],
      acceptance_criteria,
      timebox: 'Two days',
    },
    references: [],
    classification: 'internal',
  };
}

describe('validateTicket title-is-imperative', () => {
  it('passes imperative openers including Add, Fix, Update and Seed, and rejects gerunds and third-person forms', () => {
    const resolved = resolvedFrom(spikeFlavour);
    const pass = validateTicket(
      baseSpikeSpec('[Spike] Validate the SDK for local runs', 2),
      resolved,
      { estimate: '2d' },
    );
    const titleResult = pass.results.find((result) => result.rule === 'title-is-imperative');
    expect(titleResult?.passed).toBe(true);

    for (const title of [
      '[Spike] Add retry to the client',
      '[Spike] Fix flaky test',
      '[Spike] Update docs',
      '[Spike] Remove dead code',
      '[Spike] Seed local data',
    ]) {
      const report = validateTicket(baseSpikeSpec(title, 2), resolved, { estimate: '2d' });
      const result = report.results.find((entry) => entry.rule === 'title-is-imperative');
      expect(result?.passed).toBe(true);
    }

    for (const title of [
      '[Spike] Validating the SDK',
      '[Spike] Added streaming support',
      '[Spike] Fixes local runs',
    ]) {
      const report = validateTicket(baseSpikeSpec(title, 2), resolved, { estimate: '2d' });
      const result = report.results.find((entry) => entry.rule === 'title-is-imperative');
      expect(result?.passed).toBe(false);
    }

    const longTitle = `[Spike] ${'Validate'.repeat(30)}`;
    const tooLong = validateTicket(baseSpikeSpec(longTitle, 2), resolved, { estimate: '2d' });
    const lengthResult = tooLong.results.find((entry) => entry.rule === 'title-is-imperative');
    expect(lengthResult?.passed).toBe(false);

    const missingPrefix = validateTicket(baseSpikeSpec('Validate without prefix', 2), resolved, {
      estimate: '2d',
    });
    const prefixResult = missingPrefix.results.find(
      (entry) => entry.rule === 'title-is-imperative',
    );
    expect(prefixResult?.passed).toBe(false);
  });
});

describe('validateTicket ac-count-within-threshold', () => {
  it('warns with split suggestion when nine acceptance criteria exceed the spike maximum of eight while ready stays true', () => {
    const resolved = resolvedFrom(spikeFlavour);
    const report = validateTicket(baseSpikeSpec('[Spike] Validate streaming', 9), resolved, {
      estimate: '2d',
    });
    const split = report.results.find((result) => result.rule === 'ac-count-within-threshold');
    expect(split?.severity).toBe('warning');
    expect(split?.passed).toBe(false);
    expect(split?.suggestion).toBe('split');
    expect(report.ready).toBe(true);
  });

  it('warns when a splitWhen context flag is active', () => {
    const resolved = resolvedFrom(spikeFlavour);
    const report = validateTicket(baseSpikeSpec('[Spike] Validate streaming', 2), resolved, {
      estimate: '2d',
      splitWhen: { 'multiple-deployables': true },
    });
    const split = report.results.find((result) => result.rule === 'ac-count-within-threshold');
    expect(split?.severity).toBe('warning');
    expect(split?.passed).toBe(false);
    expect(report.ready).toBe(true);
  });

  it(`uses default max ${String(DEFAULT_MAX_ACCEPTANCE_CRITERIA)} when the flavour omits a threshold`, () => {
    const withoutMax = {
      ...spikeFlavour,
      spec: {
        ...spikeFlavour.spec,
        granularity: { splitWhen: [] as string[] },
      },
    };
    const resolved = resolvedFrom(withoutMax as typeof spikeFlavour);
    const within = validateTicket(
      baseSpikeSpec('[Spike] Validate streaming', DEFAULT_MAX_ACCEPTANCE_CRITERIA),
      resolved,
      { estimate: '2d' },
    );
    const withinResult = within.results.find(
      (result) => result.rule === 'ac-count-within-threshold',
    );
    expect(withinResult?.passed).toBe(true);

    const over = validateTicket(
      baseSpikeSpec('[Spike] Validate streaming', DEFAULT_MAX_ACCEPTANCE_CRITERIA + 1),
      resolved,
      { estimate: '2d' },
    );
    const overResult = over.results.find((result) => result.rule === 'ac-count-within-threshold');
    expect(overResult?.severity).toBe('warning');
    expect(overResult?.passed).toBe(false);
  });
});

describe('validateTicket required-sections-present', () => {
  it('requires featureFlagPlan fields when changesUserVisibleBehaviour and flags missing cleanupTicket', () => {
    const resolved = resolvedFrom(taskWithFeatureFlag);
    const spec = {
      schema: 'ambrosio.ticket/task@1',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      origin: 'studio',
      flavour: { key: 'core/task', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Task' },
      title: 'Gate rollout behind a flag',
      sections: {
        goal_or_background: 'Change user-visible behaviour.',
        scope: ['Update handler'],
        acceptance_criteria: [{ id: 'ac1', text: 'Behaviour changes behind a flag.' }],
        featureFlagPlan: {
          flagName: 'demoFlag',
          type: 'project',
          scope: 'handler',
          default: 'off',
          rolloutSteps: ['Enable in staging'],
        },
      },
      references: [],
      classification: 'internal',
    } as unknown as TicketSpec;
    const report = validateTicket(spec, resolved, {
      estimate: '3d',
      changesUserVisibleBehaviour: true,
    });
    const sectionResult = report.results.find(
      (result) => result.rule === 'required-sections-present',
    );
    expect(sectionResult?.passed).toBe(false);
    expect(sectionResult?.message).toContain('cleanupTicket');
    expect(report.ready).toBe(false);
  });

  it('fails on unknown requiredWhen identifiers and malformed trailing tokens', () => {
    const withBadWhen = {
      ...taskWithFeatureFlag,
      spec: {
        ...taskWithFeatureFlag.spec,
        sections: [
          ...taskWithFeatureFlag.spec.sections.filter(
            (section) => !('id' in section && section.id === 'featureFlagPlan'),
          ),
          {
            id: 'featureFlagPlan' as const,
            requiredWhen: 'foo || touchesHotPath',
            fields: ['flagName', 'type', 'scope', 'default', 'rolloutSteps', 'cleanupTicket'],
          },
        ],
      },
    };
    const resolved = resolvedFrom(withBadWhen);
    const spec = {
      schema: 'ambrosio.ticket/task@1',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      origin: 'studio',
      flavour: { key: 'core/task', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Task' },
      title: 'Gate rollout behind a flag',
      sections: {
        goal_or_background: 'Change user-visible behaviour.',
        scope: ['Update handler'],
        acceptance_criteria: [{ id: 'ac1', text: 'Behaviour changes behind a flag.' }],
      },
      references: [],
      classification: 'internal',
    } as unknown as TicketSpec;
    const unknownId = validateTicket(spec, resolved, {
      changesDataSemantics: true,
      touchesHotPath: true,
    });
    expect(unknownId.ready).toBe(false);
    const unknownResult = unknownId.results.find(
      (result) => result.rule === 'required-sections-present',
    );
    expect(unknownResult?.passed).toBe(false);
    expect(unknownResult?.message).toContain('unknown requiredWhen identifier');

    const withTrailing = {
      ...taskWithFeatureFlag,
      spec: {
        ...taskWithFeatureFlag.spec,
        sections: [
          ...taskWithFeatureFlag.spec.sections.filter(
            (section) => !('id' in section && section.id === 'featureFlagPlan'),
          ),
          {
            id: 'featureFlagPlan' as const,
            requiredWhen: 'touchesHotPath changesDataSemantics',
            fields: ['flagName', 'type', 'scope', 'default', 'rolloutSteps', 'cleanupTicket'],
          },
        ],
      },
    };
    const resolvedTrailing = resolvedFrom(withTrailing);
    const trailing = validateTicket(spec, resolvedTrailing, { touchesHotPath: true });
    expect(trailing.ready).toBe(false);
    const trailingResult = trailing.results.find(
      (result) => result.rule === 'required-sections-present',
    );
    expect(trailingResult?.message).toContain('unexpected token');
  });
});

describe('validateTicket unknown rules and separate reporting', () => {
  it('fails closed on unknown rule ids and reports each rule separately', () => {
    const withUnknown = {
      ...spikeFlavour,
      spec: {
        ...spikeFlavour.spec,
        rules: ['title-is-imperative', 'not-a-real-rule', 'deliverables-include-written-summary'],
      },
    };
    const resolved = resolvedFrom(withUnknown);
    const report = validateTicket(baseSpikeSpec('[Spike] Validate streaming', 2), resolved, {
      estimate: '2d',
    });
    expect(report.ready).toBe(false);
    const unknown = report.results.find((result) => result.rule === 'unknown-rule');
    expect(unknown?.passed).toBe(false);
    const ruleIds = report.results.map((result) => result.rule);
    expect(new Set(ruleIds).size).toBe(ruleIds.length);
  });
});

describe('validateTicket has-out-of-scope', () => {
  it('requires Preserve statement and out-of-scope when existing behaviour is touched', () => {
    const resolved = resolvedFrom(storyFlavour);
    const spec: TicketSpec = {
      schema: 'ambrosio.ticket/story@1',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      origin: 'studio',
      flavour: { key: 'core/story', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Story' },
      title: 'Adjust legacy export formatting',
      sections: {
        background: 'Exports need a tweak.',
        proposed_solution: 'Update the formatter.',
        acceptance_criteria: [{ id: 'ac1', text: 'Export matches spec.' }],
        out_of_scope: ['New export formats'],
      },
      references: [],
      classification: 'internal',
    };
    const missingPreserve = validateTicket(spec, resolved, {
      estimate: '2d',
      touchesExistingBehaviour: true,
    });
    const failResult = missingPreserve.results.find((result) => result.rule === 'has-out-of-scope');
    expect(failResult?.passed).toBe(false);

    const fixed: TicketSpec = {
      ...spec,
      sections: {
        ...spec.sections,
        proposed_solution: 'Update the formatter. Preserve CSV column order.',
      },
    };
    const pass = validateTicket(fixed, resolved, {
      estimate: '2d',
      touchesExistingBehaviour: true,
    });
    const passResult = pass.results.find((result) => result.rule === 'has-out-of-scope');
    expect(passResult?.passed).toBe(true);
  });
});

describe('validateTicket acceptance-criteria-are-checklist and one-testable-item-per-line', () => {
  it('fails on empty, duplicate text, string entries and multi-line criteria', () => {
    const resolved = resolvedFrom(spikeFlavour);

    const empty = validateTicket(
      {
        ...baseSpikeSpec('[Spike] Validate streaming', 0),
        sections: {
          ...baseSpikeSpec('[Spike] Validate streaming', 0).sections,
          acceptance_criteria: [],
        },
      } as unknown as TicketSpec,
      resolved,
      { estimate: '2d' },
    );
    const emptyResult = empty.results.find(
      (result) => result.rule === 'acceptance-criteria-are-checklist',
    );
    expect(emptyResult?.passed).toBe(false);

    const duplicateText = validateTicket(
      {
        ...baseSpikeSpec('[Spike] Validate streaming', 0),
        sections: {
          ...baseSpikeSpec('[Spike] Validate streaming', 0).sections,
          acceptance_criteria: [
            { id: 'ac1', text: 'Same text.' },
            { id: 'ac2', text: 'Same text.' },
          ],
        },
      } as unknown as TicketSpec,
      resolved,
      { estimate: '2d' },
    );
    const dupResult = duplicateText.results.find(
      (result) => result.rule === 'acceptance-criteria-are-checklist',
    );
    expect(dupResult?.passed).toBe(false);
    expect(dupResult?.message).toContain('duplicate acceptance criterion text');

    const stringEntry = validateTicket(
      {
        ...baseSpikeSpec('[Spike] Validate streaming', 0),
        sections: {
          ...baseSpikeSpec('[Spike] Validate streaming', 0).sections,
          acceptance_criteria: ['plain string'],
        },
      } as unknown as TicketSpec,
      resolved,
      { estimate: '2d' },
    );
    const stringResult = stringEntry.results.find(
      (result) => result.rule === 'acceptance-criteria-are-checklist',
    );
    expect(stringResult?.passed).toBe(false);

    const multiline = validateTicket(
      {
        ...baseSpikeSpec('[Spike] Validate streaming', 0),
        sections: {
          ...baseSpikeSpec('[Spike] Validate streaming', 0).sections,
          acceptance_criteria: [{ id: 'ac1', text: 'Line one\nLine two' }],
        },
      } as unknown as TicketSpec,
      resolved,
      { estimate: '2d' },
    );
    const lineResult = multiline.results.find(
      (result) => result.rule === 'one-testable-item-per-line',
    );
    expect(lineResult?.passed).toBe(false);
  });
});

describe('validateTicket has-estimate', () => {
  it('fails when estimate is missing and skips when projectUsesEstimates is false', () => {
    const withEstimateRule = {
      ...spikeFlavour,
      spec: {
        ...spikeFlavour.spec,
        rules: [...spikeFlavour.spec.rules, 'has-estimate'],
      },
    };
    const resolved = resolvedFrom(withEstimateRule);

    const missing = validateTicket(baseSpikeSpec('[Spike] Validate streaming', 2), resolved, {});
    const missingResult = missing.results.find((result) => result.rule === 'has-estimate');
    expect(missingResult?.passed).toBe(false);
    expect(missing.ready).toBe(false);

    const skipped = validateTicket(baseSpikeSpec('[Spike] Validate streaming', 2), resolved, {
      projectUsesEstimates: false,
    });
    const skippedResult = skipped.results.find((result) => result.rule === 'has-estimate');
    expect(skippedResult?.passed).toBe(true);
    expect(skipped.ready).toBe(true);
  });
});

describe('validateTicket deliverables-include-written-summary', () => {
  it('fails when deliverables omit a written summary', () => {
    const resolved = resolvedFrom(spikeFlavour);
    const spec = {
      ...baseSpikeSpec('[Spike] Validate streaming', 2),
      sections: {
        ...baseSpikeSpec('[Spike] Validate streaming', 2).sections,
        deliverables: ['Design notes only'],
      },
    };
    const report = validateTicket(spec as unknown as TicketSpec, resolved, { estimate: '2d' });
    const result = report.results.find(
      (entry) => entry.rule === 'deliverables-include-written-summary',
    );
    expect(result?.passed).toBe(false);
    expect(report.ready).toBe(false);
  });
});

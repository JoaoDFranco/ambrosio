// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { FlavourRegistry, resolveFlavour, sectionOrder } from '@ambrosio/domain-tickets';

const spikeFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: {
    key: 'core/spike',
    version: '1.0.0',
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
    writer: { blueprint: 'ticket-writer' },
    workflow: 'spike',
  },
};

const investigationFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: {
    key: 'core/investigation',
    version: '1.0.0',
    extends: 'core/spike',
  },
  spec: {
    target: { kind: 'Task', requiredFields: ['components', 'estimate'] },
    title: { style: 'imperative', maxLength: 120, prefix: '' },
    sections: [
      { key: 'context', heading: 'Context', required: true, format: 'paragraph' as const },
      {
        key: 'symptoms_and_evidence',
        heading: 'Symptoms and evidence',
        required: true,
        format: 'bullets' as const,
      },
      { key: 'hypotheses', heading: 'Hypotheses', required: true, format: 'bullets' as const },
      { key: 'steps_taken', heading: 'Steps taken', required: true, format: 'bullets' as const },
      { key: 'findings', heading: 'Findings', required: true, format: 'paragraph' as const },
      { key: 'next_actions', heading: 'Next actions', required: true, format: 'bullets' as const },
      {
        key: 'customer_impact',
        heading: 'Customer impact',
        required: true,
        format: 'short' as const,
      },
    ],
    rules: ['title-is-imperative', 'no-placeholder-text', 'has-estimate'],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'investigation',
  },
};

const coreTaskFlavour = {
  apiVersion: 'ambrosio/v1' as const,
  kind: 'TicketFlavour' as const,
  metadata: { key: 'core/task', version: '1.0.0' },
  spec: {
    target: { kind: 'Task', requiredFields: ['components', 'estimate'] },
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
      { key: 'testing', heading: 'Testing', required: true, format: 'paragraph' as const },
    ],
    rules: ['title-is-imperative', 'acceptance-criteria-are-checklist', 'no-placeholder-text'],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'feature-task',
  },
};

const teamATaskFlavour = {
  ...coreTaskFlavour,
  metadata: { key: 'team-a/task', version: '1.0.0', extends: 'core/task' },
  spec: {
    ...coreTaskFlavour.spec,
    sections: [
      {
        key: 'goal_or_background',
        heading: 'Goal or Background',
        required: true,
        format: 'paragraph' as const,
      },
      {
        key: 'metric_impact',
        heading: 'Metric impact',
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
    ],
  },
};

const teamBTaskFlavour = {
  ...coreTaskFlavour,
  metadata: { key: 'team-b/task', version: '1.0.0', extends: 'core/task' },
  spec: {
    ...coreTaskFlavour.spec,
    sections: [
      { key: 'infra', heading: 'Infrastructure', required: true, format: 'paragraph' as const },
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
    ],
  },
};

function buildRegistry(): FlavourRegistry {
  const built = FlavourRegistry.build([
    spikeFlavour,
    investigationFlavour,
    coreTaskFlavour,
    teamATaskFlavour,
    teamBTaskFlavour,
  ]);
  if (!built.ok) {
    throw new Error('fixture registry failed to build');
  }
  return built.value;
}

describe('resolveFlavour', () => {
  it('resolves investigation over spike and team task over core task', () => {
    const registry = buildRegistry();
    const investigation = resolveFlavour(registry, 'core/investigation');
    expect(investigation.ok).toBe(true);
    if (investigation.ok) {
      expect(sectionOrder(investigation.value)).toEqual([
        'context',
        'symptoms_and_evidence',
        'hypotheses',
        'steps_taken',
        'findings',
        'next_actions',
        'customer_impact',
      ]);
      expect(investigation.value.spec.rules).toEqual([
        'title-is-imperative',
        'no-placeholder-text',
        'has-estimate',
      ]);
    }

    const teamTask = resolveFlavour(registry, 'team-a/task');
    expect(teamTask.ok).toBe(true);
    if (teamTask.ok) {
      expect(teamTask.value.spec.target.kind).toBe('Task');
      expect(
        teamTask.value.spec.sections.some(
          (section) => 'key' in section && section.key === 'metric_impact',
        ),
      ).toBe(true);
    }
  });

  it('rejects cycles and missing base flavours', () => {
    const cycleA = {
      ...spikeFlavour,
      metadata: { key: 'core/a', version: '1.0.0', extends: 'core/b' },
    };
    const cycleB = {
      ...spikeFlavour,
      metadata: { key: 'core/b', version: '1.0.0', extends: 'core/a' },
    };
    const cycleRegistry = FlavourRegistry.build([cycleA, cycleB]);
    expect(cycleRegistry.ok).toBe(true);
    if (cycleRegistry.ok) {
      const resolved = resolveFlavour(cycleRegistry.value, 'core/a');
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.error.code).toBe('validation_failed');
        expect(resolved.error.message).toContain('core/a->core/b->core/a');
      }
    }

    const orphan = {
      ...spikeFlavour,
      metadata: { key: 'core/orphan', version: '1.0.0', extends: 'core/missing-base' },
    };
    const orphanRegistry = FlavourRegistry.build([spikeFlavour, orphan]);
    expect(orphanRegistry.ok).toBe(true);
    if (orphanRegistry.ok) {
      const missing = resolveFlavour(orphanRegistry.value, 'core/orphan');
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.error.code).toBe('not_found');
      }
    }
  });

  it('overrides only declared fields and replaces inherited sections in child order', () => {
    const childOnlyRules = {
      ...investigationFlavour,
      spec: {
        ...investigationFlavour.spec,
        title: { style: 'imperative', maxLength: 100 },
        rules: ['no-placeholder-text'],
      },
    };
    const custom = FlavourRegistry.build([spikeFlavour, childOnlyRules]);
    expect(custom.ok).toBe(true);
    if (!custom.ok) {
      return;
    }
    const resolved = resolveFlavour(custom.value, 'core/investigation');
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.spec.title.maxLength).toBe(100);
      expect(resolved.value.spec.title.style).toBe('imperative');
      expect(resolved.value.spec.target.requiredFields).toEqual(['components', 'estimate']);
      expect(resolved.value.spec.rules).toEqual([
        'title-is-imperative',
        'no-placeholder-text',
        'has-estimate',
      ]);
    }
  });

  it('merges base target, title, writer and rules when the child declares only sections', () => {
    const overlayTask = {
      apiVersion: 'ambrosio/v1' as const,
      kind: 'TicketFlavour' as const,
      metadata: { key: 'team-c/task', version: '1.0.0', extends: 'core/task' },
      spec: {
        target: { kind: 'Task' },
        title: { style: 'imperative' },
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
        ],
        rules: [],
        writer: { blueprint: 'ticket-writer' },
        workflow: 'feature-task',
      },
    };
    const built = FlavourRegistry.build([coreTaskFlavour, overlayTask]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const resolved = resolveFlavour(built.value, 'team-c/task');
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.spec.target.requiredFields).toEqual(['components', 'estimate']);
      expect(resolved.value.spec.title.maxLength).toBe(120);
      expect(resolved.value.spec.rules).toEqual(coreTaskFlavour.spec.rules);
      expect(resolved.value.spec.writer).toEqual(coreTaskFlavour.spec.writer);
    }
  });

  it('rejects core flavours that extend non-core parents', () => {
    const teamOnly = {
      ...coreTaskFlavour,
      metadata: { key: 'team-a/task', version: '1.0.0' },
    };
    const invalidCore = {
      ...spikeFlavour,
      metadata: { key: 'core/bad-extends', version: '1.0.0', extends: 'team-a/task' },
    };
    const registry = FlavourRegistry.build([teamOnly, invalidCore]);
    expect(registry.ok).toBe(true);
    if (!registry.ok) {
      return;
    }
    const resolved = resolveFlavour(registry.value, 'core/bad-extends');
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.code).toBe('validation_failed');
    }
  });

  it('yields different section orders for two Task flavours with the same issue type', () => {
    const registry = buildRegistry();
    const teamA = resolveFlavour(registry, 'team-a/task');
    const teamB = resolveFlavour(registry, 'team-b/task');
    expect(teamA.ok).toBe(true);
    expect(teamB.ok).toBe(true);
    if (teamA.ok && teamB.ok) {
      expect(sectionOrder(teamA.value)).not.toEqual(sectionOrder(teamB.value));
      expect(teamA.value.spec.target.kind).toBe('Task');
      expect(teamB.value.spec.target.kind).toBe('Task');
    }
  });
});

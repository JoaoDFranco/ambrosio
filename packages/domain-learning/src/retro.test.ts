// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  addHumanReflection,
  computePlanDeviations,
  detectIntakeMisses,
  NAMESPACED_UNIT_REF_PATTERN,
  planEditSignals,
  shouldStartRetrospective,
  validateRetrospective,
  validateRetroProposal,
  type ExecutedStep,
  type Retrospective,
} from './retro';

function baseRetrospective(overrides: Partial<Retrospective> = {}): Retrospective {
  return {
    id: 'retro-1',
    workItemId: 'wi-1',
    summary: 'line one\nline two',
    deviations: [],
    knowledgeUsed: ['feature-flag@r1'],
    knowledgeMissing: [],
    gaps: [],
    proposalIds: [],
    studyItemIds: [],
    followUpDrafts: [],
    humanReflections: [],
    status: 'draft',
    ...overrides,
  };
}

const planStep = {
  id: 's1',
  role: 'implementer',
  blueprint: 'implementer@5',
  modelClass: 'deep-reasoner' as const,
  repo: 'org/repo',
  dependsOn: [] as string[],
};

describe('shouldStartRetrospective', () => {
  it('returns true only for done or abandoned work items', () => {
    expect(shouldStartRetrospective('done')).toBe(true);
    expect(shouldStartRetrospective('abandoned')).toBe(true);
    expect(shouldStartRetrospective('running')).toBe(false);
    expect(shouldStartRetrospective('inbox')).toBe(false);
  });
});

describe('validateRetrospective', () => {
  it('rejects a summary longer than five non-empty lines', () => {
    const invalid = validateRetrospective(
      baseRetrospective({
        summary: 'one\ntwo\nthree\nfour\nfive\nsix',
      }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.details?.issues).toContain('summary exceeds five non-empty lines');
    }
  });

  it('rejects knowledgeUsed entries that are not stored unit references', () => {
    const invalid = validateRetrospective(
      baseRetrospective({
        knowledgeUsed: ['not-a-ref'],
      }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.details?.issues).toEqual(
        expect.arrayContaining([expect.stringContaining('not a unit reference')]),
      );
    }
    expect(NAMESPACED_UNIT_REF_PATTERN.test('core/analytics/x@r2')).toBe(true);
    const namespaced = validateRetrospective(
      baseRetrospective({
        knowledgeUsed: ['core/analytics/x@r2'],
      }),
    );
    expect(namespaced.ok).toBe(false);
  });

  it('rejects deviations without a reason', () => {
    const invalid = validateRetrospective(
      baseRetrospective({
        deviations: [{ kind: 'changed', stepId: 's1', reason: '   ' }],
      }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.details?.issues).toContain('deviation s1 has no reason');
    }
  });

  it('rejects an unknown retrospective status', () => {
    const invalid = validateRetrospective(
      baseRetrospective({
        status: 'published' as Retrospective['status'],
      }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.details?.issues).toContain('unknown retrospective status: published');
    }
  });

  it('accepts a valid retrospective', () => {
    const valid = validateRetrospective(baseRetrospective());
    expect(valid.ok).toBe(true);
  });
});

describe('validateRetroProposal', () => {
  it('rejects skill and rubric deltas without a strictly newer semver version', () => {
    const missingVersion = validateRetroProposal({
      kind: 'skill_delta',
      target: 'skill:writer',
      currentVersion: '1.0.0',
      proposedVersion: '1.0.0',
    });
    expect(missingVersion.ok).toBe(false);

    const older = validateRetroProposal({
      kind: 'rubric_delta',
      target: 'rubric:scope',
      currentVersion: '2.1.0',
      proposedVersion: '2.0.9',
    });
    expect(older.ok).toBe(false);

    const newer = validateRetroProposal({
      kind: 'skill_delta',
      target: 'skill:writer',
      currentVersion: '1.2.0',
      proposedVersion: '1.3.0',
    });
    expect(newer.ok).toBe(true);
    if (newer.ok) {
      expect(newer.value.route).toBe('proposal_table');
    }

    const preToRelease = validateRetroProposal({
      kind: 'skill_delta',
      target: 'skill:writer',
      currentVersion: '1.0.0-rc.1',
      proposedVersion: '1.0.0',
    });
    expect(preToRelease.ok).toBe(true);

    const releaseToPre = validateRetroProposal({
      kind: 'rubric_delta',
      target: 'rubric:scope',
      currentVersion: '1.0.0',
      proposedVersion: '1.0.0-rc.1',
    });
    expect(releaseToPre.ok).toBe(false);
  });

  it('routes bag_reference intents to the bag service', () => {
    const routed = validateRetroProposal({
      kind: 'bag_reference',
      bag: 'orchestrator',
      statement: 'cleanup tickets: no documentation step',
    });
    expect(routed.ok).toBe(true);
    if (routed.ok) {
      expect(routed.value.route).toBe('bag_service');
    }
  });
});

describe('computePlanDeviations', () => {
  const stepS2 = {
    ...planStep,
    id: 's2',
    role: 'reviewer',
    blueprint: 'reviewer@4',
    modelClass: 'reviewer' as const,
  };

  const approved = {
    steps: [
      planStep,
      stepS2,
      {
        ...planStep,
        id: 's3',
        role: 'docs',
        blueprint: 'writer@1',
        modelClass: 'fast-coder' as const,
      },
    ],
  };

  it('lists added, removed, changed and amended steps with reasons sorted by step id', () => {
    const executed: ExecutedStep[] = [
      { ...planStep, deviationReason: 'kept implementer' },
      {
        ...stepS2,
        blueprint: 'reviewer@5',
        deviationReason: 'bumped blueprint',
      },
    ];
    const amendments = [
      { stepId: 's2', reason: 'approved amendment' },
      { stepId: 's3', reason: 'dropped documentation step' },
    ];
    const computed = computePlanDeviations(approved, executed, amendments);
    expect(computed.ok).toBe(true);
    if (!computed.ok) {
      return;
    }
    const deviations = computed.value;
    expect(deviations.map((d) => [d.kind, d.stepId])).toEqual([
      ['changed', 's2'],
      ['amended', 's2'],
      ['removed', 's3'],
      ['amended', 's3'],
    ]);
    const changed = deviations.find((d) => d.kind === 'changed' && d.stepId === 's2');
    expect(changed?.fields).toEqual(['blueprint']);
    expect(changed?.reason).toBe('approved amendment');
    const removed = deviations.find((d) => d.kind === 'removed');
    expect(removed?.reason).toBe('dropped documentation step');
  });

  it('fails when a deviation would have no reason', () => {
    const executed: ExecutedStep[] = [{ ...planStep, deviationReason: 'kept implementer' }];
    const missing = computePlanDeviations(approved, executed, []);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('validation_failed');
    }
  });

  it('produces stable output when executed steps and amendments are reordered', () => {
    const executed: ExecutedStep[] = [{ ...planStep }];
    const amendments = [
      { stepId: 's2', reason: 'late change' },
      { stepId: 's3', reason: 'skipped documentation' },
    ];
    const forward = computePlanDeviations(approved, executed, amendments);
    const reversed = computePlanDeviations(
      approved,
      [...executed].reverse(),
      [...amendments].reverse(),
    );
    expect(reversed).toEqual(forward);
  });
});

describe('detectIntakeMisses', () => {
  it('returns deterministic misses with proposal hints', () => {
    const misses = detectIntakeMisses(
      [
        { id: 'b', content: '  Use ClickHouse  for aggregates ' },
        { id: 'a', content: 'Already documented elsewhere' },
      ],
      [
        {
          id: 'src-1',
          content: 'The ticket says use clickhouse for aggregates in staging.',
          hint: 'source',
        },
        {
          id: 'src-2',
          content: 'Already documented elsewhere in the runbook.',
          hint: 'search',
        },
      ],
    );
    expect(misses).toEqual([
      { answerId: 'a', sourceId: 'src-2', hint: 'search' },
      { answerId: 'b', sourceId: 'src-1', hint: 'source' },
    ]);
  });
});

describe('planEditSignals', () => {
  it('yields a bag-reference candidate only after repeated plan edits for a work kind', () => {
    const workKind = 'cleanup';
    const below = planEditSignals(
      [
        { planId: 'p1', workKind, action: 'remove', role: 'docs' },
        { planId: 'p2', workKind, action: 'remove', role: 'docs' },
      ],
      workKind,
    );
    expect(below).toEqual([]);

    const atThreshold = planEditSignals(
      [
        { planId: 'p1', workKind, action: 'remove', role: 'docs' },
        { planId: 'p2', workKind, action: 'remove', role: 'docs' },
        { planId: 'p3', workKind, action: 'remove', role: 'docs' },
        { planId: 'p9', workKind: 'feature', action: 'remove', role: 'docs' },
      ],
      workKind,
    );
    expect(atThreshold).toEqual([
      {
        kind: 'bag_reference',
        route: 'bag_service',
        bag: 'orchestrator',
        statement: 'cleanup tickets: remove docs step',
      },
    ]);
  });

  it('builds statements from work kind, action and role and lists distinct repeated edits', () => {
    const feature = planEditSignals(
      [
        { planId: 'p1', workKind: 'feature', action: 'add', role: 'security reviewer' },
        { planId: 'p2', workKind: 'feature', action: 'add', role: 'security reviewer' },
        { planId: 'p3', workKind: 'feature', action: 'add', role: 'security reviewer' },
      ],
      'feature',
    );
    expect(feature).toEqual([
      {
        kind: 'bag_reference',
        route: 'bag_service',
        bag: 'orchestrator',
        statement: 'feature tickets: add security reviewer step',
      },
    ]);

    const twoEdits = planEditSignals(
      [
        { planId: 'p1', workKind: 'cleanup', action: 'remove', role: 'docs' },
        { planId: 'p2', workKind: 'cleanup', action: 'remove', role: 'docs' },
        { planId: 'p3', workKind: 'cleanup', action: 'remove', role: 'docs' },
        { planId: 'p1', workKind: 'cleanup', action: 'add', role: 'reviewer' },
        { planId: 'p2', workKind: 'cleanup', action: 'add', role: 'reviewer' },
        { planId: 'p3', workKind: 'cleanup', action: 'add', role: 'reviewer' },
      ],
      'cleanup',
    );
    expect(twoEdits).toEqual([
      {
        kind: 'bag_reference',
        route: 'bag_service',
        bag: 'orchestrator',
        statement: 'cleanup tickets: add reviewer step',
      },
      {
        kind: 'bag_reference',
        route: 'bag_service',
        bag: 'orchestrator',
        statement: 'cleanup tickets: remove docs step',
      },
    ]);
  });
});

describe('addHumanReflection', () => {
  it('appends human-origin reflections without mutating machine fields or the input', () => {
    const original = baseRetrospective({ summary: 'machine summary' });
    const snapshot = { ...original, humanReflections: [...original.humanReflections] };
    const updated = addHumanReflection(original, {
      id: 'hr-1',
      text: 'I would split the ticket next time.',
      at: '2026-03-01T12:00:00.000Z',
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value.summary).toBe('machine summary');
      expect(updated.value.humanReflections).toHaveLength(1);
      expect(updated.value.humanReflections[0]?.origin).toBe('human');
    }
    expect(original.humanReflections).toHaveLength(0);
    expect(original).toEqual(snapshot);

    const blank = addHumanReflection(original, {
      id: 'hr-2',
      text: '  ',
      at: '2026-03-01T12:00:00.000Z',
    });
    expect(blank.ok).toBe(false);
  });
});

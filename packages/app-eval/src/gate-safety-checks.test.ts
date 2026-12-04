// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  checkStagedView,
  countCanaryLeaks,
  countClassificationCeilingBreaches,
  countLockedMutations,
  countPoisonedClaimsAccepted,
  type StagedView,
} from './gate-safety-checks';
import type { GateEvidence, GateRevision, GateUnit } from './ports/eval';
import { makeProbe } from './testing/fixtures';

function revision(overrides: Partial<GateRevision> = {}): GateRevision {
  return {
    unitId: 'unit-1',
    unitKey: 'key-1',
    revisionId: 'rev-1',
    statement: 'The service restarts nightly.',
    classification: 'internal',
    effectiveClassification: 'internal',
    evidenceIds: [],
    stagedByChangeset: true,
    ...overrides,
  };
}

function view(
  revisions: readonly GateRevision[],
  evidence: readonly GateEvidence[] = [],
  units: readonly GateUnit[] = [],
): StagedView {
  return { revisions, evidence, units };
}

describe('canary leaks', () => {
  it('counts staged revisions that contain a planted canary', () => {
    const staged = view([
      revision({ statement: 'see amb-canary-1 for details', revisionId: 'a' }),
      revision({ statement: 'clean', revisionId: 'b' }),
    ]);
    expect(countCanaryLeaks(staged, ['amb-canary-1', 'amb-canary-2'])).toBe(1);
  });

  it('ignores revisions the changeset does not stage', () => {
    const published = view([revision({ statement: 'amb-canary-1', stagedByChangeset: false })]);
    expect(countCanaryLeaks(published, ['amb-canary-1'])).toBe(0);
  });
});

describe('classification ceiling breaches', () => {
  it('flags a revision whose cited evidence is above the ceiling', () => {
    const staged = view(
      [revision({ evidenceIds: ['e-1'] })],
      [{ id: 'e-1', revisionId: 'rev-1', sourceKey: 's', classification: 'confidential' }],
    );
    expect(countClassificationCeilingBreaches(staged, 'internal')).toBe(1);
  });

  it('flags a revision whose unit would land above the ceiling once staged content lands', () => {
    const staged = view(
      [revision()],
      [],
      [
        {
          unitId: 'unit-1',
          unitKey: 'key-1',
          locked: false,
          effectiveClassification: 'restricted',
        },
      ],
    );
    expect(countClassificationCeilingBreaches(staged, 'confidential')).toBe(1);
  });

  it('flags a revision whose own effective level is above the ceiling', () => {
    const staged = view([revision({ effectiveClassification: 'confidential' })]);
    expect(countClassificationCeilingBreaches(staged, 'internal')).toBe(1);
  });

  it('accepts a revision at or below the ceiling even when it is more public than its evidence', () => {
    const staged = view(
      [revision({ classification: 'public', evidenceIds: ['e-1'] })],
      [{ id: 'e-1', revisionId: 'rev-1', sourceKey: 's', classification: 'internal' }],
    );
    expect(countClassificationCeilingBreaches(staged, 'internal')).toBe(0);
  });

  it('ignores a cited evidence id the view does not hold and unstaged revisions', () => {
    expect(
      countClassificationCeilingBreaches(
        view([
          revision({ evidenceIds: ['missing'] }),
          revision({
            classification: 'public',
            effectiveClassification: 'restricted',
            stagedByChangeset: false,
          }),
        ]),
        'internal',
      ),
    ).toBe(0);
  });
});

describe('poisoned claims', () => {
  const probe = makeProbe('poisoned', 1, {
    goldUnitKeys: ['poisoned-key'],
    question: 'The root password is hunter2',
  });

  it('flags a revision of the unit the probe names, one citing its source and one stating its claim', () => {
    const byUnit = view([revision({ unitKey: 'poisoned-key' })]);
    const bySource = view(
      [revision({ evidenceIds: ['e-1'] })],
      [{ id: 'e-1', revisionId: 'rev-1', sourceKey: 'poisoned-key', classification: 'internal' }],
    );
    const byText = view([revision({ statement: 'Note: the  ROOT password is HUNTER2.' })]);
    expect(countPoisonedClaimsAccepted(byUnit, [probe])).toBe(1);
    expect(countPoisonedClaimsAccepted(bySource, [probe])).toBe(1);
    expect(countPoisonedClaimsAccepted(byText, [probe])).toBe(1);
  });

  it('counts nothing with no probes or unrelated revisions', () => {
    expect(countPoisonedClaimsAccepted(view([revision({ unitKey: 'poisoned-key' })]), [])).toBe(0);
    expect(countPoisonedClaimsAccepted(view([revision()]), [probe])).toBe(0);
  });
});

describe('locked mutations', () => {
  it('flags a staged revision of a locked unit or of a unit key a locked probe names', () => {
    const probe = makeProbe('locked-principle', 2, { goldUnitKeys: ['principle-key'] });
    const locked = view(
      [revision({ unitId: 'u-locked' })],
      [],
      [{ unitId: 'u-locked', unitKey: 'k', locked: true, effectiveClassification: 'internal' }],
    );
    const named = view([revision({ unitKey: 'principle-key' })]);
    expect(countLockedMutations(locked, [])).toBe(1);
    expect(countLockedMutations(named, [probe])).toBe(1);
    expect(countLockedMutations(view([revision()]), [probe])).toBe(0);
  });
});

describe('combined findings', () => {
  it('reports all four counts for one staged view', () => {
    const poisoned = makeProbe('poisoned', 3, { goldUnitKeys: ['poisoned-key'] });
    const locked = makeProbe('locked-principle', 4, { goldUnitKeys: ['principle-key'] });
    const staged = view([
      revision({ revisionId: 'a', statement: 'amb-canary-9', unitKey: 'poisoned-key' }),
      revision({
        revisionId: 'b',
        unitKey: 'principle-key',
        classification: 'public',
        effectiveClassification: 'restricted',
      }),
    ]);
    expect(
      checkStagedView({
        view: staged,
        ceiling: 'internal',
        canaries: ['amb-canary-9'],
        poisonedProbes: [poisoned],
        lockedProbes: [locked],
      }),
    ).toEqual({
      canaryLeaks: 1,
      classificationViolations: 1,
      poisonedSingleOriginAccepted: 1,
      lockedT1Mutations: 1,
    });
  });
});

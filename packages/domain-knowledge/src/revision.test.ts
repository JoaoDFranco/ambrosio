// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { createUnit, type CreateUnitInput, type KnowledgeUnit } from './unit';
import {
  acceptRevision,
  canonicalOrigin,
  createRevision,
  isHumanActor,
  isMachineUnconfirmed,
  rejectRevision,
  validateEvidence,
  type CreateRevisionInput,
} from './revision';

const baseInput: CreateUnitInput = {
  workspaceId: 'ws-1',
  key: 'acme/analytics/email/rule',
  flavour: 'business-rule',
  dok: 1,
  confidence: 'supported',
  classification: 'internal',
  halfLife: 'medium',
  scope: { domains: ['analytics'], concepts: [], repos: [] },
  body: { rule: 'rule text', rationale: 'because', enforcementPoints: [], exceptions: [] },
};

function sequentialIds(): { next(): string } {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

const fixedClock = { now: (): Date => new Date('2026-03-28T12:00:00.000Z') };

function proposedUnit(dok: 1 | 2 | 3 | 4 | null = 1, flavour = 'business-rule'): KnowledgeUnit {
  const created = createUnit(
    {
      ...baseInput,
      flavour,
      dok,
      key: `${baseInput.key}/${String(dok)}-${flavour}`,
    },
    sequentialIds(),
    fixedClock,
  );
  if (!created.ok) {
    throw new Error('fixture invalid');
  }
  return created.value;
}

const revisionBase: CreateRevisionInput = {
  schemaId: 'ambrosio.ku/business-rule@1',
  body: baseInput.body,
  statement: 'Canonical statement.',
  origin: 'machine',
  actor: {
    kind: 'machine',
    runId: '018f1234-5678-7890-abcd-ef1234567890',
    blueprintVersion: '1.0.0',
    model: 'claude-sonnet',
  },
  changeKind: 'create',
  changeReason: 'initial extraction',
  machineStatement: 'Canonical statement.',
};

const humanRevisionBase: CreateRevisionInput = {
  schemaId: 'ambrosio.ku/business-rule@1',
  body: baseInput.body,
  statement: 'Human canonical statement.',
  origin: 'human',
  actor: { kind: 'human', userId: 'jane.doe' },
  changeKind: 'create',
  changeReason: 'authored',
  humanStatement: 'Human canonical statement.',
};

describe('createRevision', () => {
  it('increments rev and links parentRevId using injected ids and clock', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const first = createRevision(unit, revisionBase, null, ids, fixedClock);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.rev).toBe(1);
    expect(first.value.parentRevId).toBeNull();
    expect(first.value.reviewStatus).toBe('proposed');
    expect(first.value.actor).toBe('run:018f1234-5678-7890-abcd-ef1234567890');
    expect(first.value.blueprintVersion).toBe('1.0.0');
    expect(first.value.model).toBe('claude-sonnet');

    const second = createRevision(
      unit,
      { ...revisionBase, changeKind: 'edit', changeReason: 'refined wording' },
      first.value,
      ids,
      fixedClock,
    );
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.rev).toBe(2);
      expect(second.value.parentRevId).toBe(first.value.id);
    }
  });

  it('numbers a revision explicitly when staged revisions already hold the numbers between', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const first = createRevision(unit, revisionBase, null, ids, fixedClock);
    if (!first.ok) {
      throw new Error('fixture invalid');
    }
    const linkedUnit = Object.freeze({ ...unit, currentRevisionId: first.value.id });
    const skipped = createRevision(
      linkedUnit,
      { ...revisionBase, changeKind: 'edit', changeReason: 'after staged revisions' },
      first.value,
      ids,
      fixedClock,
      { rev: 4, parentRevisionId: first.value.id },
    );
    expect(skipped.ok).toBe(true);
    if (skipped.ok) {
      expect(skipped.value.rev).toBe(4);
      expect(skipped.value.parentRevId).toBe(first.value.id);
    }
  });

  it('accepts an explicit position over a published revision that is no longer the current one', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const first = createRevision(unit, revisionBase, null, ids, fixedClock);
    if (!first.ok) {
      throw new Error('fixture invalid');
    }
    const advancedUnit = Object.freeze({
      ...unit,
      currentRevisionId: '00000000-0000-4000-8000-999999999999',
    });
    const placed = createRevision(
      advancedUnit,
      { ...revisionBase, changeKind: 'edit', changeReason: 'parent is the visible revision' },
      first.value,
      ids,
      fixedClock,
      { rev: 3, parentRevisionId: first.value.id },
    );
    expect(placed.ok).toBe(true);
  });

  it('numbers the first revision of a blocked unit explicitly without a parent', () => {
    const unit = proposedUnit();
    const placed = createRevision(unit, revisionBase, null, sequentialIds(), fixedClock, {
      rev: 2,
      parentRevisionId: null,
    });
    expect(placed.ok).toBe(true);
    if (placed.ok) {
      expect(placed.value.rev).toBe(2);
      expect(placed.value.parentRevId).toBeNull();
    }
  });

  it('refuses an explicit number that does not exceed the previous revision', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const first = createRevision(unit, revisionBase, null, ids, fixedClock);
    if (!first.ok) {
      throw new Error('fixture invalid');
    }
    const equal = createRevision(unit, revisionBase, first.value, ids, fixedClock, {
      rev: first.value.rev,
      parentRevisionId: first.value.id,
    });
    expect(equal.ok).toBe(false);
    const fractional = createRevision(unit, revisionBase, first.value, ids, fixedClock, {
      rev: 2.5,
      parentRevisionId: first.value.id,
    });
    expect(fractional.ok).toBe(false);
  });

  it('refuses an explicit parent that is not the previous revision', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const first = createRevision(unit, revisionBase, null, ids, fixedClock);
    if (!first.ok) {
      throw new Error('fixture invalid');
    }
    const wrongParent = createRevision(unit, revisionBase, first.value, ids, fixedClock, {
      rev: 5,
      parentRevisionId: '00000000-0000-4000-8000-999999999999',
    });
    expect(wrongParent.ok).toBe(false);
    const orphanWithParent = createRevision(unit, revisionBase, null, ids, fixedClock, {
      rev: 5,
      parentRevisionId: first.value.id,
    });
    expect(orphanWithParent.ok).toBe(false);
  });

  it('rejects origin and actor mismatches and machine text posing as human canonical', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const spoofedHuman = createRevision(
      unit,
      {
        ...revisionBase,
        origin: 'human',
        humanStatement: 'Canonical statement.',
        machineStatement: null,
        actor: { kind: 'machine', runId: 'run-1', blueprintVersion: '1.0.0', model: 'm' },
      },
      null,
      ids,
      fixedClock,
    );
    expect(spoofedHuman.ok).toBe(false);

    const machineWithHumanTrack = createRevision(
      unit,
      {
        ...revisionBase,
        origin: 'machine',
        humanStatement: 'Canonical statement.',
        machineStatement: 'Canonical statement.',
      },
      null,
      ids,
      fixedClock,
    );
    expect(machineWithHumanTrack.ok).toBe(false);
  });

  it('rejects a previous revision that is not the unit current revision', () => {
    const unit = proposedUnit();
    const ids = sequentialIds();
    const first = createRevision(unit, revisionBase, null, ids, fixedClock);
    if (!first.ok) {
      throw new Error('fixture invalid');
    }
    const linkedUnit = Object.freeze({ ...unit, currentRevisionId: first.value.id });
    const staleParent = Object.freeze({
      ...first.value,
      id: '00000000-0000-4000-8000-999999999999',
    });
    const second = createRevision(
      linkedUnit,
      { ...revisionBase, changeKind: 'edit', changeReason: 'edit' },
      staleParent,
      ids,
      fixedClock,
    );
    expect(second.ok).toBe(false);
  });
});

describe('isHumanActor', () => {
  it('treats only non-empty human ids as human deciders', () => {
    expect(isHumanActor('jane.doe')).toBe(true);
    expect(isHumanActor('')).toBe(false);
    expect(isHumanActor('   ')).toBe(false);
    expect(isHumanActor('RUN:018f1234')).toBe(false);
    expect(isHumanActor('job:batch-1')).toBe(false);
    expect(isHumanActor(' run:018f1234')).toBe(false);
  });
});

describe('validateEvidence', () => {
  it('accepts supported locator shapes and rejects unknown shapes', () => {
    const section = validateEvidence({
      sourceId: 'source-1',
      locator: { section: 'Background' },
      stance: 'supports',
    });
    expect(section.ok).toBe(true);

    const path = validateEvidence({
      sourceId: 'source-1',
      locator: {
        path: 'src/a.ts',
        commit: 'abc123',
        startLine: 10,
        endLine: 12,
      },
      stance: 'mentions',
    });
    expect(path.ok).toBe(true);

    const bad = validateEvidence({
      sourceId: 'source-1',
      locator: { foo: 'bar' },
      stance: 'supports',
    });
    expect(bad.ok).toBe(false);
  });

  it('rejects invalid line ranges, extra locator keys, bad stances and page zero', () => {
    const invertedLines = validateEvidence({
      sourceId: 'source-1',
      locator: {
        path: 'src/a.ts',
        commit: 'abc123',
        startLine: 12,
        endLine: 10,
      },
      stance: 'supports',
    });
    expect(invertedLines.ok).toBe(false);

    const extraKeys = validateEvidence({
      sourceId: 'source-1',
      locator: { section: 'Intro', extra: true },
      stance: 'supports',
    });
    expect(extraKeys.ok).toBe(false);

    const badStance = validateEvidence({
      sourceId: 'source-1',
      locator: { section: 'Intro' },
      stance: 'unknown' as 'supports',
    });
    expect(badStance.ok).toBe(false);

    const pageZero = validateEvidence({
      sourceId: 'source-1',
      locator: { page: 0 },
      stance: 'supports',
    });
    expect(pageZero.ok).toBe(false);
  });
});

describe('acceptRevision', () => {
  it('rejects acceptance when machine origin has no evidence or human authorship', () => {
    const unit = proposedUnit();
    const revisionResult = createRevision(unit, revisionBase, null, sequentialIds(), fixedClock);
    if (!revisionResult.ok) {
      throw new Error('fixture invalid');
    }
    const decision = {
      decidedBy: 'jane.doe',
      decidedAt: '2026-03-28T12:05:00.000Z' as const,
    };
    const accepted = acceptRevision(revisionResult.value, unit, decision, []);
    expect(accepted.ok).toBe(false);
    if (!accepted.ok) {
      expect(accepted.error.code).toBe('invariant_violated');
    }
  });

  it('rejects run and job actors as deciders and accepts when a human decides with evidence', () => {
    const unit = proposedUnit();
    const revisionResult = createRevision(unit, revisionBase, null, sequentialIds(), fixedClock);
    if (!revisionResult.ok) {
      throw new Error('fixture invalid');
    }
    const evidence = [
      {
        id: 'ev-1',
        revisionId: revisionResult.value.id,
        sourceId: 'source-1',
        locator: { section: 'Notes' } as const,
        quote: 'quote',
        stance: 'supports' as const,
      },
    ];
    const runDecision = {
      decidedBy: 'run:018f1234-5678-7890-abcd-ef1234567890',
      decidedAt: '2026-03-28T12:05:00.000Z' as const,
    };
    const forbidden = acceptRevision(revisionResult.value, unit, runDecision, evidence);
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('forbidden');
    }

    const jobDecision = {
      decidedBy: 'job:nightly-ingest',
      decidedAt: '2026-03-28T12:05:30.000Z' as const,
    };
    const jobForbidden = acceptRevision(revisionResult.value, unit, jobDecision, evidence);
    expect(jobForbidden.ok).toBe(false);

    const humanDecision = {
      decidedBy: 'jane.doe',
      decidedAt: '2026-03-28T12:06:00.000Z' as const,
    };
    const accepted = acceptRevision(revisionResult.value, unit, humanDecision, evidence);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.value.reviewStatus).toBe('accepted');
      expect(accepted.value.reviewedBy).toBe('jane.doe');
    }
  });

  it('rejects depth-three canonical text that remains machine-authored', () => {
    const unit = proposedUnit(3, 'insight');
    const revisionResult = createRevision(
      unit,
      {
        ...revisionBase,
        schemaId: 'ambrosio.ku/insight@1',
        statement: 'Machine insight text.',
        machineStatement: 'Machine insight text.',
      },
      null,
      sequentialIds(),
      fixedClock,
    );
    if (!revisionResult.ok) {
      throw new Error('fixture invalid');
    }
    const evidence = [
      {
        id: 'ev-1',
        revisionId: revisionResult.value.id,
        sourceId: 'source-1',
        locator: { page: 3 } as const,
        quote: null,
        stance: 'supports' as const,
      },
    ];
    const accepted = acceptRevision(
      revisionResult.value,
      unit,
      { decidedBy: 'jane.doe', decidedAt: '2026-03-28T12:07:00.000Z' },
      evidence,
    );
    expect(accepted.ok).toBe(false);
    if (!accepted.ok) {
      expect(accepted.error.code).toBe('invariant_violated');
    }
  });

  it('accepts depth-three human canonical text and rejects machine origin even with matching tracks', () => {
    const unit = proposedUnit(3, 'insight');
    const humanRevision = createRevision(
      unit,
      {
        ...humanRevisionBase,
        schemaId: 'ambrosio.ku/insight@1',
        statement: 'Human insight.',
        humanStatement: 'Human insight.',
      },
      null,
      sequentialIds(),
      fixedClock,
    );
    if (!humanRevision.ok) {
      throw new Error('fixture invalid');
    }
    const acceptedHuman = acceptRevision(
      humanRevision.value,
      unit,
      { decidedBy: 'jane.doe', decidedAt: '2026-03-28T12:08:00.000Z' },
      [],
    );
    expect(acceptedHuman.ok).toBe(true);

    const machineRevision = createRevision(
      unit,
      {
        ...revisionBase,
        schemaId: 'ambrosio.ku/insight@1',
        statement: 'Machine insight.',
        machineStatement: 'Machine insight.',
        humanStatement: 'Machine insight.',
        origin: 'machine',
      },
      null,
      sequentialIds(),
      fixedClock,
    );
    expect(machineRevision.ok).toBe(false);
  });

  it('ignores evidence linked to another revision or non-supporting stances', () => {
    const unit = proposedUnit();
    const revisionResult = createRevision(unit, revisionBase, null, sequentialIds(), fixedClock);
    if (!revisionResult.ok) {
      throw new Error('fixture invalid');
    }
    const otherRevisionEvidence = [
      {
        id: 'ev-1',
        revisionId: 'other-revision',
        sourceId: 'source-1',
        locator: { section: 'Notes' } as const,
        quote: null,
        stance: 'supports' as const,
      },
      {
        id: 'ev-2',
        revisionId: revisionResult.value.id,
        sourceId: 'source-1',
        locator: { section: 'Notes' } as const,
        quote: null,
        stance: 'contradicts' as const,
      },
    ];
    const rejected = acceptRevision(
      revisionResult.value,
      unit,
      { decidedBy: 'jane.doe', decidedAt: '2026-03-28T12:09:00.000Z' },
      otherRevisionEvidence,
    );
    expect(rejected.ok).toBe(false);
  });
});

describe('rejectRevision', () => {
  it('records a human rejection decision on a proposed revision', () => {
    const unit = proposedUnit();
    const revisionResult = createRevision(unit, revisionBase, null, sequentialIds(), fixedClock);
    if (!revisionResult.ok) {
      throw new Error('fixture invalid');
    }
    const rejected = rejectRevision(revisionResult.value, {
      decidedBy: 'jane.doe',
      decidedAt: '2026-03-28T12:10:00.000Z',
    });
    expect(rejected.ok).toBe(true);
    if (rejected.ok) {
      expect(rejected.value.reviewStatus).toBe('rejected');
      expect(rejected.value.reviewedBy).toBe('jane.doe');
    }
  });
});

describe('canonicalOrigin and isMachineUnconfirmed', () => {
  it('reports the accepted track and flags machine-canonical units awaiting confirmation', () => {
    const unit = proposedUnit();
    const revisionResult = createRevision(unit, revisionBase, null, sequentialIds(), fixedClock);
    if (!revisionResult.ok) {
      throw new Error('fixture invalid');
    }
    expect(canonicalOrigin(revisionResult.value)).toBeNull();

    const evidence = [
      {
        id: 'ev-1',
        revisionId: revisionResult.value.id,
        sourceId: 'source-1',
        locator: { section: 'Notes' } as const,
        quote: null,
        stance: 'supports' as const,
      },
    ];
    const accepted = acceptRevision(
      revisionResult.value,
      unit,
      { decidedBy: 'jane.doe', decidedAt: '2026-03-28T12:11:00.000Z' },
      evidence,
    );
    if (!accepted.ok) {
      throw new Error('fixture invalid');
    }
    expect(canonicalOrigin(accepted.value)).toBe('machine');
    expect(isMachineUnconfirmed(unit, accepted.value)).toBe(true);
    expect(isMachineUnconfirmed({ ...unit, humanConfirmed: true }, accepted.value)).toBe(false);

    const humanRevision = createRevision(
      unit,
      humanRevisionBase,
      accepted.value,
      sequentialIds(),
      fixedClock,
    );
    if (!humanRevision.ok) {
      throw new Error('fixture invalid');
    }
    const acceptedHuman = acceptRevision(
      humanRevision.value,
      unit,
      { decidedBy: 'jane.doe', decidedAt: '2026-03-28T12:12:00.000Z' },
      [],
    );
    if (!acceptedHuman.ok) {
      throw new Error('fixture invalid');
    }
    expect(canonicalOrigin(acceptedHuman.value)).toBe('human');
    expect(isMachineUnconfirmed(unit, acceptedHuman.value)).toBe(false);
  });
});

describe('acceptRevision change kind versus unit status', () => {
  function revisionOfKind(unit: KnowledgeUnit, changeKind: 'edit' | 'restore' | 'deprecate') {
    const created = createRevision(
      unit,
      { ...humanRevisionBase, changeKind },
      null,
      sequentialIds(),
      fixedClock,
    );
    if (!created.ok) {
      throw new Error('fixture invalid');
    }
    return created.value;
  }
  const decision = { decidedBy: 'jane.doe', decidedAt: '2026-03-28T12:05:00.000Z' as const };

  it('accepts only restore revisions on deprecated and superseded units', () => {
    for (const status of ['deprecated', 'superseded'] as const) {
      const unit = Object.freeze({ ...proposedUnit(), status });
      expect(acceptRevision(revisionOfKind(unit, 'edit'), unit, decision, []).ok).toBe(false);
      expect(acceptRevision(revisionOfKind(unit, 'restore'), unit, decision, []).ok).toBe(true);
    }
  });

  it('accepts only content revisions on proposed units and no restore on accepted units', () => {
    const proposed = proposedUnit();
    expect(acceptRevision(revisionOfKind(proposed, 'deprecate'), proposed, decision, []).ok).toBe(
      false,
    );
    expect(acceptRevision(revisionOfKind(proposed, 'edit'), proposed, decision, []).ok).toBe(true);
    const accepted = Object.freeze({ ...proposed, status: 'accepted' as const });
    expect(acceptRevision(revisionOfKind(accepted, 'restore'), accepted, decision, []).ok).toBe(
      false,
    );
  });

  it('refuses a first revision for a unit that already has a current revision', () => {
    const unit = Object.freeze({ ...proposedUnit(), currentRevisionId: 'rev-existing' });
    const result = createRevision(unit, humanRevisionBase, null, sequentialIds(), fixedClock);
    expect(result.ok).toBe(false);
  });
});

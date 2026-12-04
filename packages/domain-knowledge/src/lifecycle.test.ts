// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  acceptRevision,
  createRevision,
  rejectRevision,
  type CreateRevisionInput,
  type KuRevision,
} from './revision';
import { createUnit, type CreateUnitInput, type KnowledgeUnit } from './unit';
import { deprecate, restore, supersede, transitionUnit } from './lifecycle';

const baseInput: CreateUnitInput = {
  workspaceId: 'ws-1',
  key: 'acme/platform/service-a',
  flavour: 'system-component',
  dok: 1,
  confidence: 'verified',
  classification: 'internal',
  halfLife: 'short',
  scope: { domains: ['platform'], concepts: [], repos: [] },
  body: { responsibilities: ['serve traffic'] },
};

const fixedClock = { now: (): Date => new Date('2026-03-28T12:00:00.000Z') };

function sequentialIds(): { next(): string } {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

const sharedIds = sequentialIds();

const humanDecision = {
  decidedBy: 'jane.doe',
  decidedAt: '2026-03-28T12:05:00.000Z' as const,
};

const revisionInput: CreateRevisionInput = {
  schemaId: 'ambrosio.ku/system-component@1',
  body: baseInput.body,
  statement: 'Service A serves traffic.',
  origin: 'human',
  actor: { kind: 'human', userId: 'jane.doe' },
  changeKind: 'create',
  changeReason: 'authored',
  humanStatement: 'Service A serves traffic.',
};

function unitWithKey(key: string): KnowledgeUnit {
  const created = createUnit({ ...baseInput, key }, sharedIds, fixedClock);
  if (!created.ok) {
    throw new Error('fixture invalid');
  }
  return created.value;
}

function acceptContentRevision(
  unit: KnowledgeUnit,
  input: CreateRevisionInput,
  previous: KuRevision | null,
): KuRevision {
  const created = createRevision(unit, input, previous, sharedIds, fixedClock);
  if (!created.ok) {
    throw new Error('fixture invalid');
  }
  const accepted = acceptRevision(created.value, unit, humanDecision, []);
  if (!accepted.ok) {
    throw new Error('fixture invalid');
  }
  return accepted.value;
}

describe('transitionUnit', () => {
  it('allows proposed to accepted to superseded and blocks rejected to accepted', () => {
    const proposed = unitWithKey('acme/platform/service-a');
    const acceptedRevision = acceptContentRevision(proposed, revisionInput, null);
    const accepted = transitionUnit(proposed, 'accepted', { statusRevision: acceptedRevision });
    expect(accepted.ok).toBe(true);

    const successor = unitWithKey('acme/platform/service-b');
    const acceptedUnit = accepted.ok ? accepted.value : proposed;
    const supersedeRevision = acceptContentRevision(
      acceptedUnit,
      { ...revisionInput, changeKind: 'supersede', changeReason: 'replaced by successor' },
      acceptedRevision,
    );
    const superseded = supersede(acceptedUnit, successor, supersedeRevision);
    expect(superseded.ok).toBe(true);
    if (superseded.ok) {
      expect(superseded.value.status).toBe('superseded');
      expect(superseded.value.supersededBy).toBe(successor.id);
      expect(superseded.value.currentRevisionId).toBe(supersedeRevision.id);
    }

    const rejectTarget = unitWithKey('acme/platform/reject-me');
    const proposedRevision = createRevision(
      rejectTarget,
      revisionInput,
      null,
      sharedIds,
      fixedClock,
    );
    if (!proposedRevision.ok) {
      throw new Error('fixture invalid');
    }
    const rejectedRevision = rejectRevision(proposedRevision.value, humanDecision);
    if (!rejectedRevision.ok) {
      throw new Error('fixture invalid');
    }
    const rejected = transitionUnit(rejectTarget, 'rejected', {
      statusRevision: rejectedRevision.value,
    });
    expect(rejected.ok).toBe(true);
    if (rejected.ok) {
      const illegal = transitionUnit(rejected.value, 'accepted');
      expect(illegal.ok).toBe(false);
      if (!illegal.ok) {
        expect(illegal.error.code).toBe('invariant_violated');
      }
    }
  });
});

describe('supersede', () => {
  it('requires the same workspace and rejects self-supersession', () => {
    const unit = unitWithKey('acme/platform/origin');
    const acceptedRevision = acceptContentRevision(unit, revisionInput, null);
    const accepted = transitionUnit(unit, 'accepted', { statusRevision: acceptedRevision });
    if (!accepted.ok) {
      throw new Error('fixture invalid');
    }

    const supersedeRevision = acceptContentRevision(
      accepted.value,
      { ...revisionInput, changeKind: 'supersede', changeReason: 'replacement' },
      acceptedRevision,
    );
    const self = supersede(accepted.value, accepted.value, supersedeRevision);
    expect(self.ok).toBe(false);

    const otherWorkspace = createUnit(
      { ...baseInput, workspaceId: 'ws-2', key: 'acme/platform/other' },
      sharedIds,
      fixedClock,
    );
    if (!otherWorkspace.ok) {
      throw new Error('fixture invalid');
    }
    const crossWorkspace = supersede(accepted.value, otherWorkspace.value, supersedeRevision);
    expect(crossWorkspace.ok).toBe(false);
  });

  it('rejects a direct supersession cycle', () => {
    const predecessor = unitWithKey('acme/platform/predecessor');
    const predecessorRevision = acceptContentRevision(predecessor, revisionInput, null);
    const acceptedPredecessor = transitionUnit(predecessor, 'accepted', {
      statusRevision: predecessorRevision,
    });
    if (!acceptedPredecessor.ok) {
      throw new Error('fixture invalid');
    }

    const successor = unitWithKey('acme/platform/successor');
    const patchedSuccessor = Object.freeze({
      ...successor,
      supersededBy: acceptedPredecessor.value.id,
    });
    const supersedeRevision = acceptContentRevision(
      acceptedPredecessor.value,
      { ...revisionInput, changeKind: 'supersede', changeReason: 'replacement' },
      predecessorRevision,
    );
    const cycle = supersede(acceptedPredecessor.value, patchedSuccessor, supersedeRevision);
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) {
      expect(cycle.error.code).toBe('validation_failed');
    }
  });
});

describe('restore', () => {
  it('returns a deprecated unit to accepted only through an accepted restore revision', () => {
    const unit = unitWithKey('acme/platform/deprecated-service');
    const acceptedRevision = acceptContentRevision(unit, revisionInput, null);
    const accepted = transitionUnit(unit, 'accepted', { statusRevision: acceptedRevision });
    if (!accepted.ok) {
      throw new Error('fixture invalid');
    }
    const deprecateRevision = acceptContentRevision(
      accepted.value,
      { ...revisionInput, changeKind: 'deprecate', changeReason: 'outdated' },
      acceptedRevision,
    );
    const deprecated = deprecate(accepted.value, deprecateRevision);
    expect(deprecated.ok).toBe(true);

    const withoutRevision = transitionUnit(deprecated.ok ? deprecated.value : unit, 'accepted');
    expect(withoutRevision.ok).toBe(false);

    const proposedRestore = createRevision(
      unit,
      { ...revisionInput, changeKind: 'restore', changeReason: 'still accurate' },
      deprecateRevision,
      sharedIds,
      fixedClock,
    );
    if (!proposedRestore.ok) {
      throw new Error('fixture invalid');
    }
    const rejectedRestore = restore(deprecated.ok ? deprecated.value : unit, proposedRestore.value);
    expect(rejectedRestore.ok).toBe(false);

    const acceptedRestoreRevision = acceptContentRevision(
      deprecated.ok ? deprecated.value : unit,
      { ...revisionInput, changeKind: 'restore', changeReason: 'still accurate' },
      deprecateRevision,
    );
    const restored = restore(deprecated.ok ? deprecated.value : unit, acceptedRestoreRevision);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.value.status).toBe('accepted');
      expect(restored.value.supersededBy).toBeNull();
      expect(restored.value.currentRevisionId).toBe(acceptedRestoreRevision.id);
    }
  });
});

function acceptedUnitFixture(key: string): {
  readonly unit: KnowledgeUnit;
  readonly revision: KuRevision;
} {
  const proposed = unitWithKey(key);
  const revision = acceptContentRevision(proposed, revisionInput, null);
  const accepted = transitionUnit(proposed, 'accepted', { statusRevision: revision });
  if (!accepted.ok) {
    throw new Error('fixture invalid');
  }
  return { unit: accepted.value, revision };
}

function decidedRevision(
  fixture: { readonly unit: KnowledgeUnit; readonly revision: KuRevision },
  changeKind: 'deprecate' | 'supersede' | 'restore',
): KuRevision {
  return acceptContentRevision(
    fixture.unit,
    { ...revisionInput, changeKind, changeReason: 'decided change' },
    fixture.revision,
  );
}

describe('transitionUnit from accepted', () => {
  it('moves an accepted unit to deprecated and superseded through decided revisions', () => {
    const fixture = acceptedUnitFixture('acme/platform/accepted-moves');
    const deprecateRevision = decidedRevision(fixture, 'deprecate');
    const deprecated = transitionUnit(fixture.unit, 'deprecated', {
      statusRevision: deprecateRevision,
    });
    expect(deprecated.ok).toBe(true);
    if (deprecated.ok) {
      expect(deprecated.value.status).toBe('deprecated');
      expect(deprecated.value.currentRevisionId).toBe(deprecateRevision.id);
    }

    const successor = unitWithKey('acme/platform/accepted-moves-successor');
    const supersedeRevision = decidedRevision(fixture, 'supersede');
    const superseded = transitionUnit(fixture.unit, 'superseded', {
      statusRevision: supersedeRevision,
      successor,
    });
    expect(superseded.ok).toBe(true);
    if (superseded.ok) {
      expect(superseded.value.status).toBe('superseded');
      expect(superseded.value.supersededBy).toBe(successor.id);
    }
  });

  it('refuses deprecation or supersession without the decided revision or successor', () => {
    const fixture = acceptedUnitFixture('acme/platform/accepted-missing');
    const noRevision = transitionUnit(fixture.unit, 'deprecated');
    expect(noRevision.ok).toBe(false);
    const noSuccessor = transitionUnit(fixture.unit, 'superseded', {
      statusRevision: decidedRevision(fixture, 'supersede'),
    });
    expect(noSuccessor.ok).toBe(false);
    if (!noSuccessor.ok) {
      expect(noSuccessor.error.code).toBe('invariant_violated');
    }
    const wrongKind = transitionUnit(fixture.unit, 'deprecated', {
      statusRevision: decidedRevision(fixture, 'supersede'),
    });
    expect(wrongKind.ok).toBe(false);
  });

  it('refuses accepted to proposed and accepted to rejected', () => {
    const fixture = acceptedUnitFixture('acme/platform/accepted-back');
    for (const target of ['proposed', 'rejected'] as const) {
      const result = transitionUnit(fixture.unit, target, {
        statusRevision: decidedRevision(fixture, 'deprecate'),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('invariant_violated');
      }
    }
  });
});

describe('lifecycle decider identity', () => {
  it.each([
    ['run:018f1234', 'a'],
    ['job:nightly', 'b'],
    ['RUN:018f1234', 'c'],
    [' job:x', 'd'],
  ])('refuses every transition whose decision was recorded by %s', (decider, slug) => {
    const fixture = acceptedUnitFixture(`acme/platform/machine-decider-${slug}`);
    const forged = (revision: KuRevision): KuRevision => ({
      ...revision,
      reviewedBy: decider,
    });
    const successor = unitWithKey(`acme/platform/machine-successor-${slug}`);

    const proposedUnit = unitWithKey(`acme/platform/machine-proposed-${slug}`);
    const accept = transitionUnit(proposedUnit, 'accepted', {
      statusRevision: forged(acceptContentRevision(proposedUnit, revisionInput, null)),
    });
    const depr = deprecate(fixture.unit, forged(decidedRevision(fixture, 'deprecate')));
    const sup = supersede(fixture.unit, successor, forged(decidedRevision(fixture, 'supersede')));

    const deprecatedUnit = Object.freeze({ ...fixture.unit, status: 'deprecated' as const });
    const rest = restore(
      deprecatedUnit,
      forged(decidedRevision({ unit: deprecatedUnit, revision: fixture.revision }, 'restore')),
    );

    for (const result of [accept, depr, sup, rest]) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    }
  });

  it('refuses a decision with no recorded decision time', () => {
    const fixture = acceptedUnitFixture('acme/platform/no-decision-time');
    const revision = { ...decidedRevision(fixture, 'deprecate'), reviewedAt: null };
    const result = deprecate(fixture.unit, revision);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });
});

// SPDX-License-Identifier: Apache-2.0
import type { Classification } from '@ambrosio/domain-knowledge';
import { appError, type AppError, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { PURGE_RESIDUAL_STORES, buildRecheckProposal } from './source-event-service';
import type { SourceEventInput } from './ports/source-events';
import { TEST_WORKSPACE_ID, seedAcceptedUnit, testUuid } from './testing/accept-fakes';
import {
  buildIngestHarness,
  buildSourceSnapshot,
  type IngestHarness,
} from './testing/ingest-fakes';

const START = '2026-03-02T09:00:00.000Z';
const HOUR_MS = 3_600_000;
const SOURCE = 'source-1';
const OTHER_SOURCE = 'source-2';

type UnitRef = { readonly id: string; readonly key: string };

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function failure<T>(result: Result<T>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

function newHarness(): IngestHarness {
  return buildIngestHarness({ clockStart: START });
}

function seedSource(
  h: IngestHarness,
  id: string = SOURCE,
  classification: Classification = 'internal',
): string {
  const snapshot = buildSourceSnapshot(id, { classification });
  h.sourceStore.seed(snapshot);
  return snapshot.contentHash;
}

function seedUnit(
  h: IngestHarness,
  n: number,
  key: string,
  sourceIds: readonly string[] = [SOURCE],
): UnitRef {
  const id = testUuid(n);
  const { revision } = seedAcceptedUnit(h.state, { id, key, humanConfirmed: false });
  for (const sourceId of sourceIds) {
    h.state.seedEvidence(
      {
        id: `evidence-${String(n)}-${sourceId}`,
        revisionId: revision.id,
        sourceId,
        locator: { section: 'A' },
        quote: 'quoted text',
        stance: 'supports',
      },
      { supportLabel: 'entailed' },
    );
  }
  h.state.syncEffectiveClassification(id);
  return { id, key };
}

function linkDependent(h: IngestHarness, from: UnitRef, to: UnitRef): void {
  h.state.relations.push({
    fromUnitId: from.id,
    toUnitId: to.id,
    relation: 'depends_on',
    origin: 'human',
    changesetId: null,
    validFrom: null,
    validTo: null,
    status: 'accepted',
  });
}

function event(overrides: Partial<SourceEventInput> = {}): SourceEventInput {
  return {
    sourceId: SOURCE,
    kind: 'deleted',
    actor: 'owner',
    ownerAction: true,
    retentionExpiry: false,
    newClassification: null,
    reason: 'the owner withdrew the document',
    ...overrides,
  };
}

function reclassification(
  to: Classification,
  overrides: Partial<SourceEventInput> = {},
): SourceEventInput {
  return event({
    kind: 'reclassified',
    newClassification: to,
    reason: 'sensitivity changed',
    ...overrides,
  });
}

function effectiveOf(h: IngestHarness, unit: UnitRef): string | undefined {
  return h.state.effective.get(unit.id);
}

function confidenceOf(h: IngestHarness, unit: UnitRef): string | undefined {
  return h.state.units.get(unit.id)?.confidence;
}

function domainEventTypes(h: IngestHarness): readonly string[] {
  return h.events.events.map((entry) => entry.type);
}

function registerPurgeApproval(
  h: IngestHarness,
  sourceId: string,
  sha: string,
  approvalId = 'purge-approval-1',
): string {
  h.approvals.register(approvalId, { sourceId, snapshotSha256: sha }, 'privacy.purge');
  return approvalId;
}

async function pendingPurges(
  h: IngestHarness,
): Promise<readonly { readonly sourceId: string; readonly snapshotSha256: string }[]> {
  return value(await h.reviewUow.read((tx) => h.purgePort.listPending(tx, 10)));
}

describe('SourceEventService reclassification', () => {
  it('tightens every dependent unit in the same transaction that appends the event', async () => {
    const h = newHarness();
    seedSource(h);
    const first = seedUnit(h, 101, 'acme/rules/first');
    const second = seedUnit(h, 102, 'acme/rules/second');
    expect(effectiveOf(h, first)).toBe('internal');

    const recorded = value(
      await h.sourceEventService.record(h.ctx(), reclassification('restricted')),
    );

    expect(recorded).toEqual({ eventId: 'source-event-0001', affectedUnits: 2, staleUnits: 0 });
    expect(effectiveOf(h, first)).toBe('restricted');
    expect(effectiveOf(h, second)).toBe('restricted');
    const begin = h.log.indexOf('begin');
    const appended = h.log.indexOf('events.append:reclassified');
    const tightened = h.log.indexOf(`units.tighten:${first.id},${second.id}`);
    const commit = h.log.indexOf('commit');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(appended).toBeGreaterThan(begin);
    expect(tightened).toBeGreaterThan(appended);
    expect(commit).toBeGreaterThan(tightened);
    expect(h.log.count('commit')).toBe(1);
    expect(domainEventTypes(h)).toEqual(['source.event_recorded']);
    expect(h.events.events[0]?.payload).toMatchObject({
      workspaceId: TEST_WORKSPACE_ID,
      sourceEventId: 'source-event-0001',
      sourceId: SOURCE,
      kind: 'reclassified',
    });
    expect(h.dirty.unitsFor('source_event')).toEqual([first.id, second.id]);
  });

  it('tightens the dependents of a source whose access was narrowed', async () => {
    const h = newHarness();
    seedSource(h);
    const unit = seedUnit(h, 101, 'acme/rules/narrowed');

    value(
      await h.sourceEventService.record(
        h.ctx(),
        event({
          kind: 'access_narrowed',
          newClassification: 'confidential',
          reason: 'access narrowed',
        }),
      ),
    );

    expect(effectiveOf(h, unit)).toBe('confidential');
    expect(h.sourceEvents.all()[0]).toMatchObject({ kind: 'access_narrowed', sourceId: SOURCE });
  });

  it('takes the unit locks, then the exclusive source lock, then reads the dependents again', async () => {
    const h = newHarness();
    seedSource(h);
    const first = seedUnit(h, 101, 'acme/rules/first');
    const second = seedUnit(h, 102, 'acme/rules/second');

    value(await h.sourceEventService.record(h.ctx(), reclassification('restricted')));

    const preRead = h.log.indexOf(`evidence.dependents:${SOURCE}`);
    const unitLock = h.log.indexOf(`units.lock:${first.id},${second.id}`);
    const sourceLock = h.log.indexOf(`sources.lock:${SOURCE}`);
    const postRead = h.log.indexOf(`evidence.dependents:${SOURCE}`, sourceLock);
    expect(preRead).toBeGreaterThanOrEqual(0);
    expect(unitLock).toBeGreaterThan(preRead);
    expect(sourceLock).toBeGreaterThan(unitLock);
    expect(postRead).toBeGreaterThan(sourceLock);
  });

  it('re-runs the transaction once when a unit joins the dependent set between the two reads', async () => {
    const h = newHarness();
    seedSource(h);
    const original = seedUnit(h, 101, 'acme/rules/original');
    const joiner = seedUnit(h, 102, 'acme/rules/joiner', [OTHER_SOURCE]);
    h.evidence.joinOnNextSourceLock(joiner.id);

    const recorded = value(
      await h.sourceEventService.record(h.ctx(), reclassification('restricted')),
    );

    expect(recorded.affectedUnits).toBe(2);
    expect(h.log.count('begin')).toBe(2);
    expect(h.log.count('rollback')).toBe(1);
    expect(h.sourceEvents.all()).toHaveLength(1);
    expect(effectiveOf(h, original)).toBe('restricted');
    expect(h.state.units.get(joiner.id)).toBeDefined();
    expect(domainEventTypes(h)).toEqual(['source.event_recorded']);
  });

  it('returns the conflict when the re-run meets another unit that joined', async () => {
    const h = newHarness();
    seedSource(h);
    seedUnit(h, 101, 'acme/rules/original');
    const firstJoiner = seedUnit(h, 102, 'acme/rules/joiner-one', [OTHER_SOURCE]);
    const secondJoiner = seedUnit(h, 103, 'acme/rules/joiner-two', [OTHER_SOURCE]);
    h.evidence.joinOnNextSourceLock(firstJoiner.id);
    h.evidence.joinOnNextSourceLock(secondJoiner.id);

    const result = await h.sourceEventService.record(h.ctx(), reclassification('restricted'));

    const error = failure(result);
    expect(error.code).toBe('conflict');
    expect(error.details?.['reason']).toBe('dependent_set_changed');
    expect(h.log.count('begin')).toBe(2);
    expect(h.sourceEvents.all()).toHaveLength(0);
    expect(domainEventTypes(h)).toEqual([]);
  });

  it('refuses a looser classification, reading the current value from the latest event and not from the source row', async () => {
    const h = newHarness();
    seedSource(h);
    seedUnit(h, 101, 'acme/rules/guarded');
    value(await h.sourceEventService.record(h.ctx(), reclassification('confidential')));
    expect(h.sourceStore.all()[0]?.classification).toBe('internal');

    const looser = await h.sourceEventService.record(h.ctx(), reclassification('internal'));
    const same = await h.sourceEventService.record(h.ctx(), reclassification('confidential'));
    const tighter = await h.sourceEventService.record(h.ctx(), reclassification('restricted'));

    const error = failure(looser);
    expect(error.code).toBe('validation_failed');
    expect(error.details?.['reason']).toBe('reclassification_loosens');
    expect(same.ok).toBe(true);
    expect(tighter.ok).toBe(true);
    expect(h.sourceEvents.all().map((entry) => entry.newClassification)).toEqual([
      'confidential',
      'confidential',
      'restricted',
    ]);
  });

  it('requires a new classification, an existing source of this workspace and a reason', async () => {
    const h = newHarness();
    seedSource(h);
    h.sourceStore.seed(buildSourceSnapshot('source-foreign', { workspaceId: 'other-workspace' }));

    const missingClassification = await h.sourceEventService.record(
      h.ctx(),
      event({ kind: 'reclassified', newClassification: null }),
    );
    const unknown = await h.sourceEventService.record(
      h.ctx(),
      reclassification('restricted', { sourceId: 'nope' }),
    );
    const foreign = await h.sourceEventService.record(
      h.ctx(),
      reclassification('restricted', { sourceId: 'source-foreign' }),
    );
    const blank = await h.sourceEventService.record(
      h.ctx(),
      reclassification('restricted', { reason: '  ' }),
    );

    expect(failure(missingClassification).details?.['reason']).toBe('classification_required');
    expect(failure(unknown).code).toBe('not_found');
    expect(failure(foreign).code).toBe('not_found');
    expect(failure(blank).code).toBe('validation_failed');
    expect(h.sourceEvents.all()).toHaveLength(0);
  });
});

describe('SourceEventService withdrawal', () => {
  it.each(['deleted', 'corrected'] as const)(
    'marks a unit stale, stages one re-verification proposal and queues the related units when a source is %s',
    async (kind) => {
      const h = newHarness();
      seedSource(h);
      const supported = seedUnit(h, 101, 'acme/rules/supported');
      const dependent = seedUnit(h, 102, 'acme/rules/dependent', [OTHER_SOURCE]);
      const flagged = testUuid(105);
      linkDependent(h, dependent, supported);
      h.retraction.flaggedForReview = [flagged];

      const recorded = value(await h.sourceEventService.record(h.ctx(), event({ kind })));

      expect(recorded).toMatchObject({ affectedUnits: 1, staleUnits: 1 });
      expect(confidenceOf(h, supported)).toBe('stale');
      const proposals = h.proposals.all();
      expect(proposals).toHaveLength(1);
      expect(proposals[0]).toMatchObject({
        op: 'DEPRECATE',
        riskClass: 'B',
        status: 'open',
        targetRef: supported.key,
      });
      expect(proposals[0]?.extras.flags).toContain('[SOURCE WITHDRAWN]');
      expect(proposals[0]?.extras.targetUnitId).toBe(supported.id);
      expect(h.dirty.unitsFor('source_event')).toEqual(
        [supported.id, dependent.id, flagged].sort(),
      );
      expect(h.retraction.calls).toEqual([
        {
          withdrawnSourceIds: [SOURCE],
          seedUnitIds: [supported.id],
          alreadyProposed: [supported.id],
        },
      ]);
      expect(h.log.count('retraction.apply')).toBe(1);
      expect(h.log.indexOf('retraction.apply')).toBeLessThan(h.log.indexOf('commit'));
      expect(domainEventTypes(h)).toEqual(['proposal.created', 'source.event_recorded']);
    },
  );

  it('keeps a unit that other live evidence still supports and proposes nothing for it', async () => {
    const h = newHarness();
    seedSource(h);
    seedSource(h, OTHER_SOURCE);
    const unit = seedUnit(h, 101, 'acme/rules/shared', [SOURCE, OTHER_SOURCE]);

    const recorded = value(await h.sourceEventService.record(h.ctx(), event()));

    expect(recorded).toMatchObject({ affectedUnits: 1, staleUnits: 0 });
    expect(confidenceOf(h, unit)).toBe('supported');
    expect(h.proposals.all()).toHaveLength(0);
    expect(h.retraction.calls).toEqual([
      { withdrawnSourceIds: [SOURCE], seedUnitIds: [unit.id], alreadyProposed: [] },
    ]);
  });

  it('lowers the effective classification of a unit when its only restricted evidence is withdrawn', async () => {
    const h = newHarness();
    seedSource(h, 'source-restricted', 'restricted');
    seedSource(h, OTHER_SOURCE);
    const unit = seedUnit(h, 101, 'acme/rules/mixed', ['source-restricted', OTHER_SOURCE]);
    expect(effectiveOf(h, unit)).toBe('restricted');

    value(await h.sourceEventService.record(h.ctx(), event({ sourceId: 'source-restricted' })));

    expect(effectiveOf(h, unit)).toBe('internal');
    expect(h.log.indexOf(`units.tighten:${unit.id}`)).toBeGreaterThan(
      h.log.indexOf('evidence.withdraw:source-restricted'),
    );
    expect(h.log.indexOf(`units.tighten:${unit.id}`)).toBeLessThan(h.log.indexOf('commit'));
  });

  it('rolls the whole event back when the retraction cascade fails', async () => {
    const h = newHarness();
    seedSource(h);
    const unit = seedUnit(h, 101, 'acme/rules/rolled-back');
    h.retraction.failWith = appError('external_failed', 'the cascade could not run');

    const result = await h.sourceEventService.record(h.ctx(), event());

    expect(failure(result).code).toBe('external_failed');
    expect(h.sourceEvents.all()).toHaveLength(0);
    expect(confidenceOf(h, unit)).toBe('supported');
    const rows = [...h.state.evidence.values()].flat();
    expect(rows.every((row) => row.withdrawnAt === null)).toBe(true);
    expect(h.proposals.all()).toHaveLength(0);
    expect(h.dirty.entries).toHaveLength(0);
    expect(domainEventTypes(h)).toEqual([]);
    expect(h.log.count('commit')).toBe(0);
  });

  it('rejects an upstream retention expiry as a deletion without opening a transaction', async () => {
    const h = newHarness();
    seedSource(h);
    seedUnit(h, 101, 'acme/rules/expiring');

    const result = await h.sourceEventService.record(
      h.ctx(),
      event({ ownerAction: false, retentionExpiry: true, actor: 'connector' }),
    );

    const error = failure(result);
    expect(error.code).toBe('validation_failed');
    expect(error.details?.['reason']).toBe('retention_expiry_not_deletion');
    expect(h.log.count('begin')).toBe(0);
    expect(h.sourceEvents.all()).toHaveLength(0);
  });

  it('refuses to record a purged event and leaves no purge in progress', async () => {
    const h = newHarness();
    seedSource(h);

    const result = await h.sourceEventService.record(h.ctx(), event({ kind: 'purged' as never }));

    const error = failure(result);
    expect(error.code).toBe('validation_failed');
    expect(error.details?.['reason']).toBe('kind_not_recordable');
    expect(h.sourceEvents.all()).toHaveLength(0);
    expect(await pendingPurges(h)).toEqual([]);
  });
});

describe('buildRecheckProposal', () => {
  it('quotes the visible revision in a Class B deprecation that carries the withdrawal flag', () => {
    const h = newHarness();
    seedSource(h);
    const ref = seedUnit(h, 101, 'acme/rules/quoted');
    const unit = h.state.units.get(ref.id);
    const revision = h.state.visibleRevisionOf(ref.id);
    if (unit === undefined || revision === undefined) {
      throw new Error('fixture unit is missing');
    }

    const candidate = buildRecheckProposal({
      id: testUuid(900),
      workspaceId: TEST_WORKSPACE_ID,
      unit,
      revision,
      reason: 'upstream_withdrawn',
    });

    expect(candidate.proposal).toMatchObject({
      id: testUuid(900),
      op: 'DEPRECATE',
      riskClass: 'B',
      baseRev: revision.rev,
      authorityClass: 'synthetic',
      flags: ['[UPSTREAM SUPPORT WITHDRAWN]'],
      target: { unitId: ref.id, unitKey: ref.key },
    });
    expect(candidate.proposal.payload).toMatchObject({
      statement: revision.statement,
      origin: 'machine',
    });
    expect(candidate.origin.key).toBe(`source_event:upstream_withdrawn:${ref.id}`);
  });
});

describe('PrivacyPurgeService', () => {
  it('withdraws the source, deletes it only through the privacy port and announces the purge', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const unit = seedUnit(h, 101, 'acme/rules/purged');
    const approvalId = registerPurgeApproval(h, SOURCE, sha);

    const result = value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    expect(result).toEqual({
      purged: true,
      backupsPredatingPurge: [],
      residualStores: PURGE_RESIDUAL_STORES,
    });
    expect(h.purgePort.deleted).toEqual([SOURCE]);
    expect(h.eraser.erased).toEqual([SOURCE]);
    expect(h.sourceStore.has(SOURCE)).toBe(false);
    expect(h.approvals.isConsumed(approvalId)).toBe(true);
    expect(h.approvals.consumed[0]).toMatchObject({
      action: 'privacy.purge',
      payload: { sourceId: SOURCE, snapshotSha256: sha },
    });
    expect(confidenceOf(h, unit)).toBe('stale');
    expect(h.sourceEvents.all().map((entry) => entry.kind)).toEqual(['deleted', 'purged']);
    expect(
      h.sourceEvents.all().every((entry) => entry.sourceId === null && entry.sourceKey === sha),
    ).toBe(true);
    expect(domainEventTypes(h)).toEqual([
      'proposal.created',
      'source.event_recorded',
      'source.purged',
    ]);
    expect(h.events.events[2]?.payload).toMatchObject({
      workspaceId: TEST_WORKSPACE_ID,
      sourceKey: sha,
      unitsAffected: 1,
    });
  });

  it('withdraws and consumes the approval in one transaction, before the file is erased', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    seedUnit(h, 101, 'acme/rules/ordered');
    const approvalId = registerPurgeApproval(h, SOURCE, sha);

    value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    expect(h.log.indexOf('events.append:deleted')).toBeGreaterThan(h.log.indexOf('begin'));
    expect(h.log.indexOf('events.append:purged')).toBeGreaterThan(
      h.log.indexOf('events.append:deleted'),
    );
    expect(h.log.indexOf('commit')).toBeGreaterThan(h.log.indexOf('events.append:purged'));
    expect(h.log.indexOf('evidence.withdraw')).toBeLessThan(h.log.indexOf('commit'));
  });

  it('does not record a withdrawal for a source that has no live evidence', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);

    value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    expect(h.sourceEvents.all().map((entry) => entry.kind)).toEqual(['purged']);
    expect(h.retraction.calls).toHaveLength(0);
  });

  it('lets the approval gate refuse a token issued for another action and withdraws nothing', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const unit = seedUnit(h, 101, 'acme/rules/guarded');
    h.approvals.register(
      'wrong-action',
      { sourceId: SOURCE, snapshotSha256: sha },
      'knowledge.accept',
    );

    const result = await h.purgeService.purge(h.ctx(), {
      sourceId: SOURCE,
      snapshotSha256: sha,
      approvalId: 'wrong-action',
    });

    expect(failure(result).code).toBe('approval_invalid');
    expect(h.sourceStore.has(SOURCE)).toBe(true);
    expect(h.sourceEvents.all()).toHaveLength(0);
    expect(confidenceOf(h, unit)).toBe('supported');
    expect(h.purgePort.deleted).toEqual([]);
    expect(h.eraser.erased).toEqual([]);
  });

  it('returns approval_required without an approval and deletes nothing', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const unit = seedUnit(h, 101, 'acme/rules/unapproved');

    const missing = await h.purgeService.purge(h.ctx(), {
      sourceId: SOURCE,
      snapshotSha256: sha,
      approvalId: undefined,
    });
    const blank = await h.purgeService.purge(h.ctx(), {
      sourceId: SOURCE,
      snapshotSha256: sha,
      approvalId: '',
    });

    expect(failure(missing).code).toBe('approval_required');
    expect(failure(blank).code).toBe('approval_required');
    expect(h.sourceStore.has(SOURCE)).toBe(true);
    expect(h.sourceEvents.all()).toHaveLength(0);
    expect(confidenceOf(h, unit)).toBe('supported');
    expect(h.purgePort.deleted).toEqual([]);
  });

  it('refuses an approval that was already consumed', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const other = seedSource(h, OTHER_SOURCE);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);
    value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    const replay = await h.purgeService.purge(h.ctx(), {
      sourceId: OTHER_SOURCE,
      snapshotSha256: other,
      approvalId,
    });

    expect(failure(replay).code).toBe('approval_used');
    expect(h.sourceStore.has(OTHER_SOURCE)).toBe(true);
  });

  it('refuses a snapshot hash that does not match the source, before any approval is consumed', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const otherSha = seedSource(h, OTHER_SOURCE);
    const approvalId = registerPurgeApproval(h, SOURCE, 'sha256:wrong');
    const pairApproval = registerPurgeApproval(h, OTHER_SOURCE, sha, 'pair-approval');

    const wrongHash = await h.purgeService.purge(h.ctx(), {
      sourceId: SOURCE,
      snapshotSha256: 'sha256:wrong',
      approvalId,
    });
    const mismatchedPair = await h.purgeService.purge(h.ctx(), {
      sourceId: OTHER_SOURCE,
      snapshotSha256: sha,
      approvalId: pairApproval,
    });

    for (const refused of [wrongHash, mismatchedPair]) {
      const error = failure(refused);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('payload_hash_mismatch');
    }
    expect(h.approvals.isConsumed(approvalId)).toBe(false);
    expect(h.approvals.isConsumed(pairApproval)).toBe(false);
    expect(h.sourceStore.has(SOURCE)).toBe(true);
    expect(h.sourceStore.has(OTHER_SOURCE)).toBe(true);
    expect(otherSha).not.toBe(sha);
    expect(h.purgePort.deleted).toEqual([]);
  });

  it('refuses a purge started by an automated actor and consumes nothing', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);

    const result = await h.purgeService.purge(h.ctx('run:worker'), {
      sourceId: SOURCE,
      snapshotSha256: sha,
      approvalId,
    });

    expect(result.ok).toBe(false);
    expect(h.approvals.isConsumed(approvalId)).toBe(false);
    expect(h.sourceStore.has(SOURCE)).toBe(true);
  });

  it('lists the backups created before the purge and none created after it', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);
    const now = h.clock.now().getTime();
    h.backups.backups = [
      { id: 'backup-b', createdAt: new Date(now - 2 * HOUR_MS).toISOString() },
      { id: 'backup-a', createdAt: new Date(now - HOUR_MS).toISOString() },
      { id: 'backup-later', createdAt: new Date(now + HOUR_MS).toISOString() },
    ];

    const result = value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    expect(result.backupsPredatingPurge).toEqual(['backup-a', 'backup-b']);
  });

  it('still reports a completed purge with an empty backup list when the backups cannot be listed', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);
    h.backups.failing = true;

    const result = value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    expect(result.purged).toBe(true);
    expect(result.backupsPredatingPurge).toEqual([]);
    expect(h.sourceStore.has(SOURCE)).toBe(false);
  });

  describe('when the file cannot be erased', () => {
    async function failFirstPurge(h: IngestHarness): Promise<{ sha: string; approvalId: string }> {
      const sha = seedSource(h);
      seedUnit(h, 101, 'acme/rules/in-progress');
      const approvalId = registerPurgeApproval(h, SOURCE, sha);
      h.eraser.failing = true;
      const failed = await h.purgeService.purge(h.ctx(), {
        sourceId: SOURCE,
        snapshotSha256: sha,
        approvalId,
      });
      const error = failure(failed);
      expect(error.code).toBe('external_failed');
      expect(error.details?.['path']).toBe(`sources/${SOURCE}`);
      return { sha, approvalId };
    }

    it('reports the leftover path and keeps the withdrawn source with its purged event', async () => {
      const h = newHarness();
      const { sha, approvalId } = await failFirstPurge(h);

      expect(h.sourceStore.has(SOURCE)).toBe(true);
      expect(h.purgePort.deleted).toEqual([]);
      expect(h.approvals.isConsumed(approvalId)).toBe(true);
      expect(h.sourceEvents.all().map((entry) => entry.kind)).toEqual(['deleted', 'purged']);
      expect(await pendingPurges(h)).toEqual([{ sourceId: SOURCE, snapshotSha256: sha }]);
      expect(domainEventTypes(h)).not.toContain('source.purged');
    });

    it('lets resumePending retry without a second approval until the file can be erased', async () => {
      const h = newHarness();
      await failFirstPurge(h);

      const stuck = value(await h.purgeService.resumePending(h.ctx(), {}));
      h.eraser.failing = false;
      const resumed = value(await h.purgeService.resumePending(h.ctx(), {}));
      const idle = value(await h.purgeService.resumePending(h.ctx(), {}));

      expect(stuck).toEqual({ resumed: 0, failed: 1 });
      expect(resumed).toEqual({ resumed: 1, failed: 0 });
      expect(idle).toEqual({ resumed: 0, failed: 0 });
      expect(h.purgePort.deleted).toEqual([SOURCE]);
      expect(h.approvals.consumed).toHaveLength(1);
      expect(domainEventTypes(h).filter((type) => type === 'source.purged')).toHaveLength(1);
    });

    it('resumes under a second purge call that carries no approval', async () => {
      const h = newHarness();
      const { sha } = await failFirstPurge(h);
      h.eraser.failing = false;

      const again = value(
        await h.purgeService.purge(h.ctx(), {
          sourceId: SOURCE,
          snapshotSha256: sha,
          approvalId: undefined,
        }),
      );

      expect(again.purged).toBe(true);
      expect(h.purgePort.deleted).toEqual([SOURCE]);
      expect(h.approvals.consumed).toHaveLength(1);
      expect(h.sourceEvents.all().filter((entry) => entry.kind === 'purged')).toHaveLength(1);
    });
  });

  it('treats a purge that already completed as done without reading an approval', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);
    value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );

    const repeated = await h.purgeService.purge(h.ctx(), {
      sourceId: SOURCE,
      snapshotSha256: sha,
      approvalId: undefined,
    });
    const unknown = await h.purgeService.purge(h.ctx(), {
      sourceId: 'never-seen',
      snapshotSha256: 'sha256:never-seen',
      approvalId: undefined,
    });

    expect(value(repeated).purged).toBe(true);
    expect(failure(unknown).code).toBe('not_found');
    expect(h.approvals.consumed).toHaveLength(1);
    expect(h.purgePort.deleted).toEqual([SOURCE]);
  });

  it('requires a new approval for bytes captured again after a purge and keeps their own classification', async () => {
    const h = newHarness();
    const sha = seedSource(h);
    const approvalId = registerPurgeApproval(h, SOURCE, sha);
    value(
      await h.purgeService.purge(h.ctx(), { sourceId: SOURCE, snapshotSha256: sha, approvalId }),
    );
    h.sourceStore.seed(
      buildSourceSnapshot(OTHER_SOURCE, { contentHash: sha, classification: 'confidential' }),
    );
    const unit = seedUnit(h, 102, 'acme/rules/recaptured', [OTHER_SOURCE]);

    const refused = await h.purgeService.purge(h.ctx(), {
      sourceId: OTHER_SOURCE,
      snapshotSha256: sha,
      approvalId: undefined,
    });

    expect(failure(refused).code).toBe('approval_required');
    expect(h.sourceStore.has(OTHER_SOURCE)).toBe(true);
    expect(h.sourceStore.all().find((row) => row.id === OTHER_SOURCE)?.classification).toBe(
      'confidential',
    );
    expect(h.purgePort.deleted).toEqual([SOURCE]);
    expect(confidenceOf(h, unit)).toBe('supported');
    expect(await pendingPurges(h)).toEqual([]);
  });

  describe('resumePending', () => {
    async function markPurgeStarted(
      h: IngestHarness,
      sourceId: string,
      sha: string,
    ): Promise<void> {
      value(
        await h.reviewUow.run((tx) =>
          h.sourceEvents.append(tx, {
            sourceId,
            sourceKey: sha,
            kind: 'purged',
            actor: 'owner',
            newClassification: null,
            reason: 'privacy purge',
            at: h.clock.iso(),
          }),
        ),
      );
    }

    it('completes a purge whose event still points at an existing row and consumes no approval', async () => {
      const h = newHarness();
      const sha = seedSource(h);
      await markPurgeStarted(h, SOURCE, sha);

      const result = value(await h.purgeService.resumePending(h.ctx(), {}));

      expect(result).toEqual({ resumed: 1, failed: 0 });
      expect(h.purgePort.deleted).toEqual([SOURCE]);
      expect(h.eraser.erased).toEqual([SOURCE]);
      expect(h.approvals.consumed).toHaveLength(0);
      expect(domainEventTypes(h)).toEqual(['source.purged']);
    });

    it('counts a failing delete as failed and still finishes the other purges', async () => {
      const h = newHarness();
      const firstSha = seedSource(h);
      const secondSha = seedSource(h, OTHER_SOURCE);
      await markPurgeStarted(h, SOURCE, firstSha);
      await markPurgeStarted(h, OTHER_SOURCE, secondSha);
      h.purgePort.failFor.add(SOURCE);

      const first = value(await h.purgeService.resumePending(h.ctx(), {}));

      expect(first).toEqual({ resumed: 1, failed: 1 });
      expect(h.sourceStore.has(SOURCE)).toBe(true);
      expect(h.sourceStore.has(OTHER_SOURCE)).toBe(false);

      h.purgePort.failFor.clear();
      const second = value(await h.purgeService.resumePending(h.ctx(), {}));
      const third = value(await h.purgeService.resumePending(h.ctx(), {}));

      expect(second).toEqual({ resumed: 1, failed: 0 });
      expect(third).toEqual({ resumed: 0, failed: 0 });
      expect(h.purgePort.deleted).toEqual([OTHER_SOURCE, SOURCE]);
    });

    it('honours the limit on the number of purges it finishes in one call', async () => {
      const h = newHarness();
      const firstSha = seedSource(h);
      const secondSha = seedSource(h, OTHER_SOURCE);
      await markPurgeStarted(h, SOURCE, firstSha);
      await markPurgeStarted(h, OTHER_SOURCE, secondSha);

      const result = value(await h.purgeService.resumePending(h.ctx(), { limit: 1 }));

      expect(result).toEqual({ resumed: 1, failed: 0 });
      expect(h.purgePort.deleted).toHaveLength(1);
    });
  });
});

// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { KnowledgeUnit, KuRevision } from '@ambrosio/domain-knowledge';
import { canonicalJson } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { MIRROR_UNITS_DIR, MirrorPublisher, type MirrorPublishMeta } from './mirror';
import type { KnowledgePorts } from './ports/knowledge';
import {
  InMemoryProposalRepository,
  InMemoryUnitRepository,
  RecordingMirrorPort,
} from './testing/knowledge-fakes';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const PUBLISH: MirrorPublishMeta = { watermark: 7, kind: 'publish' };

function sequentialIds(): AppDeps['ids'] {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function ctx(): UseCaseContext {
  return { actor: 'jane.doe', workspaceId, requestId: '33333333-3333-4333-8333-333333333333' };
}

function acceptedPair(): { unit: KnowledgeUnit; revision: KuRevision } {
  const unit = Object.freeze({
    id: 'unit-mirror',
    workspaceId,
    key: 'acme/analytics/mirror-target',
    flavour: 'business-rule',
    status: 'accepted' as const,
    currentRevisionId: 'rev-mirror',
    dok: 1 as const,
    confidence: 'supported' as const,
    humanConfirmed: true,
    classification: 'internal' as const,
    halfLife: 'medium' as const,
    scope: { domains: ['analytics'], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const revision = Object.freeze({
    id: 'rev-mirror',
    unitId: unit.id,
    rev: 2,
    schemaId: 'ambrosio.ku/business-rule@1',
    body: { rule: 'rule' },
    statement: 'canonical statement',
    humanStatement: 'canonical statement',
    machineStatement: null,
    origin: 'human' as const,
    actor: 'jane.doe',
    runId: null,
    blueprintVersion: null,
    model: null,
    changeKind: 'edit' as const,
    changeReason: 'review',
    parentRevId: null,
    reviewStatus: 'accepted' as const,
    reviewedBy: 'jane.doe',
    reviewedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  return { unit, revision };
}

describe('MirrorPublisher', () => {
  it('writes canonical JSON per accepted revision and commits once per batch', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = {
      units,
      proposals: new InMemoryProposalRepository(),
      mirror,
    };
    const { unit, revision } = acceptedPair();
    units.seedUnit(unit);
    units.seedRevision(revision);
    const publisher = new MirrorPublisher(buildDeps(), ports);
    const first = await publisher.publish(ctx(), [revision.id, revision.id], PUBLISH);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(mirror.commits).toHaveLength(1);
    const path = `${MIRROR_UNITS_DIR}/${unit.key}.json`;
    const stored = mirror.files.get(path);
    expect(stored).toBeDefined();
    expect(() => canonicalJson(JSON.parse(stored ?? '{}'))).not.toThrow();
  });

  it('skips commit when nothing changed and maps mirror failures to external_failed', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = { units, proposals: new InMemoryProposalRepository(), mirror };
    const { unit, revision } = acceptedPair();
    units.seedUnit(unit);
    units.seedRevision(revision);
    const publisher = new MirrorPublisher(buildDeps(), ports);
    const initial = await publisher.publish(ctx(), [revision.id], PUBLISH);
    expect(initial.ok).toBe(true);
    const repeat = await publisher.publish(ctx(), [revision.id], PUBLISH);
    expect(repeat.ok).toBe(true);
    if (!repeat.ok) {
      return;
    }
    expect(repeat.value).toBeNull();
    expect(mirror.commits).toHaveLength(1);
    const secondRevision = Object.freeze({
      ...revision,
      id: 'rev-mirror-2',
      rev: 3,
      statement: 'updated statement',
      humanStatement: 'updated statement',
    });
    units.seedRevision(secondRevision);
    units.seedUnit(Object.freeze({ ...unit, currentRevisionId: secondRevision.id }));
    mirror.setFailNextCommit(true);
    const failed = await publisher.publish(ctx(), [secondRevision.id], PUBLISH);
    expect(failed.ok).toBe(false);
    if (failed.ok) {
      return;
    }
    expect(failed.error.code).toBe('external_failed');
    expect(mirror.commits).toHaveLength(1);
  });

  it('commits pending mirror writes after a failed commit on retry', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = { units, proposals: new InMemoryProposalRepository(), mirror };
    const { unit, revision } = acceptedPair();
    const secondRevision = Object.freeze({
      ...revision,
      id: 'rev-mirror-retry',
      rev: 3,
      statement: 'retry statement',
      humanStatement: 'retry statement',
    });
    units.seedUnit(Object.freeze({ ...unit, currentRevisionId: secondRevision.id }));
    units.seedRevision(revision);
    units.seedRevision(secondRevision);
    const publisher = new MirrorPublisher(buildDeps(), ports);
    mirror.setFailNextCommit(true);
    const failed = await publisher.publish(ctx(), [secondRevision.id], PUBLISH);
    expect(failed.ok).toBe(false);
    const retried = await publisher.publish(ctx(), [secondRevision.id], PUBLISH);
    expect(retried.ok).toBe(true);
    expect(mirror.commits).toHaveLength(1);
  });

  it('does not overwrite the current mirror file when an older revision is republished', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = { units, proposals: new InMemoryProposalRepository(), mirror };
    const { unit, revision } = acceptedPair();
    const newer = Object.freeze({
      ...revision,
      id: 'rev-mirror-newer',
      rev: 3,
      statement: 'newer statement',
      humanStatement: 'newer statement',
    });
    units.seedUnit(Object.freeze({ ...unit, currentRevisionId: newer.id }));
    units.seedRevision(revision);
    units.seedRevision(newer);
    const publisher = new MirrorPublisher(buildDeps(), ports);
    const published = await publisher.publish(ctx(), [newer.id, revision.id], PUBLISH);
    expect(published.ok).toBe(true);
    const stored = mirror.files.get(`${MIRROR_UNITS_DIR}/${unit.key}.json`) ?? '';
    expect(stored).toContain('newer statement');
    expect(stored).not.toContain('canonical statement');
  });

  it('commits with the watermark and the sorted unit keys of the batch', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = { units, proposals: new InMemoryProposalRepository(), mirror };
    const first = acceptedPair();
    const second = acceptedPair();
    const otherUnit = Object.freeze({
      ...second.unit,
      id: 'unit-mirror-other',
      key: 'acme/analytics/another-target',
      currentRevisionId: 'rev-mirror-other',
    });
    const otherRevision = Object.freeze({
      ...second.revision,
      id: 'rev-mirror-other',
      unitId: otherUnit.id,
    });
    units.seedUnit(first.unit);
    units.seedRevision(first.revision);
    units.seedUnit(otherUnit);
    units.seedRevision(otherRevision);
    const publisher = new MirrorPublisher(buildDeps(), ports);

    const published = await publisher.publish(
      ctx(),
      [first.revision.id, otherRevision.id, first.revision.id],
      { watermark: 12, kind: 'revert' },
    );

    expect(published.ok).toBe(true);
    expect(mirror.commitCalls).toHaveLength(1);
    expect(mirror.commitCalls[0]?.meta).toEqual({
      watermark: 12,
      unitKeys: ['acme/analytics/another-target', 'acme/analytics/mirror-target'],
    });
  });

  it('leaves withdrawn evidence out of the mirrored document', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = { units, proposals: new InMemoryProposalRepository(), mirror };
    const { unit, revision } = acceptedPair();
    units.seedUnit(unit);
    units.seedRevision(revision);
    units.seedEvidence({
      id: 'evidence-live',
      revisionId: revision.id,
      sourceId: 'source-live',
      locator: { section: 'A' },
      quote: 'live quote',
      stance: 'supports',
    });
    units.seedEvidence(
      {
        id: 'evidence-gone',
        revisionId: revision.id,
        sourceId: 'source-gone',
        locator: { section: 'B' },
        quote: 'gone quote',
        stance: 'supports',
      },
      { withdrawnAt: '2026-01-02T00:00:00.000Z' },
    );
    const publisher = new MirrorPublisher(buildDeps(), ports);

    await publisher.publish(ctx(), [revision.id], PUBLISH);

    const stored = mirror.files.get(`${MIRROR_UNITS_DIR}/${unit.key}.json`) ?? '';
    expect(stored).toContain('live quote');
    expect(stored).not.toContain('gone quote');
  });

  it('does nothing for an empty batch and for a unit the owner restricted', async () => {
    const units = new InMemoryUnitRepository();
    const mirror = new RecordingMirrorPort();
    const ports: KnowledgePorts = { units, proposals: new InMemoryProposalRepository(), mirror };
    const { unit, revision } = acceptedPair();
    units.seedUnit(Object.freeze({ ...unit, classification: 'restricted' as const }));
    units.seedRevision(revision);
    const publisher = new MirrorPublisher(buildDeps(), ports);

    const empty = await publisher.publish(ctx(), [], PUBLISH);
    const restricted = await publisher.publish(ctx(), [revision.id], PUBLISH);

    expect(empty.ok && empty.value).toBeNull();
    expect(restricted.ok && restricted.value).toBeNull();
    expect(mirror.files.size).toBe(0);
    expect(mirror.commitCalls).toHaveLength(0);
  });
});

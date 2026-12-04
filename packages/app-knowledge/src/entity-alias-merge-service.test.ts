// SPDX-License-Identifier: Apache-2.0
import type { AppDeps } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import {
  ALIAS_TRIGRAM_THRESHOLD,
  EntityAliasMergeService,
  blockingKey,
  trigramJaccard,
} from './entity-alias-merge-service';
import {
  InMemoryEntityAliases,
  MutableClock,
  RecordingDerivedPipeline,
  sequentialIds,
  testContext,
} from './testing';

const ctx = testContext();

function build() {
  const unitOfWork = new InMemoryUnitOfWork();
  const deps: AppDeps = {
    clock: new MutableClock(),
    ids: sequentialIds(),
    uow: unitOfWork,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const aliases = new InMemoryEntityAliases();
  aliases.seed({
    aliasId: 'al1',
    entityId: 'en1',
    alias: 'Analytics Platform',
    evidenceIds: ['ev1', 'ev2'],
  });
  aliases.seed({
    aliasId: 'al2',
    entityId: 'en2',
    alias: 'analytics platform',
    evidenceIds: ['ev3'],
  });
  aliases.seed({
    aliasId: 'al3',
    entityId: 'en3',
    alias: 'Analytics-Platform',
    evidenceIds: ['ev4'],
  });
  aliases.seed({ aliasId: 'al4', entityId: 'en4', alias: 'Billing Service', evidenceIds: ['ev5'] });
  aliases.seed({ aliasId: 'al5', entityId: 'en5', alias: 'Analytical Desk', evidenceIds: ['ev6'] });
  const pipeline = new RecordingDerivedPipeline();
  const service = new EntityAliasMergeService(deps, { aliases, pipeline });
  return { service, aliases, pipeline, unitOfWork };
}

describe('EntityAliasMergeService', () => {
  it('derives a four character blocking key from the first token', () => {
    expect(blockingKey('Analytics Platform')).toBe('anal');
    expect(blockingKey('  -ab')).toBe('ab');
    expect(ALIAS_TRIGRAM_THRESHOLD).toBe(0.55);
    expect(trigramJaccard('analytics platform', 'Analytics-Platform')).toBe(1);
  });

  it('groups the analytics aliases into one Class C proposal and applies nothing', async () => {
    const h = build();
    const result = await h.service.proposeMerges(ctx, { limit: 100 });
    expect(result).toEqual({ ok: true, value: { proposals: 1 } });
    const proposal = h.pipeline.staged[0]?.proposal;
    expect(proposal?.kind).toBe('ku_merge');
    expect(proposal?.op).toBe('MERGE');
    expect(proposal?.riskClass).toBe('C');
    expect(h.pipeline.staged[0]?.originKey).toBe('entity_merge:al1+al2+al3');
    expect(proposal?.payload).toEqual({
      canonicalEntityId: 'en1',
      aliasIds: ['al1', 'al2', 'al3'],
    });
    expect(h.aliases.ledgerRows.size).toBe(0);
    expect(h.aliases.rows.map((row) => row.entityId)).toEqual(['en1', 'en2', 'en3', 'en4', 'en5']);
  });

  it('restores the exact alias set and evidence links after an unmerge', async () => {
    const h = build();
    const before = JSON.stringify(h.aliases.rows);
    const applied = await h.unitOfWork.run((tx) =>
      h.service.applyAcceptedMerge(ctx, tx, { canonicalEntityId: 'en1', aliasIds: ['al2', 'al3'] }),
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const ledger = h.aliases.ledgerRows.get(applied.value.ledgerId);
    expect(ledger?.priorEntities).toEqual([
      { aliasId: 'al2', entityId: 'en2' },
      { aliasId: 'al3', entityId: 'en3' },
    ]);
    expect(ledger?.evidenceSnapshot.map((link) => link.evidenceId)).toEqual(['ev3', 'ev4']);
    expect(h.aliases.rows.filter((row) => row.entityId === 'en1')).toHaveLength(3);

    const undone = await h.service.unmergeEntity(ctx, applied.value.ledgerId);
    expect(undone.ok).toBe(true);
    expect(JSON.stringify(h.aliases.rows)).toBe(before);
    expect([...h.aliases.evidenceOwner.keys()]).toHaveLength(6);
  });

  it('returns a conflict for a second unmerge and not found for an unknown ledger', async () => {
    const h = build();
    const applied = await h.unitOfWork.run((tx) =>
      h.service.applyAcceptedMerge(ctx, tx, { canonicalEntityId: 'en1', aliasIds: ['al2'] }),
    );
    if (!applied.ok) {
      throw new Error('merge failed');
    }
    await h.service.unmergeEntity(ctx, applied.value.ledgerId);
    const again = await h.service.unmergeEntity(ctx, applied.value.ledgerId);
    expect(!again.ok && again.error.code).toBe('conflict');
    const unknown = await h.service.unmergeEntity(ctx, 'missing');
    expect(!unknown.ok && unknown.error.code).toBe('not_found');
  });
});

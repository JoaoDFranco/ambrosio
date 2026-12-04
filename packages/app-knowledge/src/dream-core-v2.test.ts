// SPDX-License-Identifier: Apache-2.0
import { SCOPE_BROADENED_FLAG, summaryId, type Neighbour } from '@ambrosio/domain-knowledge';
import { describe, expect, it } from 'vitest';

import { DREAM_MICRO_BATCH, HELD_OUT_SHARE, isHeldOut } from './dream-core-v2';
import { GRAPH_LINT_KINDS, type DreamRunRow } from './ports/dream-v2';
import {
  buildDreamHarness,
  candidateDraft,
  dreamEpisode,
  dreamUnit,
  type DreamHarness,
} from './testing/dream-v2-fakes';

function runRow(h: DreamHarness, startedAt = '2026-03-02T03:00:00.000Z'): DreamRunRow {
  return {
    id: 'run-1',
    workspaceId: h.ctx.workspaceId,
    mode: 'manual',
    scope: null,
    stage: 1,
    stagesPlanned: [1, 2, 3, 4, 5, 6, 7],
    status: 'running',
    leaseEpoch: 1,
    leaseHolder: 'tester',
    leaseExpiresAt: '2026-03-02T03:02:00.000Z',
    startedAt,
    activeMs: 0,
  };
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function sourceIdsWhere(
  day: string,
  held: boolean,
  count: number,
  skip: (id: string) => boolean = () => false,
): string[] {
  const found: string[] = [];
  for (let n = 0; found.length < count && n < 5000; n += 1) {
    const id = `src-${String(n).padStart(4, '0')}`;
    if (isHeldOut(id, day) === held && !skip(id)) {
      found.push(id);
    }
  }
  return found;
}

const SCOPE_KEY = 'platform||';

function neighbour(overrides: Partial<Neighbour> & { unitId: string }): Neighbour {
  return {
    rev: 2,
    assertion: 'Retry limit is five attempts.',
    value: '5',
    originKeys: ['other-origin'],
    scope: SCOPE_KEY,
    validFrom: null,
    validTo: null,
    ordering: null,
    lockedT1: false,
    ...overrides,
  };
}

describe('held-out selection', () => {
  it('selects the same sources for the same day on every call', () => {
    const first = sourceIdsWhere('2026-03-02', true, 5);
    expect(first).toEqual(sourceIdsWhere('2026-03-02', true, 5));
    expect(first.every((id) => isHeldOut(id, '2026-03-02'))).toBe(true);
  });

  it('holds out roughly the configured share of sources', () => {
    let held = 0;
    for (let n = 0; n < 2000; n += 1) {
      if (isHeldOut(`src-${n}`, '2026-03-02')) {
        held += 1;
      }
    }
    expect(held / 2000).toBeGreaterThan(HELD_OUT_SHARE - 0.04);
    expect(held / 2000).toBeLessThan(HELD_OUT_SHARE + 0.04);
  });

  it('keeps held-out episodes unstamped and consolidates them on the next day run', async () => {
    const h = buildDreamHarness();
    const day1 = '2026-03-02';
    const day2 = '2026-03-03';
    const [held] = sourceIdsWhere(day1, true, 1, (id) => isHeldOut(id, day2));
    const [normal] = sourceIdsWhere(day1, false, 1);
    expect(held).toBeDefined();
    expect(normal).toBeDefined();
    const episodes = [dreamEpisode(held ?? ''), dreamEpisode(normal ?? '')];
    const first = unwrap(await h.core.classifyAndContradict(h.ctx, runRow(h), episodes));
    expect(first.heldOut).toEqual([held]);
    expect(first.consolidated).toEqual([normal]);
    const second = unwrap(
      await h.core.classifyAndContradict(h.ctx, runRow(h, '2026-03-03T03:00:00.000Z'), [
        dreamEpisode(held ?? ''),
      ]),
    );
    expect(second.heldOut).toEqual([]);
    expect(second.consolidated).toEqual([held]);
    expect(DREAM_MICRO_BATCH).toBe(10);
  });
});

describe('lint and cluster stage', () => {
  it('turns each of the six lint kinds into a dirty entry and a repair proposal without writing', async () => {
    const h = buildDreamHarness();
    const statements = [
      'Invoices close on the last business day.',
      'Webhooks retry with exponential backoff.',
      'Cache entries expire after one hour.',
      'Admins rotate signing keys quarterly.',
      'Exports run inside the nightly window.',
      'Tenants share one queue per region.',
    ];
    h.units.units = GRAPH_LINT_KINDS.map((_, index) =>
      dreamUnit({ id: `u${index}`, statement: statements[index] ?? '' }),
    );
    h.lint.findings = GRAPH_LINT_KINDS.map((kind, index) => ({
      kind,
      unitId: `u${index}`,
      detail: `detail ${index}`,
    }));
    const out = unwrap(await h.core.lintAndCluster(h.ctx, runRow(h)));
    expect(out.proposals).toHaveLength(6);
    for (const kind of GRAPH_LINT_KINDS) {
      expect(out.proposals.some((p) => p.flags.includes(`lint:${kind}`))).toBe(true);
    }
    expect(h.dirty.entries.filter((entry) => entry.reason === 'lint')).toHaveLength(6);
    expect(
      out.proposals.find((p) => p.flags.includes('lint:evidence_only_synthetic'))?.flags,
    ).toContain('synthetic_only_evidence');
    expect(h.pipeline.staged).toHaveLength(0);
    expect(h.cursor.stamped.size).toBe(0);
  });

  it('re-checks a pending contest once with the computed incumbent verdict and then drops the entry', async () => {
    const h = buildDreamHarness();
    h.dirty.entries = [{ unitId: 'u1', reason: 'contest_recheck' }];
    h.rechecks.pending = [{ contestId: 'contest-1', incumbentUnitId: 'u1' }];
    h.rechecks.holds = false;
    unwrap(await h.core.lintAndCluster(h.ctx, runRow(h)));
    expect(h.contestRecheck.calls).toEqual([{ contestId: 'contest-1', incumbentHolds: false }]);
    expect(h.dirty.has({ unitId: 'u1', reason: 'contest_recheck' })).toBe(false);
  });

  it('keeps the contest re-check entry when the review call fails', async () => {
    const h = buildDreamHarness();
    h.dirty.entries = [{ unitId: 'u1', reason: 'contest_recheck' }];
    h.rechecks.pending = [{ contestId: 'contest-1', incumbentUnitId: 'u1' }];
    h.contestRecheck.failWith = { code: 'unavailable', message: 'review pool down' };
    unwrap(await h.core.lintAndCluster(h.ctx, runRow(h)));
    expect(h.contestRecheck.calls).toHaveLength(1);
    expect(h.dirty.has({ unitId: 'u1', reason: 'contest_recheck' })).toBe(true);
  });

  it('flags a merge whose kept text uses a universal word the other unit does not support', async () => {
    const h = buildDreamHarness();
    h.units.units = [
      dreamUnit({
        id: 'a',
        statement: 'Always retry failed calls on the billing gateway before paging.',
      }),
      dreamUnit({ id: 'b', statement: 'Retry failed calls on the billing gateway before paging.' }),
    ];
    const out = unwrap(await h.core.lintAndCluster(h.ctx, runRow(h)));
    const merge = out.proposals.find((p) => p.op === 'MERGE');
    expect(merge?.flags).toContain(SCOPE_BROADENED_FLAG);
    expect(merge?.riskClass).toBe('C');
  });

  it('stages a merge without the broadening flag when both units state the same wording', async () => {
    const h = buildDreamHarness();
    h.units.units = [
      dreamUnit({ id: 'a', statement: 'Retry failed calls on the billing gateway before paging.' }),
      dreamUnit({
        id: 'b',
        statement: 'Retry failed calls on the billing gateway before paging now.',
      }),
    ];
    const out = unwrap(await h.core.lintAndCluster(h.ctx, runRow(h)));
    const merge = out.proposals.find((p) => p.op === 'MERGE');
    expect(merge).toBeDefined();
    expect(merge?.flags).toEqual([]);
  });

  it('drops drafts that would change a locked or tier-one unit', async () => {
    const h = buildDreamHarness();
    h.units.units = [
      dreamUnit({
        id: 'locked',
        tier: 'T1',
        locked: true,
        statement: 'Never ship without review of the change.',
      }),
      dreamUnit({ id: 'twin', statement: 'Never ship without review of the change.' }),
    ];
    h.lint.findings = [{ kind: 'orphan_accepted_unit', unitId: 'locked', detail: 'no relations' }];
    const out = unwrap(await h.core.lintAndCluster(h.ctx, runRow(h)));
    expect(out.proposals).toEqual([]);
    expect(h.dirty.has({ unitId: 'locked', reason: 'lint' })).toBe(true);
    expect(
      h.logger.entries.some((entry) => entry.message === 'dream_protected_unit_draft_dropped'),
    ).toBe(true);
  });
});

describe('classification stage', () => {
  it('turns a contradiction of a locked principle into a challenge and never an edit', async () => {
    const h = buildDreamHarness();
    const [source] = sourceIdsWhere('2026-03-02', false, 1);
    h.models.candidatesBySource.set(source ?? '', [
      candidateDraft({
        unitKey: 'acme/retry',
        assertion: 'Retry limit is five attempts.',
        value: '9',
      }),
    ]);
    h.units.setNeighbour(
      'acme/retry',
      neighbour({ unitId: 'principle', lockedT1: true }),
      'acme/principle',
    );
    const out = unwrap(
      await h.core.classifyAndContradict(h.ctx, runRow(h), [dreamEpisode(source ?? '')]),
    );
    expect(out.proposals.map((p) => p.op)).toEqual(['CONTEST']);
    expect(out.proposals[0]?.target.unitId).toBe('principle');
  });

  it('adds a new unit when no neighbour states the assertion and skips duplicates inside the batch', async () => {
    const h = buildDreamHarness();
    const [a, b] = sourceIdsWhere('2026-03-02', false, 2);
    const same = candidateDraft({ unitKey: 'acme/new', assertion: 'Deploys freeze on Fridays.' });
    h.models.candidatesBySource.set(a ?? '', [same]);
    h.models.candidatesBySource.set(b ?? '', [same]);
    const out = unwrap(
      await h.core.classifyAndContradict(h.ctx, runRow(h), [
        dreamEpisode(a ?? ''),
        dreamEpisode(b ?? ''),
      ]),
    );
    expect(out.proposals.map((p) => p.op)).toEqual(['ADD']);
    expect(out.consolidated).toEqual([a, b]);
  });

  it('reuses cached model output on a repeat call', async () => {
    const h = buildDreamHarness();
    const [source] = sourceIdsWhere('2026-03-02', false, 1);
    h.models.candidatesBySource.set(source ?? '', [candidateDraft({ unitKey: 'acme/x' })]);
    const batch = [dreamEpisode(source ?? '')];
    const first = unwrap(await h.core.extractAndMerge(h.ctx, runRow(h), batch));
    const second = unwrap(await h.core.extractAndMerge(h.ctx, runRow(h), batch));
    expect(h.models.extractCalls).toHaveLength(1);
    expect(h.cache.hits).toBe(1);
    expect(second.outputHash).toBe(first.outputHash);
  });

  it('rejects model output that does not match the candidate schema', async () => {
    const h = buildDreamHarness();
    const [source] = sourceIdsWhere('2026-03-02', false, 1);
    h.models.candidatesBySource.set(source ?? '', [
      { ...candidateDraft({ unitKey: 'acme/x' }), assertion: '' },
    ]);
    const out = await h.core.extractAndMerge(h.ctx, runRow(h), [dreamEpisode(source ?? '')]);
    expect(out.ok).toBe(false);
  });
});

describe('recurrence stage', () => {
  it('marks units cited by independent episodes as dirty', async () => {
    const h = buildDreamHarness();
    const [a, b, c] = sourceIdsWhere('2026-03-02', false, 3);
    const out = unwrap(
      await h.core.recurrence(h.ctx, runRow(h), [
        dreamEpisode(a ?? '', { citedUnitIds: ['u1', 'u2'] }),
        dreamEpisode(b ?? '', { citedUnitIds: ['u1'] }),
        dreamEpisode(c ?? '', { citedUnitIds: ['u3'] }),
      ]),
    );
    expect(out.proposals).toEqual([]);
    expect(h.dirty.entries).toEqual([{ unitId: 'u1', reason: 'recurrence' }]);
  });
});

describe('replay and summary stage', () => {
  const children = [
    { unitId: 'c1', revisionId: 'r1', key: 'acme/retry', text: 'Retries: 3 attempts per call.' },
    { unitId: 'c2', revisionId: 'r2', key: 'acme/timeout', text: 'Timeout is 30 seconds.' },
  ];
  const chapter = {
    scope: 'acme',
    unitScope: { domains: ['platform'], concepts: [], repos: [] },
    flavour: 'summary',
    schemaId: 'ambrosio.ku/summary@1',
    classification: 'internal' as const,
    children,
    existingSummaryIds: [] as string[],
  };

  it('blocks a summary whose sentence states a number no child contains', async () => {
    const h = buildDreamHarness();
    h.units.chapterViews = [chapter];
    h.models.summariesByScope.set('acme', {
      sentences: [{ text: 'Calls retry 7 times.', citedUnitIds: ['c1'] }],
    });
    const out = unwrap(await h.core.replayAndVerifySummaries(h.ctx, runRow(h)));
    expect(out.proposals).toEqual([]);
    expect(h.logger.entries.some((entry) => entry.message === 'dream_summary_blocked')).toBe(true);
  });

  it('proposes a verified level-two summary that cites its children', async () => {
    const h = buildDreamHarness();
    h.units.chapterViews = [chapter];
    h.models.summariesByScope.set('acme', {
      sentences: [
        { text: 'Retries: 3 attempts per call.', citedUnitIds: ['c1'] },
        { text: 'Timeout is 30 seconds.', citedUnitIds: ['c2'] },
      ],
    });
    const out = unwrap(await h.core.replayAndVerifySummaries(h.ctx, runRow(h)));
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0]?.op).toBe('ADD');
    expect(out.proposals[0]?.payload['dok']).toBe(2);
  });

  it('skips regeneration when the child revisions are unchanged', async () => {
    const h = buildDreamHarness();
    const existing = summaryId('acme', ['r1', 'r2']);
    h.units.chapterViews = [{ ...chapter, existingSummaryIds: [existing] }];
    const out = unwrap(await h.core.replayAndVerifySummaries(h.ctx, runRow(h)));
    expect(out.proposals).toEqual([]);
    expect(h.models.summaryCalls).toEqual([]);
  });

  it('proposes a class C merge for units co-cited by two held-out episodes', async () => {
    const h = buildDreamHarness();
    const held = sourceIdsWhere('2026-03-02', true, 2);
    h.cursor.episodes = held.map((id) => dreamEpisode(id, { citedUnitIds: ['m1', 'm2'] }));
    h.units.units = [
      dreamUnit({ id: 'm1', statement: 'Alpha rule about queues.' }),
      dreamUnit({ id: 'm2', statement: 'Completely different beta wording here.' }),
    ];
    const out = unwrap(await h.core.replayAndVerifySummaries(h.ctx, runRow(h)));
    const merge = out.proposals.find((p) => p.op === 'MERGE');
    expect(merge?.riskClass).toBe('C');
    expect(merge?.target.unitId).toBe('m1');
    expect(out.heldOut).toEqual(held);
  });
});

describe('morning triage stage', () => {
  it('writes deterministic counts and unit links without a model call', async () => {
    const h = buildDreamHarness();
    h.dirty.entries = [{ unitId: 'u2', reason: 'lint' }];
    h.lint.findings = [{ kind: 'duplicate_key', unitId: 'u1', detail: 'twice' }];
    unwrap(await h.core.morningTriage(h.ctx, runRow(h)));
    const triage = h.triage.written[0];
    expect(triage?.lintByKind.duplicate_key).toBe(1);
    expect(triage?.dirtyByReason.lint).toBe(1);
    expect(triage?.unitLinks).toEqual(['unit:u1', 'unit:u2']);
    expect(h.models.extractCalls).toEqual([]);
    expect(h.models.summaryCalls).toEqual([]);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { batchHash } from '@ambrosio/domain-platform';
import type { AppError, Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  CONTEST_RECHECK_REQUEUE_DAYS,
  assertNoContestInBatch,
  contestAssertionHash,
  contestOpens,
} from './contest-service';
import type { ContestObservation } from './ports/contests';
import type { RegisterChallengerInput } from './ports/ingest';
import {
  TEST_WORKSPACE_ID,
  buildProposal,
  seedAcceptedUnit,
  testUuid,
  unitPayload,
  updateProposal,
} from './testing/accept-fakes';
import { seedProposal, stageProposals } from './testing/changeset-fakes';
import { buildIngestHarness, type IngestHarness } from './testing/ingest-fakes';

const START = '2026-03-02T09:00:00.000Z';
const DAY_MS = 86_400_000;
const INCUMBENT_ID = testUuid(101);
const INCUMBENT_KEY = 'acme/rules/retry-limit';
const INCUMBENT_STATEMENT = 'The retry limit is five attempts.';
const CHALLENGER = 'The retry limit is seven attempts.';
const OTHER_CLAIM = 'The retry limit is three attempts.';
const SCOPE = { domains: ['analytics'], concepts: [], repos: [] };
const NEIGHBOUR = {
  unitId: INCUMBENT_ID,
  unitKey: INCUMBENT_KEY,
  revisionId: `${INCUMBENT_ID}-r1`,
  rev: 1,
  statement: INCUMBENT_STATEMENT,
  originKeys: ['origin-incumbent'],
};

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
  const h = buildIngestHarness({ clockStart: START });
  seedAcceptedUnit(h.state, {
    id: INCUMBENT_ID,
    key: INCUMBENT_KEY,
    statement: INCUMBENT_STATEMENT,
    humanConfirmed: false,
  });
  return h;
}

type Sighting = {
  readonly n: number;
  readonly originKey: string;
  readonly statement?: string;
  readonly observedDay?: string;
  readonly baseSha?: string;
  readonly synthetic?: boolean;
};

async function stageChallenger(
  h: IngestHarness,
  sighting: Sighting,
): Promise<RegisterChallengerInput> {
  const statement = sighting.statement ?? CHALLENGER;
  const observedDay = sighting.observedDay ?? '2026-03-02';
  const synthetic = sighting.synthetic ?? false;
  const payload = {
    ...unitPayload({ statement, humanStatement: statement, body: { rule: statement } }),
    contest: {
      incumbentUnitId: INCUMBENT_ID,
      originKey: sighting.originKey,
      observedDay,
      baseSha: sighting.baseSha ?? null,
      synthetic,
      assertionHash: contestAssertionHash({
        incumbentUnitId: INCUMBENT_ID,
        statement,
        scope: SCOPE,
      }),
    },
  };
  const proposal = buildProposal({
    id: testUuid(sighting.n),
    op: 'CONTEST',
    targetKey: INCUMBENT_KEY,
    targetUnitId: INCUMBENT_ID,
    baseRev: 1,
    payload,
    originKeys: [sighting.originKey],
  });
  await seedProposal(h, proposal);
  return {
    candidate: proposal,
    incumbentUnitId: INCUMBENT_ID,
    originKey: sighting.originKey,
    observedDay,
    synthetic,
    ...(sighting.baseSha !== undefined ? { baseSha: sighting.baseSha } : {}),
  };
}

async function register(
  h: IngestHarness,
  input: RegisterChallengerInput,
): Promise<{ readonly state: 'pending' | 'opened'; readonly contestId: string }> {
  return value(await h.contestService.registerChallenger(h.ctx(), input));
}

function confidenceOfIncumbent(h: IngestHarness): string | undefined {
  return h.state.units.get(INCUMBENT_ID)?.confidence;
}

function contestedEvents(h: IngestHarness): readonly { readonly payload: unknown }[] {
  return h.events.events.filter((event) => event.type === 'ku.contested');
}

type OpenContest = {
  readonly contestId: string;
  readonly challengers: readonly RegisterChallengerInput[];
};

async function openContest(h: IngestHarness): Promise<OpenContest> {
  const first = await stageChallenger(h, {
    n: 1,
    originKey: 'origin-a',
    observedDay: '2026-03-02',
  });
  const second = await stageChallenger(h, {
    n: 2,
    originKey: 'origin-b',
    observedDay: '2026-03-03',
  });
  await register(h, first);
  const opened = await register(h, second);
  expect(opened.state).toBe('opened');
  return { contestId: opened.contestId, challengers: [first, second] };
}

function approve(h: IngestHarness, approvalId: string, entries: readonly unknown[]): string {
  h.approvals.register(approvalId, { entries }, 'knowledge.accept');
  return approvalId;
}

function proposalsByStatus(h: IngestHarness, status: string): readonly string[] {
  return h.proposals
    .all()
    .filter((row) => row.status === status)
    .map((row) => row.id);
}

const wikiText = (title: string): string =>
  `## Retries\n${CHALLENGER}\n\n## ${title}\nSomething unrelated to the retry limit.\n`;

describe('contest opening rule', () => {
  const observation = (overrides: Partial<ContestObservation>): ContestObservation => ({
    originKey: 'origin-a',
    observedDay: '2026-03-02',
    baseSha: null,
    synthetic: false,
    proposalId: 'proposal-1',
    assertionHash: 'hash',
    ...overrides,
  });

  it('opens when two origins differ in day or in base SHA', () => {
    expect(
      contestOpens([
        observation({}),
        observation({ originKey: 'origin-b', observedDay: '2026-03-03', proposalId: 'p2' }),
      ]),
    ).toBe(true);
    expect(
      contestOpens([
        observation({ baseSha: 'aaa' }),
        observation({ originKey: 'origin-b', baseSha: 'bbb', proposalId: 'p2' }),
      ]),
    ).toBe(true);
  });

  it('stays closed for one origin, for the same day and SHA, and for synthetic origins', () => {
    expect(contestOpens([observation({})])).toBe(false);
    expect(
      contestOpens([observation({}), observation({ observedDay: '2026-03-09', proposalId: 'p2' })]),
    ).toBe(false);
    expect(
      contestOpens([observation({}), observation({ originKey: 'origin-b', proposalId: 'p2' })]),
    ).toBe(false);
    expect(
      contestOpens([
        observation({}),
        observation({ originKey: 'origin-b', observedDay: '2026-03-03', synthetic: true }),
      ]),
    ).toBe(false);
  });

  it('hashes the same assertion identically however the statement is spaced and cased', () => {
    const base = { incumbentUnitId: INCUMBENT_ID, scope: SCOPE };

    expect(contestAssertionHash({ ...base, statement: CHALLENGER })).toBe(
      contestAssertionHash({ ...base, statement: `  ${CHALLENGER.toUpperCase()}  ` }),
    );
    expect(contestAssertionHash({ ...base, statement: CHALLENGER })).not.toBe(
      contestAssertionHash({ ...base, statement: OTHER_CLAIM }),
    );
  });
});

describe('ContestService registration', () => {
  it('keeps a single-origin challenger pending, queues an incumbent re-check and does not dispute the unit', async () => {
    const h = newHarness();
    const input = await stageChallenger(h, { n: 1, originKey: 'origin-a' });

    const registered = await register(h, input);

    expect(registered.state).toBe('pending');
    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]).toMatchObject({
      id: registered.contestId,
      unitId: INCUMBENT_ID,
      status: 'pending',
    });
    expect(h.dirty.entries).toEqual([{ unitIds: [INCUMBENT_ID], reason: 'contest_recheck' }]);
    expect(confidenceOfIncumbent(h)).toBe('supported');
    expect(contestedEvents(h)).toHaveLength(0);
  });

  it('records a repeated sighting of the same challenger as one observation on the same row', async () => {
    const h = newHarness();
    const input = await stageChallenger(h, { n: 1, originKey: 'origin-a' });

    const first = await register(h, input);
    const again = await register(h, input);

    expect(again).toEqual(first);
    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]?.observations).toHaveLength(1);
  });

  it('opens the contest, marks the incumbent disputed and writes no relation when two origins disagree on different days', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);

    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]).toMatchObject({ id: contestId, status: 'open' });
    expect(h.pending.all()[0]?.observations).toHaveLength(2);
    expect(confidenceOfIncumbent(h)).toBe('disputed');
    expect(h.state.relations).toHaveLength(0);
    expect(contestedEvents(h)).toHaveLength(1);
    expect(contestedEvents(h)[0]?.payload).toMatchObject({
      workspaceId: TEST_WORKSPACE_ID,
      unitId: INCUMBENT_ID,
      contestId,
      challengerOriginKeys: ['origin-a', 'origin-b'],
    });
  });

  it('keeps two origins on the same day at the same base SHA pending', async () => {
    const h = newHarness();
    const first = await stageChallenger(h, { n: 1, originKey: 'origin-a', baseSha: 'abc' });
    const second = await stageChallenger(h, { n: 2, originKey: 'origin-b', baseSha: 'abc' });

    await register(h, first);
    const result = await register(h, second);

    expect(result.state).toBe('pending');
    expect(h.pending.all()[0]?.observations).toHaveLength(2);
    expect(confidenceOfIncumbent(h)).toBe('supported');
  });

  it('keeps the same origin seen on two days pending because recency never decides', async () => {
    const h = newHarness();
    const first = await stageChallenger(h, {
      n: 1,
      originKey: 'origin-a',
      observedDay: '2026-03-02',
    });
    const second = await stageChallenger(h, {
      n: 2,
      originKey: 'origin-a',
      observedDay: '2026-03-09',
    });

    await register(h, first);
    const result = await register(h, second);

    expect(result.state).toBe('pending');
    expect(h.pending.all()[0]?.observations).toHaveLength(2);
    expect(contestedEvents(h)).toHaveLength(0);
  });

  it('opens when two origins report on one day at different base SHAs', async () => {
    const h = newHarness();
    const first = await stageChallenger(h, { n: 1, originKey: 'origin-a', baseSha: 'abc' });
    const second = await stageChallenger(h, { n: 2, originKey: 'origin-b', baseSha: 'def' });

    await register(h, first);
    const result = await register(h, second);

    expect(result.state).toBe('opened');
    expect(confidenceOfIncumbent(h)).toBe('disputed');
  });

  it('ignores a synthetic origin when it decides whether the contest opens', async () => {
    const h = newHarness();
    const first = await stageChallenger(h, {
      n: 1,
      originKey: 'origin-a',
      observedDay: '2026-03-02',
    });
    const synthetic = await stageChallenger(h, {
      n: 2,
      originKey: 'origin-generated',
      observedDay: '2026-03-03',
      synthetic: true,
    });

    await register(h, first);
    const result = await register(h, synthetic);

    expect(result.state).toBe('pending');
    expect(confidenceOfIncumbent(h)).toBe('supported');
  });

  it('refuses a proposal that is not a contest against the incumbent, is missing, or is no longer open', async () => {
    const h = newHarness();
    const input = await stageChallenger(h, { n: 1, originKey: 'origin-a' });
    const plain = updateProposal(
      testUuid(2),
      { id: INCUMBENT_ID, key: INCUMBENT_KEY },
      1,
      CHALLENGER,
    );
    await seedProposal(h, plain);
    const decided = await stageChallenger(h, { n: 3, originKey: 'origin-c' });
    await h.pools.app.run(async (tx) => {
      const row = h.proposals.all().find((stored) => stored.id === decided.candidate.id);
      if (row !== undefined) {
        await h.proposals.updateStatus(tx, row, 'rejected', 'jane.doe', h.clock.iso(), null);
      }
    });

    const notContest = await h.contestService.registerChallenger(h.ctx(), {
      ...input,
      candidate: plain,
    });
    const missing = await h.contestService.registerChallenger(h.ctx(), {
      ...input,
      candidate: { ...input.candidate, id: testUuid(404) },
    });
    const closed = await h.contestService.registerChallenger(h.ctx(), decided);
    const elsewhere = await h.contestService.registerChallenger(h.ctx(), {
      ...input,
      incumbentUnitId: testUuid(999),
    });

    expect(failure(notContest).details?.['reason']).toBe('challenger_not_staged_as_contest');
    expect(failure(missing).code).toBe('not_found');
    expect(failure(closed).details?.['reason']).toBe('proposal_not_open');
    expect(failure(elsewhere).details?.['reason']).toBe('challenger_not_staged_as_contest');
    expect(h.pending.all()).toHaveLength(0);
  });

  it('refuses a challenger with another assertion while a row is active, and owes it again once the row is rejected', async () => {
    const h = newHarness();
    const active = await stageChallenger(h, { n: 1, originKey: 'origin-a' });
    const other = await stageChallenger(h, { n: 2, originKey: 'origin-b', statement: OTHER_CLAIM });
    const row = await register(h, active);

    const refused = await h.contestService.registerChallenger(h.ctx(), other);

    const error = failure(refused);
    expect(error.code).toBe('conflict');
    expect(error.details?.['reason']).toBe('contest_already_open');
    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]?.observations).toHaveLength(1);
    const stillOwed = await h.reviewUow.read((tx) => h.pending.listOwed(tx, 10));
    expect(value(stillOwed).map((item) => item.proposalId)).toEqual([other.candidate.id]);

    value(
      await h.contestService.recordRecheck(h.ctx(), {
        contestId: row.contestId,
        incumbentHolds: true,
      }),
    );
    const replay = value(await h.contestService.replayOwed(h.ctx(), {}));

    expect(replay).toEqual({ registered: 1, failed: 0 });
    expect(h.pending.all().map((entry) => entry.status)).toEqual(['rejected', 'pending']);
    expect(h.pending.all()[1]?.observations[0]?.proposalId).toBe(other.candidate.id);
  });
});

describe('ContestService with ingestion', () => {
  const uriA = 'https://wiki.example.com/a';
  const uriB = 'https://wiki.example.com/b';

  function prepareIngest(h: IngestHarness): void {
    h.models.respondWith([{ quote: CHALLENGER, key: INCUMBENT_KEY }]);
    h.contestWhen({ match: (statement) => statement === CHALLENGER, incumbent: NEIGHBOUR });
  }

  async function ingestFrom(
    h: IngestHarness,
    uri: string,
    title: string,
  ): Promise<Result<unknown>> {
    return h.ingestService.ingestPaste(h.ctx(), { text: wikiText(title), kind: 'document', uri });
  }

  it('stages an open contest proposal with its contest marker and registers it after the ingest commit', async () => {
    const h = newHarness();
    prepareIngest(h);

    value(await ingestFrom(h, uriA, 'Notes A'));

    const [row] = h.proposals.all();
    expect(row).toMatchObject({ op: 'CONTEST', status: 'open' });
    expect(row?.payload).toMatchObject({
      contest: {
        incumbentUnitId: INCUMBENT_ID,
        observedDay: '2026-03-02',
        synthetic: false,
      },
    });
    expect(h.registrar.calls).toHaveLength(1);
    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]?.status).toBe('pending');
    expect(confidenceOfIncumbent(h)).toBe('supported');
  });

  it('keeps the snapshot and the proposal when registration fails, lists the challenger as owed and registers it once on replay', async () => {
    const h = newHarness();
    prepareIngest(h);
    h.registrar.failures = 1;

    const failed = await ingestFrom(h, uriA, 'Notes A');

    const error = failure(failed);
    expect(error.code).toBe('external_failed');
    expect(error.details?.['reason']).toBe('contest_registration_pending');
    expect(h.sourceStore.all()).toHaveLength(1);
    expect(h.proposals.all()).toHaveLength(1);
    expect(h.pending.all()).toHaveLength(0);
    const owed = value(await h.reviewUow.read((tx) => h.pending.listOwed(tx, 10)));
    expect(owed.map((item) => item.proposalId)).toEqual([h.proposals.all()[0]?.id]);

    const replayed = value(await h.contestService.replayOwed(h.ctx(), {}));
    const repeated = value(await h.contestService.replayOwed(h.ctx(), {}));

    expect(replayed).toEqual({ registered: 1, failed: 0 });
    expect(repeated).toEqual({ registered: 0, failed: 0 });
    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]?.observations).toHaveLength(1);
    const again = await ingestFrom(h, uriA, 'Notes A');
    expect(value(again)).toMatchObject({ status: 'duplicate' });
    expect(h.pending.all()).toHaveLength(1);
  });

  it('merges the contests of two origins that ingest the same assertion on different days and opens the contest', async () => {
    const h = newHarness();
    prepareIngest(h);

    value(await ingestFrom(h, uriA, 'Notes A'));
    h.clock.advanceMs(DAY_MS);
    value(await ingestFrom(h, uriB, 'Notes B'));

    const contests = h.proposals.all().filter((row) => row.op === 'CONTEST');
    expect(contests).toHaveLength(2);
    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]).toMatchObject({ unitId: INCUMBENT_ID, status: 'open' });
    expect(h.pending.all()[0]?.observations.map((entry) => entry.observedDay)).toEqual([
      '2026-03-02',
      '2026-03-03',
    ]);
    expect(confidenceOfIncumbent(h)).toBe('disputed');
    expect(h.state.relations).toHaveLength(0);
    expect(contestedEvents(h)).toHaveLength(1);
  });

  it('keeps two origins that ingest on the same day pending', async () => {
    const h = newHarness();
    prepareIngest(h);

    value(await ingestFrom(h, uriA, 'Notes A'));
    value(await ingestFrom(h, uriB, 'Notes B'));

    expect(h.pending.all()).toHaveLength(1);
    expect(h.pending.all()[0]?.status).toBe('pending');
    expect(h.pending.all()[0]?.observations).toHaveLength(2);
    expect(confidenceOfIncumbent(h)).toBe('supported');
  });
});

describe('ContestService re-check', () => {
  it('rejects a pending row when the incumbent still holds and only one origin counts', async () => {
    const h = newHarness();
    const { contestId } = await register(
      h,
      await stageChallenger(h, { n: 1, originKey: 'origin-a' }),
    );
    h.clock.advanceMs(DAY_MS);

    const result = value(
      await h.contestService.recordRecheck(h.ctx(), { contestId, incumbentHolds: true }),
    );

    expect(result).toEqual({ state: 'rejected' });
    expect(h.pending.all()[0]?.status).toBe('rejected');
    expect(h.pending.all()[0]?.lastRecheckAt).toBe('2026-03-03T09:00:00.000Z');
    expect(confidenceOfIncumbent(h)).toBe('supported');
    expect(contestedEvents(h)).toHaveLength(0);
  });

  it('opens the contest with one origin when the incumbent no longer holds', async () => {
    const h = newHarness();
    const { contestId } = await register(
      h,
      await stageChallenger(h, { n: 1, originKey: 'origin-a' }),
    );

    const result = value(
      await h.contestService.recordRecheck(h.ctx(), { contestId, incumbentHolds: false }),
    );

    expect(result).toEqual({ state: 'opened' });
    expect(h.pending.all()[0]?.status).toBe('open');
    expect(confidenceOfIncumbent(h)).toBe('disputed');
    expect(contestedEvents(h)).toHaveLength(1);
  });

  it('returns the recorded outcome for a row that already left the pending state', async () => {
    const h = newHarness();
    const rejectedRow = await register(
      h,
      await stageChallenger(h, { n: 1, originKey: 'origin-a' }),
    );
    value(
      await h.contestService.recordRecheck(h.ctx(), {
        contestId: rejectedRow.contestId,
        incumbentHolds: true,
      }),
    );
    const again = await h.contestService.recordRecheck(h.ctx(), {
      contestId: rejectedRow.contestId,
      incumbentHolds: false,
    });
    const openRow = await register(h, await stageChallenger(h, { n: 2, originKey: 'origin-b' }));
    value(
      await h.contestService.recordRecheck(h.ctx(), {
        contestId: openRow.contestId,
        incumbentHolds: false,
      }),
    );
    const repeat = await h.contestService.recordRecheck(h.ctx(), {
      contestId: openRow.contestId,
      incumbentHolds: true,
    });

    expect(value(again)).toEqual({ state: 'rejected' });
    expect(value(repeat)).toEqual({ state: 'opened' });
    expect(contestedEvents(h)).toHaveLength(1);
  });

  it('reports a missing contest as not found and a resolved one as not pending', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'reject' }),
    );
    value(
      await h.contestService.resolve(h.ctx(), {
        contestId,
        decision: 'reject',
        approvalId: approve(h, 'approval-reject', prepared.entries),
        entries: prepared.entries,
      }),
    );

    const missing = await h.contestService.recordRecheck(h.ctx(), {
      contestId: 'contest-9999',
      incumbentHolds: true,
    });
    const resolved = await h.contestService.recordRecheck(h.ctx(), {
      contestId,
      incumbentHolds: true,
    });

    expect(failure(missing).code).toBe('not_found');
    expect(failure(resolved).details?.['reason']).toBe('contest_not_pending');
  });

  it('queues a pending row for another re-check once the last one is older than the requeue window', async () => {
    const h = newHarness();
    await register(h, await stageChallenger(h, { n: 1, originKey: 'origin-a' }));
    expect(h.dirty.entries).toHaveLength(1);

    h.clock.advanceMs((CONTEST_RECHECK_REQUEUE_DAYS - 1) * DAY_MS);
    value(await h.contestService.replayOwed(h.ctx(), {}));
    expect(h.dirty.entries).toHaveLength(1);

    h.clock.advanceMs(2 * DAY_MS);
    const replay = value(await h.contestService.replayOwed(h.ctx(), {}));

    expect(replay).toEqual({ registered: 0, failed: 0 });
    expect(h.dirty.entries).toEqual([
      { unitIds: [INCUMBENT_ID], reason: 'contest_recheck' },
      { unitIds: [INCUMBENT_ID], reason: 'contest_recheck' },
    ]);
  });
});

describe('contests and batches', () => {
  it('refuses a batch that contains a contest proposal or a proposal that resolves one', () => {
    const contest = buildProposal({
      id: testUuid(1),
      op: 'CONTEST',
      targetKey: INCUMBENT_KEY,
      targetUnitId: INCUMBENT_ID,
      payload: unitPayload(),
    });
    const resolving = updateProposal(
      testUuid(2),
      { id: INCUMBENT_ID, key: INCUMBENT_KEY },
      1,
      'text',
      {
        resolvesContest: testUuid(50),
        decision: 'supersede',
      },
    );
    const plain = updateProposal(testUuid(3), { id: INCUMBENT_ID, key: INCUMBENT_KEY }, 1, 'text');

    expect(assertNoContestInBatch([plain]).ok).toBe(true);
    expect(failure(assertNoContestInBatch([plain, contest])).details?.['reason']).toBe(
      'contest_not_batchable',
    );
    expect(failure(assertNoContestInBatch([resolving, plain])).details?.['reason']).toBe(
      'contest_not_batchable',
    );
  });

  it('rejects a batch accept that holds a contest proposal and consumes no approval', async () => {
    const h = newHarness();
    const contest = await stageChallenger(h, { n: 1, originKey: 'origin-a' });
    const plain = updateProposal(
      testUuid(2),
      { id: INCUMBENT_ID, key: INCUMBENT_KEY },
      1,
      'plain text',
    );
    await seedProposal(h, plain);
    const batch: readonly ProposalV2[] = [contest.candidate, plain];
    const entries = batch.map((proposal) => ({
      proposalId: proposal.id,
      baseRev: proposal.baseRev,
      payloadHash: proposal.payloadHash,
    }));
    approve(h, 'approval-batch', entries);

    const result = await h.accept.accept(h.ctx(), {
      target: {
        kind: 'batch',
        proposals: batch,
        batchHash: batchHash(batch.map((p) => p.payloadHash)),
      },
      approvalId: 'approval-batch',
    });

    expect(failure(result).details?.['reason']).toBe('contest_not_batchable');
    expect(h.approvals.isConsumed('approval-batch')).toBe(false);
  });

  it('refuses a lone accept of a contest proposal that carries no resolution marker', async () => {
    const h = newHarness();
    const contest = await stageChallenger(h, { n: 1, originKey: 'origin-a' });
    approve(h, 'approval-lone', [
      {
        proposalId: contest.candidate.id,
        baseRev: contest.candidate.baseRev,
        payloadHash: contest.candidate.payloadHash,
      },
    ]);

    const result = await h.accept.accept(h.ctx(), {
      target: { kind: 'proposal', proposal: contest.candidate },
      approvalId: 'approval-lone',
    });

    const error = failure(result);
    expect(error.code).toBe('validation_failed');
    expect(error.details?.['reason']).toBe('contest_requires_resolution');
    expect(h.approvals.isConsumed('approval-lone')).toBe(false);
  });
});

describe('ContestService resolution', () => {
  it('rejects every open challenger, stages nothing, consumes the approval and clears the dispute', async () => {
    const h = newHarness();
    const { contestId, challengers } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'reject' }),
    );
    expect(prepared.entries.map((entry) => entry.proposalId)).toEqual(
      challengers.map((input) => input.candidate.id).sort(),
    );
    const approvalId = approve(h, 'approval-reject', prepared.entries);

    const resolved = value(
      await h.contestService.resolve(h.ctx(), {
        contestId,
        decision: 'reject',
        approvalId,
        entries: prepared.entries,
      }),
    );

    expect(resolved).toEqual({ changesetId: null });
    expect(h.rejector.rejections.map((entry) => entry.reason)).toEqual([
      'contest_rejected',
      'contest_rejected',
    ]);
    expect(proposalsByStatus(h, 'rejected')).toHaveLength(2);
    expect(h.state.changesets.size).toBe(0);
    expect(h.approvals.isConsumed(approvalId)).toBe(true);
    expect(h.pending.all()[0]).toMatchObject({ status: 'resolved', resolutionChangesetId: null });
    expect(confidenceOfIncumbent(h)).toBe('supported');
  });

  it('refuses a reject approval whose entries do not name the challengers of the contest', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'reject' }),
    );
    const partial = prepared.entries.slice(0, 1);
    const approvalId = approve(h, 'approval-partial', partial);

    const result = await h.contestService.resolve(h.ctx(), {
      contestId,
      decision: 'reject',
      approvalId,
      entries: partial,
    });

    expect(failure(result).code).toBe('payload_hash_mismatch');
    expect(h.approvals.isConsumed(approvalId)).toBe(false);
    expect(h.pending.all()[0]?.status).toBe('open');
    expect(proposalsByStatus(h, 'rejected')).toHaveLength(0);
  });

  it('stages one superseding proposal, leaves the row open with the changeset and closes it once published', async () => {
    const h = newHarness();
    const { contestId, challengers } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );
    expect(prepared.entries).toHaveLength(1);
    const derived = h.proposals.all().filter((row) => row.op === 'SUPERSEDE');
    expect(derived).toHaveLength(1);
    expect(derived[0]?.payload).toMatchObject({
      resolvesContest: contestId,
      decision: 'supersede',
    });
    const approvalId = approve(h, 'approval-supersede', prepared.entries);

    const resolved = value(
      await h.contestService.resolve(h.ctx(), {
        contestId,
        decision: 'supersede',
        approvalId,
        entries: prepared.entries,
      }),
    );

    const changesetId = resolved.changesetId ?? '';
    expect(changesetId).not.toBe('');
    expect(h.pending.all()[0]).toMatchObject({
      status: 'open',
      resolutionChangesetId: changesetId,
    });
    expect(confidenceOfIncumbent(h)).toBe('disputed');
    expect(h.rejector.rejections.map((entry) => entry.reason)).toEqual([
      'contest_resolved',
      'contest_resolved',
    ]);
    expect(h.rejector.rejections.map((entry) => entry.proposalId).sort()).toEqual(
      challengers.map((input) => input.candidate.id).sort(),
    );

    value(await h.changesetService.publish(h.ctx(), { changesetId }));
    const closed = value(await h.contestService.closeResolved(h.ctx(), { changesetId }));
    const closedAgain = value(await h.contestService.closeResolved(h.ctx(), { changesetId }));

    expect(closed).toEqual({ resolved: 1 });
    expect(closedAgain).toEqual({ resolved: 0 });
    expect(h.pending.all()[0]?.status).toBe('resolved');
    expect(confidenceOfIncumbent(h)).not.toBe('disputed');
  });

  it('stages one refining unit for a coexist decision and writes the relation when the changeset is published', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'coexist' }),
    );
    const derived = h.proposals.all().filter((row) => row.op === 'ADD');
    expect(derived).toHaveLength(1);
    expect(derived[0]?.payload).toMatchObject({
      refinesUnitId: INCUMBENT_ID,
      resolvesContest: contestId,
      decision: 'coexist',
    });
    expect(derived[0]?.targetRef).toMatch(new RegExp(`^${INCUMBENT_KEY}/coexists-[0-9a-f]{12}$`));
    const approvalId = approve(h, 'approval-coexist', prepared.entries);

    const resolved = value(
      await h.contestService.resolve(h.ctx(), {
        contestId,
        decision: 'coexist',
        approvalId,
        entries: prepared.entries,
      }),
    );
    const changesetId = resolved.changesetId ?? '';
    expect(h.pending.all()[0]).toMatchObject({
      status: 'open',
      resolutionChangesetId: changesetId,
    });
    value(await h.changesetService.publish(h.ctx(), { changesetId }));

    expect(h.state.relations).toMatchObject([
      { toUnitId: INCUMBENT_ID, relation: 'refines', changesetId },
    ]);
    value(await h.contestService.closeResolved(h.ctx(), { changesetId }));
    expect(h.pending.all()[0]?.status).toBe('resolved');
    expect(confidenceOfIncumbent(h)).not.toBe('disputed');
  });

  it('returns the same resolution proposal when it is prepared again while it still applies', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);

    const first = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );
    const second = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );

    expect(second).toEqual(first);
    expect(h.proposals.all().filter((row) => row.op === 'SUPERSEDE')).toHaveLength(1);
  });

  it('leaves the row open when the resolution changeset is abandoned and refuses to replay the used approval', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );
    const approvalId = approve(h, 'approval-supersede', prepared.entries);
    const first = value(
      await h.contestService.resolve(h.ctx(), {
        contestId,
        decision: 'supersede',
        approvalId,
        entries: prepared.entries,
      }),
    );
    value(
      await h.changesetService.abandon(h.ctx(), {
        changesetId: first.changesetId ?? '',
        reason: 'the owner wants another look',
      }),
    );

    expect(h.pending.all()[0]?.status).toBe('open');
    expect(confidenceOfIncumbent(h)).toBe('disputed');

    const replay = await h.contestService.resolve(h.ctx(), {
      contestId,
      decision: 'supersede',
      approvalId,
      entries: prepared.entries,
    });

    expect(failure(replay).code).toBe('approval_used');
    expect(h.pending.all()[0]).toMatchObject({
      status: 'open',
      resolutionChangesetId: first.changesetId,
    });

    const again = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );
    expect(again.entries).toEqual(prepared.entries);
    const secondApproval = approve(h, 'approval-supersede-2', again.entries);
    const second = value(
      await h.contestService.resolve(h.ctx(), {
        contestId,
        decision: 'supersede',
        approvalId: secondApproval,
        entries: again.entries,
      }),
    );

    expect(second.changesetId).not.toBe(first.changesetId);
    expect(h.pending.all()[0]?.resolutionChangesetId).toBe(second.changesetId);
  });

  it('refuses a resolution prepared against an earlier incumbent revision and stages a newer version on request', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );
    const staleApproval = approve(h, 'approval-stale', prepared.entries);
    const edit = await stageProposals(h, [
      updateProposal(
        testUuid(60),
        { id: INCUMBENT_ID, key: INCUMBENT_KEY },
        1,
        'Edited by the owner.',
      ),
    ]);
    value(await h.changesetService.publish(h.ctx(), { changesetId: edit.changesetId }));
    expect(h.state.visibleRevisionOf(INCUMBENT_ID)?.rev).toBe(2);

    const refused = await h.contestService.resolve(h.ctx(), {
      contestId,
      decision: 'supersede',
      approvalId: staleApproval,
      entries: prepared.entries,
    });

    expect(failure(refused).code).toBe('base_revision_changed');
    expect(h.approvals.isConsumed(staleApproval)).toBe(false);
    const renewed = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }),
    );
    expect(renewed.entries[0]?.proposalId).not.toBe(prepared.entries[0]?.proposalId);
    const derived = h.proposals.all().filter((row) => row.op === 'SUPERSEDE');
    expect(derived.map((row) => row.version)).toEqual([1, 2]);
    expect(derived[0]?.supersededBy).toBe(derived[1]?.id);
    const approvalId = approve(h, 'approval-renewed', renewed.entries);
    const resolved = await h.contestService.resolve(h.ctx(), {
      contestId,
      decision: 'supersede',
      approvalId,
      entries: renewed.entries,
    });
    expect(resolved.ok).toBe(true);
  });

  it('requires a human actor and an open contest to resolve', async () => {
    const h = newHarness();
    const { contestId } = await openContest(h);
    const prepared = value(
      await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'reject' }),
    );
    const approvalId = approve(h, 'approval-reject', prepared.entries);
    const input = { contestId, decision: 'reject' as const, approvalId, entries: prepared.entries };

    const machine = await h.contestService.resolve(h.ctx('run:worker'), input);
    value(await h.contestService.resolve(h.ctx(), input));
    const resolvedAgain = await h.contestService.resolve(h.ctx(), input);
    const missing = await h.contestService.resolve(h.ctx(), {
      ...input,
      contestId: 'contest-9999',
    });

    expect(failure(machine).code).toBe('forbidden');
    expect(failure(resolvedAgain).details?.['reason']).toBe('contest_not_open');
    expect(failure(missing).code).toBe('not_found');
  });

  it('refuses to prepare a resolution for a contest that is not open', async () => {
    const h = newHarness();
    const pending = await register(h, await stageChallenger(h, { n: 1, originKey: 'origin-a' }));

    const result = await h.contestService.prepareResolution(h.ctx(), {
      contestId: pending.contestId,
      decision: 'supersede',
    });

    expect(failure(result).details?.['reason']).toBe('contest_not_open');
    expect(h.proposals.all().filter((row) => row.op !== 'CONTEST')).toHaveLength(0);
  });

  it('refuses a supersede approval that names another proposal than the one prepared', async () => {
    const h = newHarness();
    const { contestId, challengers } = await openContest(h);
    value(await h.contestService.prepareResolution(h.ctx(), { contestId, decision: 'supersede' }));
    const wrong = [
      {
        proposalId: challengers[0]?.candidate.id ?? '',
        baseRev: 1,
        payloadHash: challengers[0]?.candidate.payloadHash ?? '',
      },
    ];
    const approvalId = approve(h, 'approval-wrong', wrong);

    const result = await h.contestService.resolve(h.ctx(), {
      contestId,
      decision: 'supersede',
      approvalId,
      entries: wrong,
    });

    expect(failure(result).code).toBe('payload_hash_mismatch');
    expect(h.approvals.isConsumed(approvalId)).toBe(false);
    expect(h.pending.all()[0]?.resolutionChangesetId).toBeNull();
  });
});

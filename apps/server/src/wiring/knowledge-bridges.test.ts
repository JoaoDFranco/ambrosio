// SPDX-License-Identifier: Apache-2.0
import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type {
  ExtractionJob,
  ProposalCandidate,
  ValidationCheckError,
} from '@ambrosio/app-knowledge';
import { buildProposal, testUuid } from '@ambrosio/app-knowledge/testing';
import { appError, err, ok, type DomainEvent, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { TestClock } from '../http/test-support.js';
import {
  ContestRecheckBridge,
  EventDigestSink,
  INGEST_EXTRACTION_JOB_TYPE,
  REPAIR_JOB_TYPE,
  RetrievalProbeAnswerer,
  RouterIngestModelJobs,
  RouterRepairPort,
  T3ProbeBridge,
  createKnowledgeBridges,
} from './knowledge-bridges.js';
import type { RetrievalReader, RetrievedUnit } from './bridge-call.js';
import { FakeRouter, TEST_CONTEXT, batchResult } from './test-support.js';

const ROUTER_SCOPE = { ctx: TEST_CONTEXT, budgetWindow: '2026-03-02', containsCode: false };

const proposal = buildProposal({
  id: testUuid(1),
  op: 'ADD',
  payload: { statement: 'Retention is 30 days.' },
  targetKey: 'retention',
});

const candidate: ProposalCandidate = { origin: { key: 'origin-1' }, proposal };

const checkErrors: readonly ValidationCheckError[] = [
  { check: 'schemaOk', message: 'missing field', path: '/payload' },
];

describe('RouterRepairPort', () => {
  it('makes exactly one background router call and returns the repaired candidate', async () => {
    const router = new FakeRouter(batchResult({ output: candidate }));
    const port = new RouterRepairPort(router, { ...ROUTER_SCOPE, classification: 'internal' });

    const result = await port.repair({ candidate, checkErrors });

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.ctx).toBe(TEST_CONTEXT);
    expect(router.calls[0]?.job.lane).toBe('background');
    expect(router.calls[0]?.job.jobType).toBe(REPAIR_JOB_TYPE);
    expect(router.calls[0]?.job.input).toEqual({ candidate, checkErrors });
    expect(result).toEqual(ok(candidate));
  });

  it('rejects a reply that is not a proposal candidate', async () => {
    const router = new FakeRouter(batchResult({ output: { origin: { key: '' }, proposal: {} } }));
    const port = new RouterRepairPort(router, { ...ROUTER_SCOPE, classification: 'internal' });

    const result = await port.repair({ candidate, checkErrors });

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('returns a router failure unchanged and wraps a thrown one', async () => {
    const failing = new FakeRouter();
    const failure = appError('budget_exceeded', 'no budget');
    failing.failWith(failure);
    const throwing = new FakeRouter();
    throwing.throwWith(new Error('crash'));

    const first = await new RouterRepairPort(failing, {
      ...ROUTER_SCOPE,
      classification: 'internal',
    }).repair({ candidate, checkErrors });
    const second = await new RouterRepairPort(throwing, {
      ...ROUTER_SCOPE,
      classification: 'internal',
    }).repair({ candidate, checkErrors });

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('RouterIngestModelJobs', () => {
  const job: ExtractionJob = {
    job: 'extraction',
    profile: 'extract-small',
    prompt: 'Extract the rules.',
    schemaId: 'ambrosio.ku/business-rule@1',
    inputHash: 'sha256:' + 'c'.repeat(64),
    classification: 'confidential',
  };

  it('makes exactly one router call for the extraction job type at the source classification', async () => {
    const router = new FakeRouter(batchResult({ output: { candidates: [{ a: 1 }] } }));

    const result = await new RouterIngestModelJobs(router, ROUTER_SCOPE).run(job);

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.job.jobType).toBe(INGEST_EXTRACTION_JOB_TYPE);
    expect(router.calls[0]?.job.classification).toBe('confidential');
    expect(router.calls[0]?.job.lane).toBe('background');
    expect(result).toEqual(ok({ candidates: [{ a: 1 }] }));
  });

  it('rejects a reply without a candidate list', async () => {
    const router = new FakeRouter(batchResult({ output: 'plain text' }));

    const result = await new RouterIngestModelJobs(router, ROUTER_SCOPE).run(job);

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('returns a router failure unchanged and wraps a thrown one', async () => {
    const failing = new FakeRouter();
    const failure = appError('unavailable', 'no provider');
    failing.failWith(failure);
    const throwing = new FakeRouter();
    throwing.throwWith(new Error('crash'));

    expect(await new RouterIngestModelJobs(failing, ROUTER_SCOPE).run(job)).toEqual(err(failure));
    const wrapped = await new RouterIngestModelJobs(throwing, ROUTER_SCOPE).run(job);
    expect(!wrapped.ok && wrapped.error.code).toBe('external_failed');
  });
});

describe('RetrievalProbeAnswerer', () => {
  const unit = (key: string, fusedScore: number): RetrievedUnit => ({
    unitKey: key,
    rev: 1,
    statement: key,
    scoreTrace: { fusedScore },
  });

  function build(hits: readonly RetrievedUnit[]): {
    readonly answerer: RetrievalProbeAnswerer;
    readonly calls: { ctx: UseCaseContext; text: string }[];
  } {
    const calls: { ctx: UseCaseContext; text: string }[] = [];
    const retrieval: RetrievalReader = {
      retrieve: (ctx, query) => {
        calls.push({ ctx, text: query.text });
        return Promise.resolve(ok({ hits }));
      },
    };
    const answerer = new RetrievalProbeAnswerer(retrieval, {
      scopes: ['team'],
      minFusedScore: 0.5,
      classificationCeiling: 'internal',
    });
    return { answerer, calls };
  }

  it('makes one retrieval call under the caller context and lists the units above the threshold', async () => {
    const { answerer, calls } = build([
      unit('rule-a', 0.9),
      unit('rule-b', 0.5),
      unit('rule-c', 0.2),
    ]);

    const result = await answerer.answer(TEST_CONTEXT, 'What is the rule?');

    expect(calls).toEqual([{ ctx: TEST_CONTEXT, text: 'What is the rule?' }]);
    expect(result).toEqual(ok({ answered: true, unitRefs: ['rule-a', 'rule-b'] }));
  });

  it('reports answered false when no unit clears the threshold', async () => {
    const { answerer } = build([unit('rule-c', 0.2), unit('rule-d', 0.49)]);

    const result = await answerer.answer(TEST_CONTEXT, 'What is the rule?');

    expect(result).toEqual(ok({ answered: false, unitRefs: [] }));
  });

  it('reports answered false when retrieval finds nothing', async () => {
    const { answerer } = build([]);

    expect(await answerer.answer(TEST_CONTEXT, 'q')).toEqual(ok({ answered: false, unitRefs: [] }));
  });

  it('returns a retrieval failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'index rebuilding');
    const options = { scopes: [], minFusedScore: 0, classificationCeiling: 'public' } as const;

    const first = await new RetrievalProbeAnswerer(
      { retrieve: () => Promise.resolve(err(failure)) },
      options,
    ).answer(TEST_CONTEXT, 'q');
    const second = await new RetrievalProbeAnswerer(
      { retrieve: () => Promise.reject(new Error('crash')) },
      options,
    ).answer(TEST_CONTEXT, 'q');

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('EventDigestSink', () => {
  type Pool = {
    readonly committed: DomainEvent[];
    readonly uow: { run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
    readonly events: { append(tx: Tx, events: readonly DomainEvent[]): Promise<void> };
    readonly transactions: Tx[];
  };

  function appPool(failAppend = false): Pool {
    const committed: DomainEvent[] = [];
    const transactions: Tx[] = [];
    const staged = new Map<Tx, DomainEvent[]>();
    return {
      committed,
      transactions,
      uow: {
        run: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
          const tx: Tx = { __brand: 'Tx' };
          transactions.push(tx);
          staged.set(tx, []);
          const value = await fn(tx);
          committed.push(...(staged.get(tx) ?? []));
          return value;
        },
      },
      events: {
        append: (tx, events) => {
          if (failAppend) {
            return Promise.reject(new Error('append failed'));
          }
          staged.get(tx)?.push(...events);
          return Promise.resolve();
        },
      },
    };
  }

  function sinkFor(pool: Pool, warnings: string[] = []): EventDigestSink {
    return new EventDigestSink({
      uow: pool.uow,
      events: pool.events,
      clock: new TestClock(Date.parse('2026-03-02T09:00:00.000Z')),
      logger: { warn: (message) => void warnings.push(message) },
      actor: 'system:ingest',
    });
  }

  const callerTx: Tx = { __brand: 'Tx' };

  it('publishes one event on its own transaction and ignores the transaction it is handed', async () => {
    const pool = appPool();

    const result = await sinkFor(pool).record(callerTx, {
      kind: 'source.conversion_failed',
      sourceId: 'source-1',
      detail: 'converter crashed',
    });

    expect(result).toEqual(ok(undefined));
    expect(pool.transactions).toHaveLength(1);
    expect(pool.transactions).not.toContain(callerTx);
    expect(pool.committed).toEqual([
      {
        type: 'maintenance.report',
        aggregate: 'digest',
        aggregateId: 'source-1',
        payload: {
          alert: 'source.conversion_failed',
          sourceId: 'source-1',
          detail: 'converter crashed',
        },
        actor: 'system:ingest',
        occurredAt: '2026-03-02T09:00:00.000Z',
      },
    ]);
  });

  it('publishes once when the caller transaction later rolls back', async () => {
    const pool = appPool();
    const sink = sinkFor(pool);
    const callerUow = {
      run: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn(callerTx),
    };

    await expect(
      callerUow.run(async (tx) => {
        await sink.record(tx, { kind: 'ingest.skipped_step', detail: 'step skipped' });
        throw new Error('caller rolled back');
      }),
    ).rejects.toThrow('caller rolled back');

    expect(pool.committed).toHaveLength(1);
  });

  it('does not throw and logs a warning when publishing fails', async () => {
    const pool = appPool(true);
    const warnings: string[] = [];

    const result = await sinkFor(pool, warnings).record(callerTx, {
      kind: 'ingest.resume_waiting',
      detail: 'waiting for a model',
    });

    expect(result).toEqual(ok(undefined));
    expect(warnings).toEqual(['a digest alert could not be published']);
  });

  it('collects a skipped pipeline step as one event', async () => {
    const pool = appPool();

    const result = await sinkFor(pool).record(callerTx, {
      step: 'repair',
      reason: 'model unavailable',
      at: '2026-03-02T08:59:00.000Z',
    });

    expect(result).toEqual(ok(undefined));
    expect(pool.committed).toHaveLength(1);
    expect(pool.committed[0]?.aggregateId).toBe('repair');
    expect(pool.committed[0]?.payload).toEqual({
      alert: 'pipeline.skipped_step',
      step: 'repair',
      detail: 'model unavailable',
      at: '2026-03-02T08:59:00.000Z',
    });
  });
});

describe('ContestRecheckBridge', () => {
  it('forwards the contest id and incumbent verdict unchanged under the same context', async () => {
    const calls: { ctx: UseCaseContext; input: unknown }[] = [];
    const bridge = new ContestRecheckBridge({
      recordRecheck: (ctx, input) => {
        calls.push({ ctx, input });
        return Promise.resolve(ok({ state: 'opened' as const }));
      },
    });

    const result = await bridge.recordRecheck(TEST_CONTEXT, {
      contestId: 'contest-1',
      incumbentHolds: false,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.ctx).toBe(TEST_CONTEXT);
    expect(calls[0]?.input).toEqual({ contestId: 'contest-1', incumbentHolds: false });
    expect(result).toEqual(ok({ state: 'opened' }));
  });

  it('returns a contest failure unchanged and wraps a thrown one', async () => {
    const failure = appError('not_found', 'the contest does not exist');
    const failing = new ContestRecheckBridge({
      recordRecheck: () => Promise.resolve(err(failure)),
    });
    const throwing = new ContestRecheckBridge({
      recordRecheck: () => Promise.reject(new Error('crash')),
    });

    const first = await failing.recordRecheck(TEST_CONTEXT, {
      contestId: 'c',
      incumbentHolds: true,
    });
    const second = await throwing.recordRecheck(TEST_CONTEXT, {
      contestId: 'c',
      incumbentHolds: true,
    });

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('T3ProbeBridge', () => {
  it('runs the probes under the bridge context and maps the probe fields', async () => {
    const calls: { ctx: UseCaseContext; input: unknown }[] = [];
    const bridge = new T3ProbeBridge(
      {
        runZeroShot: (ctx, input) => {
          calls.push({ ctx, input });
          return Promise.resolve(ok([{ probeId: 'p-1', score: 0.75 }]));
        },
      },
      TEST_CONTEXT,
    );

    const result = await bridge.runZeroShot({
      unitId: 'unit-1',
      unitBody: 'body',
      unitBodySha256: 'abc',
      probes: [{ id: 'p-1', prompt: 'What is it?', expected: 'A rule.' }],
      modelProfile: 'small',
    });

    expect(calls).toEqual([
      {
        ctx: TEST_CONTEXT,
        input: {
          unitId: 'unit-1',
          unitBody: 'body',
          unitBodySha256: 'abc',
          probes: [{ probeId: 'p-1', question: 'What is it?', expected: 'A rule.' }],
          modelProfile: 'small',
        },
      },
    ]);
    expect(result).toEqual(ok([{ probeId: 'p-1', score: 0.75 }]));
  });

  it('returns an adapter failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'model offline');
    const input = {
      unitId: 'u',
      unitBody: 'b',
      unitBodySha256: 'h',
      probes: [],
      modelProfile: 'p',
    };

    const first = await new T3ProbeBridge(
      { runZeroShot: (): Promise<Result<never[]>> => Promise.resolve(err(failure)) },
      TEST_CONTEXT,
    ).runZeroShot(input);
    const second = await new T3ProbeBridge(
      { runZeroShot: () => Promise.reject(new Error('crash')) },
      TEST_CONTEXT,
    ).runZeroShot(input);

    expect(first).toEqual(err(failure));
    expect(!second.ok && second.error.code).toBe('external_failed');
  });
});

describe('createKnowledgeBridges', () => {
  it('serves the digest alert and skipped step ports from one sink', () => {
    const pool = { run: <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => fn({ __brand: 'Tx' }) };
    const bridges = createKnowledgeBridges({
      router: new FakeRouter(),
      repairScope: { ...ROUTER_SCOPE, classification: 'internal' },
      ingestScope: ROUTER_SCOPE,
      retrieval: { retrieve: () => Promise.resolve(ok({ hits: [] })) },
      probe: { scopes: [], minFusedScore: 0, classificationCeiling: 'public' },
      digest: {
        uow: pool,
        events: { append: () => Promise.resolve() },
        clock: new TestClock(),
        logger: { warn: () => undefined },
        actor: 'system:ingest',
      },
      contests: { recordRecheck: () => Promise.resolve(ok({ state: 'pending' as const })) },
      t3: { adapter: { runZeroShot: () => Promise.resolve(ok([])) }, ctx: TEST_CONTEXT },
    });

    expect(bridges.digestAlerts).toBe(bridges.skippedSteps);
    expect(Object.keys(bridges).sort()).toEqual([
      'contestRecheck',
      'digestAlerts',
      'ingestModels',
      'probeAnswerer',
      'repair',
      'skippedSteps',
      't3Probes',
    ]);
  });
});

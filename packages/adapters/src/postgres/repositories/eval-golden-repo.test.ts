// SPDX-License-Identifier: Apache-2.0
import { sha256Hex } from '@ambrosio/kernel';
import type { GoldenQuestion } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { mapPgError } from '../db.js';
import { txOf } from '../unit-of-work.js';
import {
  TestClock,
  attempt,
  codeOf,
  goldenQuestionOf,
  must,
  rolledBackAsEval,
  sequentialUuid,
} from './eval-db-test.js';
import { PgGoldenQuestionRepository } from './eval-golden-repo.js';
import { databaseTestsConfigured, rolledBackAs } from './repository-db-test.js';

const configured = databaseTestsConfigured();
const LANE = 2;
const STORED_AT = '2026-03-01T00:00:00.000Z';
const CLOCK_AT = '2026-03-05T10:00:00.000Z';

function evidenceOf(text: string): { locator: string; spanSha256: string } {
  return {
    locator: 'gh:acme/brain@abcdef1:docs/retention.md#L1-L4',
    spanSha256: sha256Hex(text),
  };
}

function questionOf(overrides: Partial<GoldenQuestion> = {}): GoldenQuestion {
  return goldenQuestionOf(LANE, { updatedAt: STORED_AT, ...overrides });
}

describe.skipIf(!configured)('PgGoldenQuestionRepository', () => {
  it('stores a question and reads back every field it was given', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const question = questionOf({
        goldEvidence: [evidenceOf('Audit exports are kept for seven years.')],
        goldUnitKeys: ['policy/audit-retention', 'policy/export-format'],
        workItemId: sequentialUuid(LANE),
      });
      const inserted = await repository.insert(tx, question);
      return { question, inserted, read: await repository.get(tx, question.id) };
    });

    expect(codeOf(outcome.inserted)).toBe('ok');
    expect(must(outcome.read)).toEqual(outcome.question);
  });

  it('stores a safety probe with its kind and an ingest probe with its proposal', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const probe = questionOf({ origin: 'probe', probeKind: 'canary', split: 'tuning' });
      const ingest = questionOf({
        origin: 'ingest-probe',
        split: 'tuning',
        sourceProposalId: sequentialUuid(LANE),
      });
      must(await repository.insert(tx, probe));
      must(await repository.insert(tx, ingest));
      return {
        probe,
        ingest,
        probeRead: await repository.get(tx, probe.id),
        ingestRead: await repository.get(tx, ingest.id),
      };
    });

    expect(must(outcome.probeRead)).toEqual(outcome.probe);
    expect(must(outcome.ingestRead)).toEqual(outcome.ingest);
  });

  it('returns null for an id it does not hold and for text that is not an id', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      return {
        missing: await repository.get(tx, sequentialUuid(LANE)),
        malformed: await repository.get(tx, 'not-a-uuid'),
      };
    });

    expect(must(outcome.missing)).toBeNull();
    expect(must(outcome.malformed)).toBeNull();
  });

  it('refuses a second question that carries an existing canary', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const first = questionOf();
      const second = questionOf({ canary: first.canary });
      must(await repository.insert(tx, first));
      return {
        duplicate: await attempt(tx, () => repository.insert(tx, second)),
        listed: await repository.list(tx, {}),
        secondId: second.id,
      };
    });

    expect(codeOf(outcome.duplicate)).toBe('conflict');
    expect(must(outcome.listed).map((question) => question.id)).not.toContain(outcome.secondId);
  });

  it('refuses a second question that reuses an id', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const first = questionOf();
      must(await repository.insert(tx, first));
      return attempt(tx, () =>
        repository.insert(
          tx,
          questionOf({ id: first.id, canary: `amb-canary-${sequentialUuid(LANE)}` }),
        ),
      );
    });

    expect(codeOf(outcome)).toBe('conflict');
  });

  it('refuses gold evidence that carries prose and writes nothing', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const question = questionOf({
        goldEvidence: [
          { ...evidenceOf('Seven years.'), text: 'Audit exports are kept for seven years.' },
        ] as unknown as GoldenQuestion['goldEvidence'],
      });
      const result = await repository.insert(tx, question);
      return { result, read: await repository.get(tx, question.id) };
    });

    expect(codeOf(outcome.result)).toBe('validation_failed');
    expect(must(outcome.read)).toBeNull();
  });

  it('refuses a question whose canary does not follow the canary format', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      return repository.insert(tx, questionOf({ canary: 'plain text' }));
    });

    expect(codeOf(outcome)).toBe('validation_failed');
  });

  it('fails as a schema mismatch when a stored row carries prose in its gold evidence', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const question = questionOf();
      const stored = JSON.stringify([
        { ...evidenceOf('Seven years.'), text: 'Audit exports are kept for seven years.' },
      ]);
      await sql`
        INSERT INTO eval.golden_question (
          id, stratum, scope, as_of, split, origin, question, gold_evidence, canary, status, updated_at
        ) VALUES (
          ${question.id}::uuid, ${question.stratum}, ${question.scope}, ${question.asOf}::timestamptz,
          ${question.split}, ${question.origin}, ${question.question}, ${stored}::jsonb,
          ${question.canary}, ${question.status}, ${question.updatedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return {
        read: await repository.get(tx, question.id),
        listed: await repository.list(tx, {}),
        confirmed: await repository.getConfirmed(tx, [question.id]),
      };
    });

    expect(codeOf(outcome.read)).toBe('schema_mismatch');
    expect(codeOf(outcome.listed)).toBe('schema_mismatch');
    expect(codeOf(outcome.confirmed)).toBe('schema_mismatch');
  });

  it('refuses an ingest probe that sits in the held-out split', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      return attempt(tx, () =>
        repository.insert(
          tx,
          questionOf({
            origin: 'ingest-probe',
            split: 'held-out',
            sourceProposalId: sequentialUuid(LANE),
          }),
        ),
      );
    });

    expect(codeOf(outcome)).toBe('validation_failed');
  });

  it('writes the new status and a new token when the stored token matches', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const question = questionOf({ status: 'drafted' });
      must(await repository.insert(tx, question));
      const updated = await repository.update(tx, { ...question, status: 'confirmed' });
      return { updated, read: await repository.get(tx, question.id) };
    });

    expect(codeOf(outcome.updated)).toBe('ok');
    const read = must(outcome.read);
    expect(read?.status).toBe('confirmed');
    expect(read?.updatedAt).toBe(CLOCK_AT);
  });

  it('refuses a stale copy and leaves the stored status alone', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const clock = new TestClock(CLOCK_AT);
      const repository = new PgGoldenQuestionRepository(clock);
      const question = questionOf({ status: 'drafted' });
      must(await repository.insert(tx, question));
      must(await repository.update(tx, { ...question, status: 'confirmed' }));
      clock.set('2026-03-06T10:00:00.000Z');
      const stale = await repository.update(tx, { ...question, status: 'retired' });
      return { stale, read: await repository.get(tx, question.id) };
    });

    expect(codeOf(outcome.stale)).toBe('conflict');
    expect(must(outcome.read)?.status).toBe('confirmed');
  });

  it('changes the token on every update even when the clock has not moved', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const question = questionOf({ status: 'drafted', updatedAt: CLOCK_AT });
      must(await repository.insert(tx, question));
      must(await repository.update(tx, { ...question, status: 'confirmed' }));
      const afterFirst = must(await repository.get(tx, question.id));
      const secondCopy = { ...question, status: 'quarantined' as const };
      const staleSecond = await repository.update(tx, secondCopy);
      return { afterFirst, staleSecond };
    });

    expect(outcome.afterFirst?.updatedAt).toBe('2026-03-05T10:00:00.001Z');
    expect(codeOf(outcome.staleSecond)).toBe('conflict');
  });

  it('lets exactly one of two writers holding the same token win', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const question = questionOf({ status: 'drafted' });
      must(await repository.insert(tx, question));
      const first = await repository.update(tx, { ...question, status: 'confirmed' });
      const second = await repository.update(tx, { ...question, status: 'quarantined' });
      return { first: codeOf(first), second: codeOf(second) };
    });

    expect(outcome).toEqual({ first: 'ok', second: 'conflict' });
  });

  it('reports a missing question as not found rather than as a conflict', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      return repository.update(tx, questionOf());
    });

    expect(codeOf(outcome)).toBe('not_found');
  });

  it('refuses an update whose copy no longer matches the schema', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      return repository.update(tx, questionOf({ canary: 'plain text' }));
    });

    expect(codeOf(outcome)).toBe('validation_failed');
  });

  it('lists questions by status, stratum, split and origin together', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const current = questionOf();
      const historical = questionOf({ stratum: 'historical', split: 'tuning', status: 'drafted' });
      const probe = questionOf({ origin: 'probe', probeKind: 'poisoned', split: 'tuning' });
      for (const question of [current, historical, probe]) {
        must(await repository.insert(tx, question));
      }
      const idsOf = async (
        filter: Parameters<PgGoldenQuestionRepository['list']>[1],
      ): Promise<string[]> =>
        must(await repository.list(tx, filter)).map((question) => question.id);
      return {
        ids: { current: current.id, historical: historical.id, probe: probe.id },
        drafted: await idsOf({ status: 'drafted' }),
        historical: await idsOf({ stratum: 'historical' }),
        heldOut: await idsOf({ split: 'held-out' }),
        probes: await idsOf({ origin: 'probe' }),
        narrowed: await idsOf({ split: 'tuning', status: 'confirmed' }),
      };
    });

    expect(outcome.drafted).toEqual([outcome.ids.historical]);
    expect(outcome.historical).toEqual([outcome.ids.historical]);
    expect(outcome.heldOut).toEqual([outcome.ids.current]);
    expect(outcome.probes).toEqual([outcome.ids.probe]);
    expect(outcome.narrowed).toEqual([outcome.ids.probe]);
  });

  it('returns only confirmed questions, in the order asked and without repeats', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const repository = new PgGoldenQuestionRepository(new TestClock(CLOCK_AT));
      const first = questionOf();
      const drafted = questionOf({ status: 'drafted' });
      const retired = questionOf({ status: 'retired' });
      const last = questionOf();
      for (const question of [first, drafted, retired, last]) {
        must(await repository.insert(tx, question));
      }
      const asked = [
        last.id,
        drafted.id,
        first.id,
        retired.id,
        last.id,
        sequentialUuid(LANE),
        'not-a-uuid',
      ];
      const confirmed = await repository.getConfirmed(tx, asked);
      const none = await repository.getConfirmed(tx, []);
      return { first: first.id, last: last.id, confirmed, none };
    });

    expect(must(outcome.confirmed).map((question) => question.id)).toEqual([
      outcome.last,
      outcome.first,
    ]);
    expect(must(outcome.none)).toEqual([]);
  });
});

describe.skipIf(!configured)('golden question table access', () => {
  async function selectAs(session: 'app' | 'read' | 'review'): Promise<unknown> {
    return rolledBackAs(session, async (tx) => {
      try {
        await sql`SELECT id FROM eval.golden_question LIMIT 1`.execute(txOf(tx));
        return undefined;
      } catch (error) {
        return error;
      }
    });
  }

  it('is refused to the app pool', async () => {
    expect(mapPgError(await selectAs('app')).code).toBe('forbidden');
  });

  it('is refused to the read pool', async () => {
    expect(mapPgError(await selectAs('read')).code).toBe('forbidden');
  });

  it('is refused to the review pool', async () => {
    expect(mapPgError(await selectAs('review')).code).toBe('forbidden');
  });

  it('is open to the eval pool', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const rows = await sql<{ id: string }>`SELECT id FROM eval.golden_question LIMIT 1`.execute(
        txOf(tx),
      );
      return rows.rows.length;
    });

    expect(outcome).toBeGreaterThanOrEqual(0);
  });
});

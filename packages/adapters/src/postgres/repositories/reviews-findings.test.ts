// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { StoredReview } from '@ambrosio/app-reviews';
import type { ReviewFinding } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { rolledBackAs } from './repository-db-test.js';
import { PgPrRepository } from './reviews-prs.js';
import { PgReviewRepository, markStaleForHead } from './reviews-findings.js';
import { RepositoryFailure } from './repository-support.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];
const REPO = 'example-org/example-repo';
const NOW = new Date('2030-03-01T12:00:00.000Z');
const HEAD_ONE = '1'.repeat(40);
const HEAD_TWO = '2'.repeat(40);

function fingerprint(n: number): `sha256:${string}` {
  return `sha256:${String(n).padStart(64, '0')}`;
}

function findingFor(n: number, headSha: string): ReviewFinding {
  return {
    fingerprint: fingerprint(n),
    round: 1,
    headSha,
    policyVersion: 'policy-1',
    dimension: 'correctness',
    severity: 'important',
    class: 'logic',
    location: { path: 'src/a.ts', startLine: 3, endLine: 5 },
    claim: `claim ${n}`,
    scenario: 'a scenario',
    references: [],
    humanVerdict: null,
    status: 'open',
  };
}

function reviewFor(
  prId: string,
  round: number,
  overrides: Partial<StoredReview> = {},
): Omit<StoredReview, 'id' | 'createdAt'> {
  return {
    prId,
    round,
    headSha: HEAD_ONE,
    policyVersion: 'policy-1',
    riskTier: 'medium',
    status: 'running',
    roundCap: 3,
    walkthrough: null,
    githubPostState: null,
    ...overrides,
  };
}

async function newPr(tx: Tx, number: number): Promise<string> {
  const pr = await new PgPrRepository().track(tx, {
    repo: REPO,
    number,
    reason: 'mine',
    syncedAt: NOW,
    nextPollAt: null,
  });
  return pr.id;
}

async function failureOf(work: Promise<unknown>): Promise<RepositoryFailure | null> {
  try {
    await work;
    return null;
  } catch (error) {
    return error instanceof RepositoryFailure ? error : null;
  }
}

describe.skipIf(!databaseUrl)('PgReviewRepository', () => {
  const repository = new PgReviewRepository();

  it('keeps the review mode, round cap, partial status and post state next to the review', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 601);
      const inserted = await repository.insertReview(
        tx,
        reviewFor(prId, 1, { mode: 'preflight', roundCap: 5 }),
      );
      await repository.updateReview(tx, inserted.id, {
        status: 'partial',
        githubPostState: 'local',
      });
      return { inserted, updated: await repository.findReview(tx, inserted.id) };
    });
    expect(seen.inserted.mode).toBe('preflight');
    expect(seen.inserted.roundCap).toBe(5);
    expect(seen.updated?.status).toBe('partial');
    expect(seen.updated?.githubPostState).toBe('local');
    expect(seen.updated?.roundCap).toBe(5);
  });

  it('reports a duplicate round of the same pull request as a conflict', async () => {
    const failure = await failureOf(
      rolledBackAs('app', async (tx) => {
        const prId = await newPr(tx, 602);
        await repository.insertReview(tx, reviewFor(prId, 1));
        await repository.insertReview(tx, reviewFor(prId, 1));
      }),
    );
    expect(failure?.failure.code).toBe('conflict');
  });

  it('lists the rounds of a pull request in order and counts only its own reviews', async () => {
    const rounds = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 603);
      const other = await newPr(tx, 604);
      await repository.insertReview(tx, reviewFor(prId, 2));
      await repository.insertReview(tx, reviewFor(prId, 1));
      await repository.insertReview(tx, reviewFor(other, 1));
      return repository.listRounds(tx, prId);
    });
    expect(rounds.map((review) => review.round)).toEqual([1, 2]);
  });

  it('moves a review to a new head commit', async () => {
    const stored = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 605);
      const review = await repository.insertReview(tx, reviewFor(prId, 1));
      await repository.updateReview(tx, review.id, {
        headSha: HEAD_TWO,
        round: 2,
        status: 'complete',
      });
      return repository.findReview(tx, review.id);
    });
    expect(stored?.headSha).toBe(HEAD_TWO);
    expect(stored?.round).toBe(2);
    expect(stored?.status).toBe('complete');
  });

  it('stores one finding per fingerprint and returns the existing one for a repeat', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 606);
      const review = await repository.insertReview(tx, reviewFor(prId, 1));
      const base = { reviewId: review.id, humanVerdict: null, verdictReason: null, posted: false };
      const first = await repository.insertFinding(tx, {
        ...base,
        finding: findingFor(1, HEAD_ONE),
      });
      const repeat = await repository.insertFinding(tx, {
        ...base,
        finding: findingFor(1, HEAD_ONE),
      });
      await repository.insertFinding(tx, { ...base, finding: findingFor(2, HEAD_ONE) });
      return { first, repeat, listed: await repository.listFindings(tx, review.id) };
    });
    expect(seen.repeat.id).toBe(seen.first.id);
    expect(seen.listed).toHaveLength(2);
    expect(seen.first.finding.headSha).toBe(HEAD_ONE);
    expect(seen.first.finding.policyVersion).toBe('policy-1');
  });

  it('marks open findings of another head stale and leaves current ones open', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 607);
      const review = await repository.insertReview(tx, reviewFor(prId, 1));
      const base = { reviewId: review.id, humanVerdict: null, verdictReason: null, posted: false };
      const old = await repository.insertFinding(tx, { ...base, finding: findingFor(1, HEAD_ONE) });
      const current = await repository.insertFinding(tx, {
        ...base,
        finding: findingFor(2, HEAD_TWO),
      });
      const changed = await markStaleForHead(tx, prId, HEAD_TWO);
      const again = await repository.markStaleForHead(tx, prId, HEAD_TWO);
      return {
        changed,
        again,
        old: await repository.findFinding(tx, old.id),
        current: await repository.findFinding(tx, current.id),
      };
    });
    expect(seen.changed).toBe(1);
    expect(seen.again).toBe(0);
    expect(seen.old?.finding.status).toBe('stale');
    expect(seen.current?.finding.status).toBe('open');
  });

  it('records a human verdict and the posted flag on a finding', async () => {
    const stored = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 608);
      const review = await repository.insertReview(tx, reviewFor(prId, 1));
      const finding = await repository.insertFinding(tx, {
        reviewId: review.id,
        finding: findingFor(1, HEAD_ONE),
        humanVerdict: null,
        verdictReason: null,
        posted: false,
      });
      await repository.updateFinding(tx, finding.id, {
        humanVerdict: 'false_positive',
        verdictReason: 'covered by a test',
        posted: true,
      });
      return repository.findFinding(tx, finding.id);
    });
    expect(stored?.humanVerdict).toBe('false_positive');
    expect(stored?.verdictReason).toBe('covered by a test');
    expect(stored?.posted).toBe(true);
  });

  it('rejects a verdict outside the allowed set', async () => {
    const failure = await failureOf(
      rolledBackAs('app', async (tx) => {
        const prId = await newPr(tx, 609);
        const review = await repository.insertReview(tx, reviewFor(prId, 1));
        const finding = await repository.insertFinding(tx, {
          reviewId: review.id,
          finding: findingFor(1, HEAD_ONE),
          humanVerdict: null,
          verdictReason: null,
          posted: false,
        });
        await repository.updateFinding(tx, finding.id, { humanVerdict: 'ignored' as never });
      }),
    );
    expect(failure?.failure.code).toBe('validation_failed');
  });

  it('stores fixer instructions and links the fixer step later', async () => {
    const seen = await rolledBackAs('app', async (tx) => {
      const prId = await newPr(tx, 610);
      const review = await repository.insertReview(tx, reviewFor(prId, 1));
      const instruction = await repository.insertInstruction(tx, {
        reviewId: review.id,
        body: 'rename the helper',
        classification: 'one_off_fix',
        fixerStepId: null,
      });
      await repository.updateInstruction(tx, instruction.id, {
        fixerStepId: '00000000-0000-4000-8000-0000000000aa',
      });
      return repository.listInstructions(tx, review.id);
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.fixerStepId).toBe('00000000-0000-4000-8000-0000000000aa');
    expect(seen[0]?.classification).toBe('one_off_fix');
  });
});

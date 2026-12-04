// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { LEARNING_ROUTES, LEARNING_V2_ROUTES } from '@ambrosio/schemas';

import { registerLearningRoutes, type LearningRouteDeps } from './learning.js';
import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildModuleHarness } from './route-test-support.js';

const PORT = 8805;
const CARD_ID = '018f1234-5678-7890-abcd-ef1234567831';
const SUSPENDED_ID = '018f1234-5678-7890-abcd-ef1234567832';
const DIGEST_ID = '018f1234-5678-7890-abcd-ef1234567833';
const NEXT_DUE = '2026-03-31T12:00:00.000Z';
const ANSWER = 'The retry budget is three attempts.';

type Fixture = {
  dreamOn: boolean;
  recalled: string[];
  reviewed: { id: string; rating: string }[];
};

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function buildDeps(fixture: Fixture): LearningRouteDeps {
  return {
    insights: {
      retrospectives: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      decideRetrospective: unused,
      studyItems: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      topics: () => Promise.resolve(ok({ items: [] })),
      digests: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      digestQuestions: (_ctx, input) =>
        input.params.id === DIGEST_ID
          ? Promise.resolve(
              ok({
                items: [
                  {
                    id: 'q1',
                    scope: 'billing',
                    text: 'Who owns refunds?',
                    audience: 'owner' as const,
                  },
                ],
              }),
            )
          : Promise.resolve(err(appError('not_found', 'digest not found'))),
      lessonCandidates: (_ctx, input) =>
        Promise.resolve(
          ok({
            items:
              input.query.status === 'archived'
                ? []
                : [
                    {
                      id: CARD_ID,
                      trigger: 'A migration fails in CI',
                      action: 'Run the migration locally first',
                      observedOutcome: 'The failure did not recur',
                      limits: null,
                      signalType: 'ci' as const,
                      authorityClass: 'synthetic' as const,
                      workItemIds: [],
                      positiveWorkItemIds: [],
                      episodeIds: [],
                      fromRetry: false,
                      passedHeldOutEval: false,
                      status: 'open' as const,
                      createdAt: '2026-03-28T12:00:00.000Z',
                    },
                  ],
            nextCursor: null,
          }),
        ),
      metrics: () =>
        Promise.resolve(
          ok({
            definitionOfReadyFirstTryShare: 0.5,
            reviewRoundsPerPr: 1.5,
            findingAcceptanceShare: 0.4,
            falsePositiveRatePerLens: {},
            claimsWithReferencesShare: 0.9,
            unitProposalAcceptanceRate: 0.6,
            staleUnitCount: 2,
            knowledgeGapsOpened: 3,
            knowledgeGapsClosed: 1,
          }),
        ),
    },
    cards: {
      due: () =>
        Promise.resolve(
          ok({
            items: [
              {
                id: CARD_ID,
                unitRef: 'retry-policy@r2',
                scope: 'billing',
                front: 'The retry budget is ____ attempts.',
                dueAt: '2026-03-28T12:00:00.000Z',
              },
            ],
          }),
        ),
      recall: (_ctx, input) => {
        if (input.params.id === SUSPENDED_ID) {
          return Promise.resolve(err(appError('not_found', 'card not found')));
        }
        fixture.recalled.push(input.params.id);
        return Promise.resolve(
          ok({
            id: input.params.id,
            unitRef: 'retry-policy@r2',
            front: 'The retry budget is ____ attempts.',
            back: ANSWER,
          }),
        );
      },
      review: (_ctx, input) => {
        if (!fixture.recalled.includes(input.params.id)) {
          return Promise.resolve(err(appError('conflict', 'recall the card before rating it')));
        }
        fixture.reviewed.push({ id: input.params.id, rating: input.body.rating });
        return Promise.resolve(ok({ id: input.params.id, nextDueAt: NEXT_DUE }));
      },
    },
    dreams: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      start: () =>
        fixture.dreamOn
          ? unused()
          : Promise.resolve(err(appError('toggle_off', 'dream.enabled is off'))),
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  fixture: Fixture;
}> {
  const fixture: Fixture = { dreamOn: false, recalled: [], reviewed: [] };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerLearningRoutes(scope, buildDeps(fixture));
  });
  return { app: harness.app, fixture };
}

describe('learning routes', () => {
  it('registers every learning table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, LEARNING_ROUTES, prefix);
      assertTableCoverage(app, LEARNING_V2_ROUTES, prefix);
    }
    expect(LEARNING_ROUTES).toHaveLength(10);
    await app.close();
  });

  it('lists due cards with fronts only and no answer', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/learning-cards/due',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    const item = response.json<{ items: Record<string, unknown>[] }>().items[0];
    expect(item).toMatchObject({ unitRef: 'retry-policy@r2', scope: 'billing' });
    expect(item).not.toHaveProperty('back');
    expect(response.body).not.toContain(ANSWER);
    await app.close();
  });

  it('reveals the answer only through the recall step', async () => {
    const { app, fixture } = await build();
    const recalled = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/learning-cards/${CARD_ID}/recall`,
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(recalled.statusCode).toBe(200);
    expect(recalled.json<{ back: string }>().back).toBe(ANSWER);
    expect(fixture.recalled).toEqual([CARD_ID]);

    const suspended = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/learning-cards/${SUSPENDED_ID}/recall`,
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(suspended.statusCode).toBe(404);
    await app.close();
  });

  it('returns the next due date for a review and rejects an unknown rating', async () => {
    const { app, fixture } = await build();
    await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/learning-cards/${CARD_ID}/recall`,
      headers: authHeaders(PORT),
      payload: {},
    });
    const reviewed = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/learning-cards/${CARD_ID}/review`,
      headers: authHeaders(PORT),
      payload: { rating: 'good' },
    });
    expect(reviewed.statusCode).toBe(200);
    expect(reviewed.json<{ nextDueAt: string }>().nextDueAt).toBe(NEXT_DUE);
    expect(fixture.reviewed).toEqual([{ id: CARD_ID, rating: 'good' }]);

    const invalid = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/learning-cards/${CARD_ID}/review`,
      headers: authHeaders(PORT),
      payload: { rating: 'perfect' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(fixture.reviewed).toHaveLength(1);
    await app.close();
  });

  it('accepts only the overnight, daily and weekly digest kinds', async () => {
    const { app } = await build();
    for (const kind of ['overnight', 'daily', 'weekly']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/v2/ws/ws-oss/digests?kind=${kind}`,
        headers: authHeaders(PORT),
      });
      expect(response.statusCode).toBe(200);
    }
    for (const url of ['/api/v2/ws/ws-oss/digests?kind=monthly', '/api/v2/ws/ws-oss/digests']) {
      const response = await app.inject({ method: 'GET', url, headers: authHeaders(PORT) });
      expect(response.statusCode).toBe(400);
    }
    await app.close();
  });

  it('answers toggle_off for a dream run while dreaming is off', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/dream-runs',
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('toggle_off');
    await app.close();
  });

  it('lists lesson candidates by status and rejects an unknown status', async () => {
    const { app } = await build();
    const open = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/lesson-candidates?status=open',
      headers: authHeaders(PORT),
    });
    expect(open.statusCode).toBe(200);
    expect(open.json<{ items: { authorityClass: string }[] }>().items[0]?.authorityClass).toBe(
      'synthetic',
    );
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/lesson-candidates?status=deleted',
      headers: authHeaders(PORT),
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('serves the capped gap questions of a digest and answers 404 for an unknown digest', async () => {
    const { app } = await build();
    const found = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/digests/${DIGEST_ID}/questions`,
      headers: authHeaders(PORT),
    });
    expect(found.statusCode).toBe(200);
    expect(found.json<{ items: { audience: string }[] }>().items).toHaveLength(1);
    const missing = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/digests/${CARD_ID}/questions`,
      headers: authHeaders(PORT),
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('returns only the owner local metrics', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/metrics',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ staleUnitCount: number }>().staleUnitCount).toBe(2);
    await app.close();
  });
});

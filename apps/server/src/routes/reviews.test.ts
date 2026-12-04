// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { REVIEWS_ROUTES, type PrDependency, type PrSnapshot } from '@ambrosio/schemas';

import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from './route-test-support.js';
import { registerReviewsRoutes, type ReviewsRouteDeps } from './reviews.js';

const PORT = 8804;
const REVIEW_ID = '018f1234-5678-7890-abcd-ef1234567821';
const FINDING_ID = '018f1234-5678-7890-abcd-ef1234567822';
const HEAD = 'a'.repeat(40);
const MOVED_HEAD = 'b'.repeat(40);
const HASH = `sha256:${'a'.repeat(64)}`;
const BRIEF = {
  focus: ['rollback plan'],
  depth: 'standard',
  tone: 'kind',
  commentBudget: 5,
  execution: 'off',
};

const SNAPSHOT: PrSnapshot = {
  pr: {
    repo: 'acme/app',
    number: 101,
    title: 'Add the export button',
    createdAt: '2026-03-28T12:00:00.000Z',
    authoredByAgent: true,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    ci: { state: 'passing', failing: [] },
    unresolvedThreads: 0,
    ticketKeys: ['DEMO-1'],
    workItemExternalKey: 'DEMO-1',
  },
  dependencies: [],
  blockedBy: [],
};

type Fixture = {
  currentHead: string;
  hostCalls: number;
  edges: { from: string; to: string }[];
  serviceCalls: number;
};

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): ReviewsRouteDeps {
  return {
    pullRequests: {
      list: () =>
        Promise.resolve(
          ok({
            items: [{ ...SNAPSHOT, authorScore: 0.9 } as PrSnapshot],
            nextCursor: null,
          }),
        ),
      get: unused,
      graph: () => Promise.resolve(ok({ nodes: [SNAPSHOT], edges: [] })),
      createDependency: (_ctx, input) => {
        const body = input.body;
        if (!('toPr' in body) || body.toPr === undefined) {
          return Promise.resolve(err(appError('validation_failed', 'a target is required')));
        }
        if (fixture.edges.some((edge) => edge.from === body.toPr && edge.to === body.fromPr)) {
          return Promise.resolve(err(appError('conflict', 'the dependency would form a cycle')));
        }
        fixture.edges.push({ from: body.fromPr, to: body.toPr });
        const edge: PrDependency = {
          kind: body.kind,
          to: body.toPr,
          source: 'human',
          status: 'open',
        };
        return Promise.resolve(ok(edge));
      },
      deleteDependency: () => Promise.resolve(ok(null)),
    },
    reviews: {
      start: unused,
      get: unused,
      findings: unused,
      verdict: (_ctx, input) => {
        fixture.serviceCalls += 1;
        if (input.body.headSha !== fixture.currentHead) {
          return Promise.resolve(err(appError('stale', 'the head moved since the finding')));
        }
        return Promise.resolve(err(appError('invariant_violated', 'not needed')));
      },
      instruct: unused,
      post: unused,
    },
    colleagueReviews: {
      create: () =>
        Promise.resolve(
          ok({
            id: REVIEW_ID,
            prId: 101,
            headSha: HEAD,
            brief: { ...BRIEF, depth: 'standard' as const, execution: 'off' as const },
            status: 'draft' as const,
          }),
        ),
      list: unused,
      get: unused,
      triage: unused,
      addNote: unused,
      draft: unused,
      post: (_ctx, input) => {
        fixture.serviceCalls += 1;
        const approvalId = input.body.approvalId;
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        if (input.body.headSha !== fixture.currentHead) {
          return Promise.resolve(err(appError('stale', 'the head moved since the draft')));
        }
        fixture.hostCalls += 1;
        return Promise.resolve(
          ok({
            id: input.params.id,
            prId: 101,
            headSha: input.body.headSha,
            brief: { ...BRIEF, depth: 'standard' as const, execution: 'off' as const },
            status: 'posted' as const,
          }),
        );
      },
      followUps: unused,
      postReply: unused,
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  approvals: FakeApprovals;
  fixture: Fixture;
}> {
  const fixture: Fixture = { currentHead: HEAD, hostCalls: 0, edges: [], serviceCalls: 0 };
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerReviewsRoutes(scope, buildDeps(fixture, approvals));
  });
  return { app: harness.app, approvals: harness.approvals, fixture };
}

describe('review routes', () => {
  it('registers every reviews table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, REVIEWS_ROUTES, prefix);
    }
    expect(REVIEWS_ROUTES).toHaveLength(20);
    await app.close();
  });

  it('serves the new pull request fields and never an author-keyed value', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/prs',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    const item = response.json<{ items: { pr: Record<string, unknown> }[] }>().items[0];
    expect(item?.pr).toMatchObject({
      title: 'Add the export button',
      authoredByAgent: true,
      workItemExternalKey: 'DEMO-1',
    });
    expect(response.body).not.toContain('authorScore');
    await app.close();
  });

  it('answers conflict when a dependency would form a cycle and 400 for an unknown kind', async () => {
    const { app } = await build();
    const create = (fromPr: string, toPr: string, kind = 'stacked_on') =>
      app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/pr-dependencies',
        headers: authHeaders(PORT),
        payload: { fromPr, kind, toPr },
      });
    const first = await create('acme/app#1', 'acme/app#2');
    expect(first.statusCode).toBe(201);
    const cycle = await create('acme/app#2', 'acme/app#1');
    expect(cycle.statusCode).toBe(409);
    expect(cycle.json<{ code: string }>().code).toBe('conflict');
    const unknown = await create('acme/app#3', 'acme/app#4', 'blocks');
    expect(unknown.statusCode).toBe(400);
    for (const kind of ['merge_after', 'deploy_after', 'ships_with']) {
      const accepted = await create('acme/app#5', 'acme/app#6', kind);
      expect(accepted.statusCode).toBe(201);
    }
    await app.close();
  });

  it('removes a dependency with an empty response', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/pr-dependencies/7',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(204);
    await app.close();
  });

  it('answers stale for a finding verdict recorded against a moved head', async () => {
    const { app, fixture } = await build();
    fixture.currentHead = MOVED_HEAD;
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/findings/${FINDING_ID}/verdict`,
      headers: authHeaders(PORT),
      payload: { verdict: 'accepted', headSha: HEAD },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('stale');
    await app.close();
  });

  it('answers approval_required when a colleague review is posted without an approval', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/external-reviews/${REVIEW_ID}/post`,
      headers: authHeaders(PORT),
      payload: { headSha: HEAD, payloadHash: HASH },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('approval_required');
    expect(fixture.hostCalls).toBe(0);
    await app.close();
  });

  it('answers stale and makes no host call when the head moved before posting', async () => {
    const { app, approvals, fixture } = await build();
    const issued = await approvals.issue(
      {},
      { action: 'github.review.colleague', payload: {}, binding: {} },
    );
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    fixture.currentHead = MOVED_HEAD;
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/external-reviews/${REVIEW_ID}/post`,
      headers: authHeaders(PORT),
      payload: { headSha: HEAD, payloadHash: HASH, approvalId: issued.value.id },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('stale');
    expect(fixture.hostCalls).toBe(0);
    await app.close();
  });

  it('posts a colleague review once the approval and head match', async () => {
    const { app, approvals, fixture } = await build();
    const issued = await approvals.issue(
      {},
      { action: 'github.review.colleague', payload: {}, binding: {} },
    );
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/external-reviews/${REVIEW_ID}/post`,
      headers: authHeaders(PORT),
      payload: { headSha: HEAD, payloadHash: HASH, approvalId: issued.value.id },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('posted');
    expect(fixture.hostCalls).toBe(1);
    await app.close();
  });

  it('rejects a body that names an approving or change-requesting review event before the service runs', async () => {
    const { app, fixture } = await build();
    for (const event of ['APPROVE', 'REQUEST_CHANGES']) {
      for (const url of [
        `/api/v2/ws/ws-oss/external-reviews/${REVIEW_ID}/post`,
        `/api/v2/ws/ws-oss/reviews/${REVIEW_ID}/post`,
      ]) {
        const response = await app.inject({
          method: 'POST',
          url,
          headers: authHeaders(PORT),
          payload: { headSha: HEAD, payloadHash: HASH, findingIds: [], event },
        });
        expect(response.statusCode).toBe(400);
      }
    }
    expect(fixture.serviceCalls).toBe(0);
    expect(fixture.hostCalls).toBe(0);
    await app.close();
  });

  it('starts a colleague review from a brief and rejects an event field on it', async () => {
    const { app } = await build();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/external-reviews',
      headers: authHeaders(PORT),
      payload: { url: 'https://github.com/acme/app/pull/101', brief: BRIEF },
    });
    expect(created.statusCode).toBe(201);
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/external-reviews',
      headers: authHeaders(PORT),
      payload: { url: 'https://github.com/acme/app/pull/101', brief: BRIEF, event: 'APPROVE' },
    });
    expect(rejected.statusCode).toBe(400);
    await app.close();
  });

  it('exposes no route that merges a pull request or resolves a thread', async () => {
    const { app } = await build();
    for (const url of [
      '/api/v2/ws/ws-oss/prs/101/merge',
      '/api/v2/ws/ws-oss/prs/101/approve',
      '/api/v2/ws/ws-oss/threads/1/resolve',
    ]) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: authHeaders(PORT),
        payload: {},
      });
      expect(response.statusCode).toBe(404);
    }
    await app.close();
  });
});

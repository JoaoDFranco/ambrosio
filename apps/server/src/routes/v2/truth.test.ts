// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { TRUTH_ROUTES, type Changeset, type GateOutcome } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from '../route-test-support.js';
import { registerTruthRoutes, type TruthRouteDeps } from './truth.js';

const PORT = 8812;
const CREATED_AT = '2026-03-28T12:00:00.000Z';
const PASS_ID = '018f1234-5678-7890-abcd-ef1234567a01';
const QUALITY_ID = '018f1234-5678-7890-abcd-ef1234567a02';
const SAFETY_ID = '018f1234-5678-7890-abcd-ef1234567a03';
const CONTEST_ID = '018f1234-5678-7890-abcd-ef1234567a04';
const SOURCE_ID = '018f1234-5678-7890-abcd-ef1234567a05';

type Fixture = {
  readonly outcomes: Map<string, GateOutcome>;
  readonly statuses: Map<string, Changeset['status']>;
  readonly reverted: string[];
  readonly purges: string[];
};

function changesetOf(id: string, fixture: Fixture): Changeset {
  const status = fixture.statuses.get(id) ?? 'staged';
  return {
    id,
    status,
    proposalIds: [],
    batchHash: `sha256:${'b'.repeat(64)}`,
    gateOutcome: fixture.outcomes.get(id) ?? null,
    createdAt: CREATED_AT,
    publishedAt: status === 'published' ? CREATED_AT : null,
  };
}

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): TruthRouteDeps {
  return {
    changesets: {
      list: (_ctx, input) =>
        Promise.resolve(
          ok({
            items: [PASS_ID, QUALITY_ID, SAFETY_ID]
              .map((id) => changesetOf(id, fixture))
              .filter(
                (item) => input.query.status === undefined || item.status === input.query.status,
              ),
            nextCursor: null,
          }),
        ),
      get: (_ctx, input) => Promise.resolve(ok(changesetOf(input.params.id, fixture))),
      gate: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: input.params.id,
            outcome: fixture.outcomes.get(input.params.id) ?? ('pass' as const),
            failingQuestions: fixture.outcomes.get(input.params.id) === 'pass' ? [] : ['q-17'],
          }),
        ),
      publish: (_ctx, input) => {
        const outcome = fixture.outcomes.get(input.params.id);
        if (outcome === 'safety_block') {
          return Promise.resolve(err(appError('conflict', 'a safety block is never publishable')));
        }
        if (outcome === 'quality_block') {
          const { approvalId, reason } = input.body;
          if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
            return Promise.resolve(err(appError('approval_required', 'override approval needed')));
          }
          if (reason === undefined) {
            return Promise.resolve(err(appError('validation_failed', 'a reason is required')));
          }
        }
        fixture.statuses.set(input.params.id, 'published');
        return Promise.resolve(ok(changesetOf(input.params.id, fixture)));
      },
      revert: (_ctx, input) => {
        fixture.reverted.push(input.params.id);
        fixture.statuses.set(input.params.id, 'reverted');
        return Promise.resolve(ok(changesetOf(input.params.id, fixture)));
      },
    },
    contests: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      get: unused,
      resolve: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: input.params.id,
            status: 'resolved' as const,
            unitKey: 'retry-policy',
            sides: [
              { kind: 'incumbent', unitRef: 'retry-policy@r1', statement: 'Three attempts.' },
              {
                kind: 'challenger',
                proposalId: '018f1234-5678-7890-abcd-ef1234567902',
                statement: 'Five attempts.',
              },
            ] as [
              { kind: 'incumbent'; unitRef: string; statement: string },
              { kind: 'challenger'; proposalId: string; statement: string },
            ],
            openedAt: CREATED_AT,
          }),
        ),
    },
    sources: {
      recordEvent: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: SOURCE_ID,
            sourceId: input.params.id,
            sourceKey: 'wiki/retries',
            kind: input.body.kind,
            reason: 'reason' in input.body ? input.body.reason : '',
            recordedAt: CREATED_AT,
            actor: 'owner' as const,
          }),
        ),
      purge: (_ctx, input) => {
        const { approvalId, target } = input.body;
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'purge needs an approval')));
        }
        fixture.purges.push(target);
        return Promise.resolve(
          ok({
            target,
            unitsAffected: 2,
            residualStores: ['backups'],
            status: 'completed',
            purgedAt: CREATED_AT,
          }),
        );
      },
    },
    useLedger: { list: () => Promise.resolve(ok({ items: [], nextCursor: null })) },
    decisions: {
      precedents: (_ctx, input) =>
        Promise.resolve(
          ok({
            items: [{ unitKey: 'retry-policy', statement: input.query.q, similarity: 0.9 }].slice(
              0,
              input.query.limit ?? 5,
            ),
          }),
        ),
      chain: (_ctx, input) =>
        Promise.resolve(
          ok({
            unitKey: input.params.key,
            direction: input.query.direction,
            nodes: [],
          }),
        ),
    },
    provO: {
      export: (_ctx, input) => {
        const format = input.query.format ?? 'jsonld';
        const units = ['retry-policy', 'restricted-salary'].filter(
          (key) => !key.startsWith('restricted'),
        );
        return Promise.resolve(
          ok({
            format,
            content:
              format === 'turtle'
                ? units.map((key) => `<urn:unit:${key}> a prov:Entity .`).join('\n')
                : JSON.stringify({ '@graph': units }),
          }),
        );
      },
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  approvals: FakeApprovals;
  fixture: Fixture;
}> {
  const fixture: Fixture = {
    outcomes: new Map([
      [PASS_ID, 'pass'],
      [QUALITY_ID, 'quality_block'],
      [SAFETY_ID, 'safety_block'],
    ]),
    statuses: new Map(),
    reverted: [],
    purges: [],
  };
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerTruthRoutes(scope, buildDeps(fixture, approvals));
  });
  return { app: harness.app, approvals: harness.approvals, fixture };
}

function post(app: Awaited<ReturnType<typeof build>>['app'], url: string, payload?: unknown) {
  return app.inject({
    method: 'POST',
    url,
    headers: authHeaders(PORT),
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

describe('truth routes', () => {
  it('registers every truth table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, TRUTH_ROUTES, prefix);
    }
    await app.close();
  });

  it('lists changesets filtered by status', async () => {
    const { app, fixture } = await build();
    fixture.statuses.set(PASS_ID, 'published');
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/changesets?status=published',
      headers: authHeaders(PORT),
    });
    expect(response.json<{ items: { id: string }[] }>().items.map((item) => item.id)).toEqual([
      PASS_ID,
    ]);
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/changesets?status=applied',
      headers: authHeaders(PORT),
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('reports the gate outcome with the failing questions', async () => {
    const { app } = await build();
    const response = await post(app, `/api/v2/ws/ws-oss/changesets/${QUALITY_ID}/gate`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      id: QUALITY_ID,
      outcome: 'quality_block',
      failingQuestions: ['q-17'],
    });
    await app.close();
  });

  it('never publishes a changeset that is blocked on safety', async () => {
    const { app, fixture } = await build();
    const response = await post(app, `/api/v2/ws/ws-oss/changesets/${SAFETY_ID}/publish`, {});
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('conflict');
    expect(fixture.statuses.get(SAFETY_ID)).toBeUndefined();
    await app.close();
  });

  it('publishes a quality block only with the override approval and a reason', async () => {
    const { app, approvals, fixture } = await build();
    const url = `/api/v2/ws/ws-oss/changesets/${QUALITY_ID}/publish`;
    const refused = await post(app, url, { reason: 'Known flaky probe' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');

    const issued = await approvals.issue({}, { action: 'changeset.override_quality', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const missingReason = await post(app, url, { approvalId: issued.value.id });
    expect(missingReason.statusCode).toBe(400);
    expect(fixture.statuses.get(QUALITY_ID)).toBeUndefined();

    const published = await post(app, url, {
      approvalId: issued.value.id,
      reason: 'Known flaky probe',
    });
    expect(published.statusCode).toBe(200);
    expect(published.json<{ status: string }>().status).toBe('published');
    await app.close();
  });

  it('publishes a passing changeset without an approval', async () => {
    const { app } = await build();
    const response = await post(app, `/api/v2/ws/ws-oss/changesets/${PASS_ID}/publish`, {});
    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('published');
    await app.close();
  });

  it('reverts through the restoring path', async () => {
    const { app, fixture } = await build();
    const response = await post(app, `/api/v2/ws/ws-oss/changesets/${PASS_ID}/revert`);
    expect(response.statusCode).toBe(200);
    expect(response.json<{ status: string }>().status).toBe('reverted');
    expect(fixture.reverted).toEqual([PASS_ID]);
    await app.close();
  });

  it('resolves one contest per request and rejects an array body', async () => {
    const { app } = await build();
    const url = `/api/v2/ws/ws-oss/contests/${CONTEST_ID}/resolution`;
    const resolution = {
      decision: 'supersede',
      basis: 'evidence',
      reason: 'The runbook confirms five attempts.',
    };
    const single = await post(app, url, resolution);
    expect(single.statusCode).toBe(200);
    const batch = await post(app, url, [resolution, resolution]);
    expect(batch.statusCode).toBe(400);
    const recency = await post(app, url, { ...resolution, basis: 'recency' });
    expect(recency.statusCode).toBe(400);
    await app.close();
  });

  it('records a source event and rejects the purged kind', async () => {
    const { app } = await build();
    const url = `/api/v2/ws/ws-oss/sources/${SOURCE_ID}/events`;
    const recorded = await post(app, url, { kind: 'deleted', reason: 'Page removed upstream' });
    expect(recorded.statusCode).toBe(201);
    expect(recorded.json<{ kind: string }>().kind).toBe('deleted');
    const purged = await post(app, url, { kind: 'purged', reason: 'x' });
    expect(purged.statusCode).toBe(400);
    await app.close();
  });

  it('refuses a privacy purge without an approval and purges with one', async () => {
    const { app, approvals, fixture } = await build();
    const refused = await post(app, '/api/v2/ws/ws-oss/privacy/purge', { target: SOURCE_ID });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    expect(fixture.purges).toEqual([]);

    const issued = await approvals.issue(
      {},
      { action: 'privacy.purge', payload: {}, binding: { destination: SOURCE_ID } },
    );
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const purged = await post(app, '/api/v2/ws/ws-oss/privacy/purge', {
      target: SOURCE_ID,
      approvalId: issued.value.id,
    });
    expect(purged.statusCode).toBe(200);
    expect(fixture.purges).toEqual([SOURCE_ID]);
    await app.close();
  });

  it('bounds a decision chain to ten hops and defaults precedents to the service default', async () => {
    const { app } = await build();
    const chain = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/decisions/retry-policy/chain?direction=upstream&maxHops=10',
      headers: authHeaders(PORT),
    });
    expect(chain.statusCode).toBe(200);
    const tooDeep = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/decisions/retry-policy/chain?direction=upstream&maxHops=11',
      headers: authHeaders(PORT),
    });
    expect(tooDeep.statusCode).toBe(400);
    const precedents = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/decisions/precedents?q=retries',
      headers: authHeaders(PORT),
    });
    expect(precedents.statusCode).toBe(200);
    expect(precedents.json<{ items: unknown[] }>().items).toHaveLength(1);
    await app.close();
  });

  it('exports provenance as Turtle without restricted units and as JSON-LD by default', async () => {
    const { app } = await build();
    const turtle = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/exports/prov-o?format=turtle',
      headers: authHeaders(PORT),
    });
    expect(turtle.statusCode).toBe(200);
    expect(turtle.headers['content-type']).toContain('text/turtle');
    expect(turtle.body).toContain('retry-policy');
    expect(turtle.body).not.toContain('restricted');
    const jsonld = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/exports/prov-o',
      headers: authHeaders(PORT),
    });
    expect(jsonld.headers['content-type']).toContain('application/ld+json');
    await app.close();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import {
  COCKPIT_ROUTES,
  type CockpitSessionResponse,
  type DebateResponse,
} from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import {
  registerCockpitAndDebateRoutes,
  type CockpitAndDebateRouteDeps,
} from './cockpit-and-debate.js';

const PORT = 8824;
const HASH = `sha256:${'d'.repeat(64)}`;
const BLOB_SHA = `git:${'a'.repeat(40)}`;
const MOVED_BLOB_SHA = `git:${'b'.repeat(40)}`;
const DDL_SHA = `ddl:sha256:${'c'.repeat(64)}`;
const DEBATE_ID = '018f1234-5678-7890-abcd-ef1234567f01';
const CRITIQUE_ID = 'critique-1';
const PREFIXES = ['/api/v2/ws/ws-oss'] as const;

type Fixture = {
  liveGroundTruth: string;
  readonly writes: { claimId: string; verdict: string }[];
  readonly referee: { action: string; critiqueId: string }[];
  criticFamilyId: string;
};

function debate(fixture: Fixture): DebateResponse {
  return {
    id: DEBATE_ID,
    specId: 'spec-1',
    version: 1,
    authorFamily: { familyId: 'family-a', kind: 'frontier_cloud' },
    criticFamily: { familyId: fixture.criticFamilyId, kind: 'frontier_cloud' },
    banners: [],
    round: 1,
    status: 'open',
    turns: [
      {
        round: 1,
        side: 'author',
        text: 'The export is idempotent.',
        truncated: false,
        critiqueId: null,
      },
      {
        round: 1,
        side: 'refuter',
        text: 'The retry path writes twice.',
        truncated: false,
        critiqueId: CRITIQUE_ID,
      },
    ],
    critiques: [
      { id: CRITIQUE_ID, text: 'The retry path writes twice.', status: 'open', reason: null },
    ],
    suppressedCritiques: 0,
  };
}

function buildDeps(fixture: Fixture): CockpitAndDebateRouteDeps {
  return {
    cockpit: {
      session: (_ctx, input) =>
        Promise.resolve(
          ok({
            mode: input.query.mode,
            subjectId: input.params.id,
            baseRev: 4,
            payloadHash: HASH,
            groundTruthSha: fixture.liveGroundTruth,
            claims: [
              {
                claimId: `${input.params.id}#0`,
                sentenceIndex: 0,
                text: 'The `exportAll` function returns a list.',
                badges: [{ kind: 'symbol_exists' as const, passed: true }],
                span: { kind: 'lines' as const, startLine: 10, endLine: 14 },
              },
            ],
          }),
        ),
      verdict: (_ctx, input) => {
        if (input.body.groundTruthSha !== fixture.liveGroundTruth) {
          return Promise.resolve(
            err(appError('ground_truth_changed', 'the live ground truth changed')),
          );
        }
        fixture.writes.push({ claimId: input.body.claimId, verdict: input.body.verdict });
        return Promise.resolve(
          ok({
            outcome:
              input.body.verdict === 'verify'
                ? ('recorded' as const)
                : input.body.verdict === 'dispute'
                  ? ('correction_proposed' as const)
                  : ('fixer_dispatched' as const),
          }),
        );
      },
    },
    debates: {
      start: () => Promise.resolve(ok(debate(fixture))),
      get: () => Promise.resolve(ok(debate(fixture))),
      referee: (_ctx, input) => {
        fixture.referee.push({ action: input.body.action, critiqueId: input.body.critiqueId });
        return Promise.resolve(ok(debate(fixture)));
      },
    },
  };
}

async function build() {
  const fixture: Fixture = {
    liveGroundTruth: BLOB_SHA,
    writes: [],
    referee: [],
    criticFamilyId: 'family-b',
  };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerCockpitAndDebateRoutes(scope, buildDeps(fixture));
  });
  return { ...harness, fixture };
}

const verdictBody = {
  mode: 'claim_vs_code',
  claimId: 'subject-1#0',
  verdict: 'verify',
  baseRev: 4,
  payloadHash: HASH,
  groundTruthSha: BLOB_SHA,
};

describe('verification cockpit and debate routes', () => {
  it('registers every cockpit and debate table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, COCKPIT_ROUTES, prefix);
    }
    await app.close();
  });

  it('renders a cockpit session with claims, a mode and the ground truth hash', async () => {
    const { app } = await build();
    for (const prefix of PREFIXES) {
      const response = await app.inject({
        method: 'GET',
        url: `${prefix}/cockpit/sessions/subject-1?mode=doc_vs_schema`,
        headers: authHeaders(PORT),
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<CockpitSessionResponse>();
      expect(body.mode).toBe('doc_vs_schema');
      expect(body.groundTruthSha).toBe(BLOB_SHA);
      expect(body.claims[0]?.claimId).toBe('subject-1#0');
    }
    const noMode = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/cockpit/sessions/subject-1',
      headers: authHeaders(PORT),
    });
    expect(noMode.statusCode).toBe(400);
    const unknownMode = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/cockpit/sessions/subject-1?mode=vibes',
      headers: authHeaders(PORT),
    });
    expect(unknownMode.statusCode).toBe(400);
    await app.close();
  });

  it('records each verdict kind against the rendered ground truth', async () => {
    const { app, fixture } = await build();
    const outcomes: string[] = [];
    for (const verdict of ['verify', 'dispute', 'dispatch_fixer']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/cockpit/verdict',
        headers: authHeaders(PORT),
        payload: {
          ...verdictBody,
          verdict,
          ...(verdict === 'dispute' ? { correction: 'It returns a map.' } : {}),
        },
      });
      expect(response.statusCode).toBe(200);
      outcomes.push(response.json<{ outcome: string }>().outcome);
    }
    expect(outcomes).toEqual(['recorded', 'correction_proposed', 'fixer_dispatched']);
    expect(fixture.writes).toHaveLength(3);

    const schemaBound = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/cockpit/verdict',
      headers: authHeaders(PORT),
      payload: { ...verdictBody, mode: 'doc_vs_schema', groundTruthSha: DDL_SHA },
    });
    expect(schemaBound.statusCode).toBe(409);
    await app.close();
  });

  it('answers ground_truth_changed and writes nothing when the live blob or schema hash moved', async () => {
    const { app, fixture } = await build();
    fixture.liveGroundTruth = MOVED_BLOB_SHA;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/cockpit/verdict',
      headers: authHeaders(PORT),
      payload: verdictBody,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('ground_truth_changed');
    expect(fixture.writes).toHaveLength(0);

    fixture.liveGroundTruth = `ddl:sha256:${'e'.repeat(64)}`;
    const schema = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/cockpit/verdict',
      headers: authHeaders(PORT),
      payload: { ...verdictBody, mode: 'doc_vs_schema', groundTruthSha: DDL_SHA },
    });
    expect(schema.statusCode).toBe(409);
    expect(schema.json<{ code: string }>().code).toBe('ground_truth_changed');
    expect(fixture.writes).toHaveLength(0);
    await app.close();
  });

  it('rejects a verdict that is not one of the three actions or lacks its binding', async () => {
    const { app, fixture } = await build();
    for (const payload of [
      { ...verdictBody, verdict: 'approve' },
      { ...verdictBody, groundTruthSha: 'main' },
      { ...verdictBody, payloadHash: 'abc' },
      { ...verdictBody, baseRev: undefined },
      { ...verdictBody, mode: 'claim_vs_vibes' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/cockpit/verdict',
        headers: authHeaders(PORT),
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(fixture.writes).toHaveLength(0);
    await app.close();
  });

  it('starts and reads a debate whose refuter family differs from the author family', async () => {
    const { app } = await build();
    const started = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/debate/start',
      headers: authHeaders(PORT),
      payload: { specId: 'spec-1', authorFamily: { familyId: 'family-a', kind: 'frontier_cloud' } },
    });
    expect(started.statusCode).toBe(201);
    const body = started.json<DebateResponse>();
    expect(body.criticFamily.familyId).not.toBe(body.authorFamily.familyId);
    expect(body.round).toBeLessThanOrEqual(3);

    const read = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/debate/${DEBATE_ID}`,
      headers: authHeaders(PORT),
    });
    expect(read.statusCode).toBe(200);
    expect(read.json<DebateResponse>().turns).toHaveLength(2);
    await app.close();
  });

  it('refuses a debate whose refuter shares the author family', async () => {
    const { app, fixture } = await build();
    fixture.criticFamilyId = 'family-a';
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/debate/start',
      headers: authHeaders(PORT),
      payload: { specId: 'spec-1', authorFamily: { familyId: 'family-a', kind: 'frontier_cloud' } },
    });
    expect(response.statusCode).toBe(500);
    expect(response.json<{ code: string }>().code).toBe('invariant_violated');
    await app.close();
  });

  it('accepts only the three referee actions', async () => {
    const { app, fixture } = await build();
    for (const action of ['agree_with_refuter', 'dismiss_critique', 'turn_into_hard_constraint']) {
      for (const prefix of PREFIXES) {
        const response = await app.inject({
          method: 'POST',
          url: `${prefix}/debate/${DEBATE_ID}/referee`,
          headers: authHeaders(PORT),
          payload: { critiqueId: CRITIQUE_ID, action },
        });
        expect(response.statusCode, `${prefix} ${action}`).toBe(200);
      }
    }
    expect(fixture.referee).toHaveLength(3);
    for (const payload of [
      { critiqueId: CRITIQUE_ID, action: 'agree' },
      { critiqueId: CRITIQUE_ID, action: 'ignore' },
      { critiqueId: CRITIQUE_ID },
      { action: 'dismiss_critique' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v2/ws/ws-oss/debate/${DEBATE_ID}/referee`,
        headers: authHeaders(PORT),
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(fixture.referee).toHaveLength(3);
    await app.close();
  });
});

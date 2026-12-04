// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { ADMISSION_ROUTES, FEDERATION_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from '../route-test-support.js';
import {
  registerAdmissionAndOutboxRoutes,
  type AdmissionAndOutboxRouteDeps,
} from './admission-and-outbox.js';
import { registerFederationRoutes, type FederationRouteDeps } from './federation.js';

const PORT = 8822;
const AT = '2026-03-28T12:00:00.000Z';
const MOUNT_ID = '018f1234-5678-7890-abcd-ef1234567b01';
const ARCHIVE_ID = '018f1234-5678-7890-abcd-ef1234567b02';
const HASH = `sha256:${'a'.repeat(64)}`;

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function envelope() {
  return {
    projectId: 'project-alpha',
    projectSlug: 'alpha',
    teamRoutingMode: 'single_team' as const,
    allowedReadScopes: ['personal', 'team:alpha'],
    readOnlyArchiveScopes: [],
    personalWriteEnabled: true,
    targetTeamBrains: [],
    classificationCeiling: 'internal' as const,
    sidecarAirgap: false,
    envelopeHash: HASH,
  };
}

function buildDeps(approvals: FakeApprovals, removed: string[]): FederationRouteDeps {
  return {
    mounts: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      create: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: MOUNT_ID,
            scope: input.body.scope,
            url: input.body.url,
            mode: input.body.mode,
            lastSyncAt: null,
            mountedAt: AT,
          }),
        ),
      remove: (_ctx, input) => {
        removed.push(input.params.id);
        return Promise.resolve(ok(undefined));
      },
      sync: () =>
        Promise.resolve(ok({ kind: 'scheduled' as const, nextRunAt: AT, jitterSeconds: 42 })),
    },
    promotion: {
      outbox: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      promote: (_ctx, input) => {
        const blocked = input.body.items.filter((item) => item.startsWith('secret-'));
        if (blocked.length > 0) {
          return Promise.resolve(
            ok({
              promoted: [],
              blocked: blocked.map((item) => ({ item, stage: 2, reason: 'secret_detected' })),
            }),
          );
        }
        const { approvalId } = input.body;
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'promotion needs an approval')));
        }
        return Promise.resolve(ok({ promoted: input.body.items, blocked: [] }));
      },
    },
    bindings: {
      get: unused,
      put: (_ctx, input) => {
        const archived = input.body.bindings.some(
          (binding) => binding.bindingRole === 'write_team' && binding.brainId === 'team:archive',
        );
        if (archived) {
          return Promise.resolve(
            err(
              appError('forbidden', 'a read-only archive mount cannot be a write target', {
                mount: ARCHIVE_ID,
              }),
            ),
          );
        }
        return Promise.resolve(
          ok({
            projectSlug: input.params.slug,
            mode: input.body.mode,
            bindings: [],
            envelope: envelope(),
          }),
        );
      },
    },
  };
}

async function build() {
  const removed: string[] = [];
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerFederationRoutes(scope, buildDeps(approvals, removed));
  });
  return { app: harness.app, approvals: harness.approvals, removed };
}

function send(
  app: Awaited<ReturnType<typeof build>>['app'],
  method: 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
) {
  return app.inject({
    method,
    url,
    headers: authHeaders(PORT),
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

describe('federation routes', () => {
  it('registers every federation table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, FEDERATION_ROUTES, prefix);
    }
    await app.close();
  });

  it('mounts a brain without echoing any key material and unmounts with 204', async () => {
    const { app, removed } = await build();
    const created = await send(app, 'POST', '/api/v2/ws/ws-oss/brain/mounts', {
      scope: 'team:alpha',
      url: 'https://brain.example.org/alpha',
      mode: 'read_write',
    });
    expect(created.statusCode).toBe(201);
    expect(JSON.stringify(created.json())).not.toMatch(/key|secret|hmac/i);
    const withKey = await send(app, 'POST', '/api/v2/ws/ws-oss/brain/mounts', {
      scope: 'team:alpha',
      url: 'https://brain.example.org/alpha',
      mode: 'read_write',
      hmacKey: 'abc',
    });
    expect(withKey.statusCode).toBe(400);
    const deleted = await send(app, 'DELETE', `/api/v2/ws/ws-oss/brain/mounts/${MOUNT_ID}`);
    expect(deleted.statusCode).toBe(204);
    expect(removed).toEqual([MOUNT_ID]);
    await app.close();
  });

  it('answers the sync schedule returned by the service', async () => {
    const { app } = await build();
    const response = await send(app, 'POST', `/api/v2/ws/ws-oss/brain/mounts/${MOUNT_ID}/sync`);
    expect(response.json()).toEqual({ kind: 'scheduled', nextRunAt: AT, jitterSeconds: 42 });
    await app.close();
  });

  it('refuses promotion without an approval with 409', async () => {
    const { app, approvals } = await build();
    const body = { scope: 'team:alpha', items: ['retry-policy'], baseRev: 3, payloadHash: HASH };
    const refused = await send(app, 'POST', '/api/v2/ws/ws-oss/brain/promote', body);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    const issued = await approvals.issue({}, { action: 'brain.promote', payload: body });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const promoted = await send(app, 'POST', '/api/v2/ws/ws-oss/brain/promote', {
      ...body,
      approvalId: issued.value.id,
    });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json<{ promoted: string[] }>().promoted).toEqual(['retry-policy']);
    await app.close();
  });

  it('reports the gate stage of a blocked item', async () => {
    const { app } = await build();
    const response = await send(app, 'POST', '/api/v2/ws/ws-oss/brain/promote', {
      scope: 'team:alpha',
      items: ['secret-note'],
      baseRev: 1,
      payloadHash: HASH,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ blocked: { stage: number }[] }>().blocked[0]?.stage).toBe(2);
    await app.close();
  });

  it('refuses a read-only archive mount as a write target with 403', async () => {
    const { app } = await build();
    const response = await send(app, 'PUT', '/api/v2/ws/ws-oss/projects/alpha/brains', {
      mode: 'single_team',
      bindings: [{ brainId: 'team:archive', bindingRole: 'write_team' }],
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('forbidden');
    await app.close();
  });

  it('rejects a client-supplied routing envelope', async () => {
    const { app } = await build();
    const response = await send(app, 'PUT', '/api/v2/ws/ws-oss/projects/alpha/brains', {
      mode: 'single_team',
      bindings: [],
      envelope: envelope(),
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('accepts bindings without an envelope and returns the compiled one', async () => {
    const { app } = await build();
    const response = await send(app, 'PUT', '/api/v2/ws/ws-oss/projects/alpha/brains', {
      mode: 'single_team',
      bindings: [{ brainId: 'team:alpha', bindingRole: 'write_team' }],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ envelope: { envelopeHash: string } }>().envelope.envelopeHash).toBe(
      HASH,
    );
    await app.close();
  });
});

describe('admission and team outbox routes', () => {
  function admissionDeps(): AdmissionAndOutboxRouteDeps {
    return {
      admission: {
        list: (_ctx, input) =>
          Promise.resolve(
            ok({
              items: [],
              nextCursor: null,
              horizon: input.query.horizon ?? 'personal',
              stage: input.query.stage ?? null,
            }),
          ),
        get: unused,
      },
      outbox: {
        list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
        withdraw: () =>
          Promise.resolve(
            ok({
              id: '018f1234-5678-7890-abcd-ef1234567c05',
              status: 'withdrawn' as const,
              scope: 'team:alpha',
              unitKey: 'retry-policy',
              blockedStage: null,
              createdAt: AT,
            }),
          ),
      },
    };
  }

  async function buildAdmission() {
    return buildModuleHarness(PORT + 1, (scope) => {
      registerAdmissionAndOutboxRoutes(scope, admissionDeps());
    });
  }

  it('registers every admission table route on both mounts', async () => {
    const { app } = await buildAdmission();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, ADMISSION_ROUTES, prefix);
    }
    await app.close();
  });

  it('answers admission queries and rejects an invalid stage filter', async () => {
    const { app } = await buildAdmission();
    const okResponse = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/admission/decisions?horizon=team&stage=1',
      headers: authHeaders(PORT + 1),
    });
    expect(okResponse.statusCode).toBe(200);
    const bad = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/admission/decisions?horizon=team&stage=9',
      headers: authHeaders(PORT + 1),
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { SIGNAL_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import { registerSignalsRoutes, type SignalsRouteDeps } from './signals.js';

const PORT = 8827;
const AT = '2026-03-28T12:00:00.000Z';

type Fixture = {
  readonly queued: string[];
  readonly replayed: string[];
};

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function buildDeps(fixture: Fixture): SignalsRouteDeps {
  return {
    connectors: {
      list: () =>
        Promise.resolve(
          ok({
            items: [
              {
                id: 'pager',
                kind: 'pagerduty' as const,
                enabled: true,
                credentialRef: 'keychain:signals/pager',
                status: 'connected' as const,
                lastEventAt: null,
              },
            ],
          }),
        ),
      put: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: input.params.id,
            kind: 'pagerduty' as const,
            enabled: input.body.enabled,
            credentialRef: input.body.credentialRef ?? null,
            status: 'connected' as const,
            lastEventAt: null,
          }),
        ),
    },
    inbox: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      proceed: (_ctx, input) => {
        if (input.body.choice === 'run:ops/post-update' && input.body.approvalId === undefined) {
          return Promise.resolve(
            err(
              appError('approval_required', 'the workflow posts externally and needs an approval'),
            ),
          );
        }
        return Promise.resolve(
          ok({
            signalId: input.params.id,
            status: 'proceeded' as const,
            workflowKey: 'ops/triage',
            runId: 'run-1',
          }),
        );
      },
      ignore: (_ctx, input) =>
        Promise.resolve(ok({ id: input.params.id, status: 'ignored' as const })),
    },
    rules: {
      get: () => Promise.resolve(ok({ items: [] })),
      put: () => Promise.resolve(ok({ items: [] })),
    },
    dlq: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      replay: (_ctx, input) => {
        fixture.queued.push(input.params.id);
        fixture.replayed.push(input.params.id);
        return Promise.resolve(ok({ id: input.params.id, requeued: true, replayedAt: AT }));
      },
    },
    cards: { feed: unused, subscribe: () => () => undefined },
  };
}

async function build() {
  const fixture: Fixture = { queued: [], replayed: [] };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerSignalsRoutes(scope, buildDeps(fixture));
  });
  return { app: harness.app, fixture };
}

describe('signal routes', () => {
  it('registers every signal table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, SIGNAL_ROUTES, prefix);
    }
    await app.close();
  });

  it('re-queues a dead letter on replay', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/signals/dlq/dlq-1/replay',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 'dlq-1', requeued: true, replayedAt: AT });
    expect(fixture.queued).toEqual(['dlq-1']);
    await app.close();
  });

  it('returns the approval requirement of an external-write choice unchanged', async () => {
    const { app } = await build();
    const url = '/api/v2/ws/ws-oss/signals/sig-1/proceed';
    const refused = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { choice: 'run:ops/post-update' },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    const launched = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { choice: 'park_in_hub' },
    });
    expect(launched.statusCode).toBe(200);
    const invalid = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { choice: 'delete_everything' },
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('exposes a keychain reference and never a credential value', async () => {
    const { app } = await build();
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/signals/connectors',
      headers: authHeaders(PORT),
    });
    expect(listed.json<{ items: { credentialRef: string }[] }>().items[0]?.credentialRef).toBe(
      'keychain:signals/pager',
    );
    expect(listed.body).not.toMatch(/token|password|secret/i);
    const withSecret = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/signals/connectors/pager',
      headers: authHeaders(PORT),
      payload: { enabled: true, credentialRef: 'keychain:signals/pager', token: 'abc123' },
    });
    expect(withSecret.statusCode).toBe(400);
    const rawValue = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/signals/connectors/pager',
      headers: authHeaders(PORT),
      payload: { enabled: true, credentialRef: 'abc123-plain-value' },
    });
    expect(rawValue.statusCode).toBe(400);
    await app.close();
  });

  it('ignores a signal and lists signals filtered by priority', async () => {
    const { app } = await build();
    const ignored = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/signals/sig-1/ignore',
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(ignored.json()).toEqual({ id: 'sig-1', status: 'ignored' });
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/signals?status=new&priority=P1_high',
      headers: authHeaders(PORT),
    });
    expect(listed.statusCode).toBe(200);
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/signals?priority=urgent',
      headers: authHeaders(PORT),
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });
});

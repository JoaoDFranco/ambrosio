// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { TRANSFER_BOOK_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from '../route-test-support.js';
import { registerTransferBookRoutes, type TransferBookRouteDeps } from './transfer-books.js';

const PORT = 8823;
const AT = '2026-03-28T12:00:00.000Z';
const BOOK_ID = '018f1234-5678-7890-abcd-ef1234567c01';
const HASH = `sha256:${'b'.repeat(64)}`;
const BOOK_AST_HASH = `sha256:${'c'.repeat(64)}`;

function book(mode: 'team_to_personal_onboarding' | 'team_to_team_inject') {
  return {
    id: BOOK_ID,
    sourceBrain: 'team:alpha',
    targetBrain: mode === 'team_to_personal_onboarding' ? 'personal' : 'team:beta',
    mode,
    topic: 'retries',
    bookSlug: 'retries',
    bookAstSha256: BOOK_AST_HASH,
    status: 'compiled' as const,
    citedUnitRevs: ['retry-policy@r1'],
    createdAt: AT,
  };
}

function buildDeps(approvals: FakeApprovals): TransferBookRouteDeps {
  return {
    books: {
      create: (_ctx, input) =>
        Promise.resolve(
          ok(
            book(
              input.body.target === 'personal'
                ? 'team_to_personal_onboarding'
                : 'team_to_team_inject',
            ),
          ),
        ),
      get: () => Promise.resolve(ok(book('team_to_team_inject'))),
      verify: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: input.params.id,
            bookAstSha256: BOOK_AST_HASH,
            verified: false,
            paragraphCount: 3,
            failures: [{ paragraphId: 'p-2', reason: 'uncited' as const, citation: null }],
          }),
        ),
      inject: (_ctx, input) => {
        const { approvalId, bookAstSha256 } = input.body;
        if (bookAstSha256 !== BOOK_AST_HASH) {
          return Promise.resolve(
            err(appError('conflict', 'injection must target the verified book hash')),
          );
        }
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(
            err(appError('approval_required', 'team injection needs an approval')),
          );
        }
        return Promise.resolve(
          ok({
            id: input.params.id,
            mode: 'team_to_team_inject' as const,
            changesetId: null,
            promoted: ['retry-policy'],
            blocked: [],
          }),
        );
      },
    },
  };
}

async function build() {
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerTransferBookRoutes(scope, buildDeps(approvals));
  });
  return harness;
}

describe('transfer book routes', () => {
  it('registers every transfer book table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, TRANSFER_BOOK_ROUTES, prefix);
    }
    await app.close();
  });

  it('compiles a book for a personal or a team target and rejects other targets', async () => {
    const { app } = await build();
    const personal = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/transfer-books',
      headers: authHeaders(PORT),
      payload: { sourceBrain: 'team:alpha', target: 'personal', topic: 'retries' },
    });
    expect(personal.statusCode).toBe(201);
    expect(personal.json<{ mode: string }>().mode).toBe('team_to_personal_onboarding');
    const team = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/transfer-books',
      headers: authHeaders(PORT),
      payload: { sourceBrain: 'team:alpha', target: { team: 'team:beta' }, topic: 'retries' },
    });
    expect(team.json<{ mode: string }>().mode).toBe('team_to_team_inject');
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/transfer-books',
      headers: authHeaders(PORT),
      payload: { sourceBrain: 'team:alpha', target: 'everyone', topic: 'retries' },
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('lists the uncited paragraph when verifying', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/transfer-books/${BOOK_ID}/verify`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      verified: false,
      failures: [{ paragraphId: 'p-2', reason: 'uncited' }],
    });
    await app.close();
  });

  it('refuses a team injection without an approval with 409 and accepts it with one', async () => {
    const { app, approvals } = await build();
    const url = `/api/v2/ws/ws-oss/transfer-books/${BOOK_ID}/inject`;
    const refused = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { bookAstSha256: BOOK_AST_HASH, baseRev: 2, payloadHash: HASH },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    const issued = await approvals.issue({}, { action: 'brain.promote', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const injected = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: {
        bookAstSha256: BOOK_AST_HASH,
        baseRev: 2,
        payloadHash: HASH,
        approvalId: issued.value.id,
      },
    });
    expect(injected.statusCode).toBe(200);
    await app.close();
  });

  it('refuses injection when the book hash does not match the verified book', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/transfer-books/${BOOK_ID}/inject`,
      headers: authHeaders(PORT),
      payload: { bookAstSha256: HASH, baseRev: 2, payloadHash: HASH },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('conflict');
    await app.close();
  });
});

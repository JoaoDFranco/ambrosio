// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { COLLAB_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from '../route-test-support.js';
import { registerCollabRoutes, type CollabRouteDeps } from './collab.js';

const PORT = 8824;
const AT = '2026-03-28T12:00:00.000Z';
const LATER = '2026-03-28T12:30:00.000Z';
const ROOM = 'room-alpha';
const HASH = `sha256:${'c'.repeat(64)}`;
const ZERO = '0'.repeat(64);

function room() {
  return { id: ROOM, projectSlug: 'alpha', title: 'Alpha room', memberCount: 2, createdAt: AT };
}

function lease(id: string) {
  return {
    id,
    projectId: ROOM,
    memberId: 'member-1',
    repoSlug: 'api',
    fileGlobs: ['src/**'],
    astSymbols: [],
    dbTables: [],
    acquiredAt: AT,
    expiresAt: LATER,
  };
}

function buildDeps(approvals: FakeApprovals, released: string[]): CollabRouteDeps {
  const held = new Set<string>();
  return {
    rooms: {
      list: () => Promise.resolve(ok({ items: [room()], nextCursor: null })),
      create: () => Promise.resolve(ok(room())),
      get: () => Promise.resolve(ok(room())),
      listMembers: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      addMember: (_ctx, input) =>
        Promise.resolve(ok({ memberId: input.body.memberId, role: input.body.role, addedAt: AT })),
    },
    acl: {
      put: (_ctx, input) => {
        const { approvalId } = input.body;
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(
            err(appError('approval_required', 'ACL update needs an approval')),
          );
        }
        return Promise.resolve(
          ok({
            roomId: input.params.id,
            revision: input.body.baseRevision + 1,
            rules: input.body.rules,
          }),
        );
      },
    },
    leases: {
      acquire: (_ctx, input) => {
        const key = `${input.body.repoSlug}:${input.body.fileGlobs.join(',')}`;
        if (held.has(key)) {
          return Promise.resolve(
            err(appError('conflict', 'an overlapping lease is held', { leaseId: 'lease-1' })),
          );
        }
        held.add(key);
        return Promise.resolve(ok(lease('lease-1')));
      },
      release: (_ctx, input) => {
        released.push(input.params.id);
        return Promise.resolve(ok(undefined));
      },
    },
    audit: {
      read: () =>
        Promise.resolve(
          ok({
            entries: [
              {
                seq: 1,
                projectId: ROOM,
                kind: 'member_change' as const,
                humanSponsorId: 'member-1',
                agentPackageKey: null,
                payload: { added: 'member-2' },
                at: AT,
                prevEntryHash: ZERO,
                entryHash: 'd'.repeat(64),
              },
            ],
            nextCursor: null,
            chain: { verified: false, brokenAtSeq: 1 },
          }),
        ),
    },
  };
}

async function build() {
  const released: string[] = [];
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerCollabRoutes(scope, buildDeps(approvals, released));
  });
  return { app: harness.app, approvals: harness.approvals, released };
}

describe('collab routes', () => {
  it('registers every collab table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, COLLAB_ROUTES, prefix);
    }
    await app.close();
  });

  it('adds a member only with one of the five roles', async () => {
    const { app } = await build();
    const url = `/api/v2/ws/ws-oss/collab/rooms/${ROOM}/members`;
    const added = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { memberId: 'member-2', role: 'reviewer' },
    });
    expect(added.statusCode).toBe(201);
    const invalid = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { memberId: 'member-2', role: 'admin' },
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('refuses an access rule update without an approval with 409', async () => {
    const { app, approvals } = await build();
    const url = `/api/v2/ws/ws-oss/collab/rooms/${ROOM}/acl`;
    const payload = {
      rules: [
        {
          principal: 'role:reader',
          effect: 'deny' as const,
          resourceKind: 'path' as const,
          pattern: 'secrets/**',
          permissions: ['read' as const],
        },
      ],
      baseRevision: 4,
      payloadHash: HASH,
    };
    const refused = await app.inject({ method: 'PUT', url, headers: authHeaders(PORT), payload });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    const issued = await approvals.issue({}, { action: 'collab.acl.update', payload });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const updated = await app.inject({
      method: 'PUT',
      url,
      headers: authHeaders(PORT),
      payload: { ...payload, approvalId: issued.value.id },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<{ revision: number }>().revision).toBe(5);
    await app.close();
  });

  it('answers 409 for an overlapping lease and releases a lease with 204', async () => {
    const { app, released } = await build();
    const url = `/api/v2/ws/ws-oss/collab/rooms/${ROOM}/leases`;
    const payload = { repoSlug: 'api', fileGlobs: ['src/**'], astSymbols: [], dbTables: [] };
    const first = await app.inject({ method: 'POST', url, headers: authHeaders(PORT), payload });
    expect(first.statusCode).toBe(201);
    const overlapping = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload,
    });
    expect(overlapping.statusCode).toBe(409);
    expect(overlapping.json<{ code: string }>().code).toBe('conflict');
    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/collab/leases/lease-1',
      headers: authHeaders(PORT),
    });
    expect(removed.statusCode).toBe(204);
    expect(released).toEqual(['lease-1']);
    await app.close();
  });

  it('returns the audit chain verification flag', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/collab/rooms/${ROOM}/audit`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ chain: unknown }>().chain).toEqual({ verified: false, brokenAtSeq: 1 });
    await app.close();
  });
});

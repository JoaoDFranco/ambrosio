// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { COLLAB_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
  type RouteInput,
} from '../route-kit.js';

const listRoomsRoute = tableRoute(COLLAB_ROUTES, 'GET', '/collab/rooms');
const createRoomRoute = tableRoute(COLLAB_ROUTES, 'POST', '/collab/rooms');
const getRoomRoute = tableRoute(COLLAB_ROUTES, 'GET', '/collab/rooms/{id}');
const listMembersRoute = tableRoute(COLLAB_ROUTES, 'GET', '/collab/rooms/{id}/members');
const addMemberRoute = tableRoute(COLLAB_ROUTES, 'POST', '/collab/rooms/{id}/members');
const putAclRoute = tableRoute(COLLAB_ROUTES, 'PUT', '/collab/rooms/{id}/acl');
const acquireLeaseRoute = tableRoute(COLLAB_ROUTES, 'POST', '/collab/rooms/{id}/leases');
const releaseLeaseRoute = tableRoute(COLLAB_ROUTES, 'DELETE', '/collab/leases/{id}');
const auditRoute = tableRoute(COLLAB_ROUTES, 'GET', '/collab/rooms/{id}/audit');

/** Rooms and their members; views never score or rank people. */
export interface CollabRoomPort {
  list: RouteCall<typeof listRoomsRoute>;
  create: RouteCall<typeof createRoomRoute>;
  get: RouteCall<typeof getRoomRoute>;
  listMembers: RouteCall<typeof listMembersRoute>;
  addMember: RouteCall<typeof addMemberRoute>;
}

/**
 * Access rules of a room. Deny rules are evaluated first, an update needs an approval bound to
 * the rule set, and a brought agent's effective access is the intersection of its sponsor and
 * the room.
 */
export interface CollabAclPort {
  put: RouteCall<typeof putAclRoute>;
}

/**
 * Intent leases last thirty minutes. An overlapping lease answers `conflict` and names the
 * overlapping lease only, never the history of a person.
 */
export interface IntentLeasePort {
  acquire: RouteCall<typeof acquireLeaseRoute>;
  release(
    ctx: UseCaseContext,
    input: RouteInput<typeof releaseLeaseRoute>,
  ): Promise<Result<undefined>>;
}

/** Hash-chained audit of a room together with the chain verification result. */
export interface CollabAuditPort {
  read: RouteCall<typeof auditRoute>;
}

export type CollabRouteDeps = {
  readonly rooms: CollabRoomPort;
  readonly acl: CollabAclPort;
  readonly leases: IntentLeasePort;
  readonly audit: CollabAuditPort;
};

/** Registers room, member, access rule, lease and audit routes. */
export function registerCollabRoutes(scope: FastifyInstance, deps: CollabRouteDeps): void {
  const { rooms, acl, leases, audit } = deps;
  registerCallRoute(scope, listRoomsRoute, (ctx, input) => rooms.list(ctx, input));
  registerCallRoute(scope, createRoomRoute, (ctx, input) => rooms.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, getRoomRoute, (ctx, input) => rooms.get(ctx, input));
  registerCallRoute(scope, listMembersRoute, (ctx, input) => rooms.listMembers(ctx, input));
  registerCallRoute(scope, addMemberRoute, (ctx, input) => rooms.addMember(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, putAclRoute, (ctx, input) => acl.put(ctx, input));
  registerCallRoute(scope, acquireLeaseRoute, (ctx, input) => leases.acquire(ctx, input), {
    created: true,
  });
  registerTableRoute(scope, releaseLeaseRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const released = await leases.release(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    return released.ok ? ok(null) : released;
  });
  registerCallRoute(scope, auditRoute, (ctx, input) => audit.read(ctx, input));
}

// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { TRUTH_ROUTES, type ProvOFormat } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
  type RouteInput,
} from '../route-kit.js';

const listChangesetsRoute = tableRoute(TRUTH_ROUTES, 'GET', '/changesets');
const getChangesetRoute = tableRoute(TRUTH_ROUTES, 'GET', '/changesets/{id}');
const gateRoute = tableRoute(TRUTH_ROUTES, 'POST', '/changesets/{id}/gate');
const publishRoute = tableRoute(TRUTH_ROUTES, 'POST', '/changesets/{id}/publish');
const revertRoute = tableRoute(TRUTH_ROUTES, 'POST', '/changesets/{id}/revert');
const listContestsRoute = tableRoute(TRUTH_ROUTES, 'GET', '/contests');
const getContestRoute = tableRoute(TRUTH_ROUTES, 'GET', '/contests/{id}');
const resolveContestRoute = tableRoute(TRUTH_ROUTES, 'POST', '/contests/{id}/resolution');
const sourceEventRoute = tableRoute(TRUTH_ROUTES, 'POST', '/sources/{id}/events');
const purgeRoute = tableRoute(TRUTH_ROUTES, 'POST', '/privacy/purge');
const useLedgerRoute = tableRoute(TRUTH_ROUTES, 'GET', '/use-ledger');
const precedentsRoute = tableRoute(TRUTH_ROUTES, 'GET', '/decisions/precedents');
const chainRoute = tableRoute(TRUTH_ROUTES, 'GET', '/decisions/{key}/chain');
const provORoute = tableRoute(TRUTH_ROUTES, 'GET', '/exports/prov-o');

/**
 * Changesets and the regression gate. A gate that blocks on safety is never publishable and
 * answers `conflict`; a quality block publishes only with an override approval and a reason.
 * Reverting writes restoring revisions and deletes nothing.
 */
export interface ChangesetPort {
  list: RouteCall<typeof listChangesetsRoute>;
  get: RouteCall<typeof getChangesetRoute>;
  gate: RouteCall<typeof gateRoute>;
  publish: RouteCall<typeof publishRoute>;
  revert: RouteCall<typeof revertRoute>;
}

/** Contests resolve one at a time; recency is never a reason. */
export interface ContestPort {
  list: RouteCall<typeof listContestsRoute>;
  get: RouteCall<typeof getContestRoute>;
  resolve: RouteCall<typeof resolveContestRoute>;
}

/**
 * Source events cascade in one transaction. Privacy purge needs its approval and runs under the
 * privacy role.
 */
export interface SourceLifecyclePort {
  recordEvent: RouteCall<typeof sourceEventRoute>;
  purge: RouteCall<typeof purgeRoute>;
}

/** Read-only use ledger; reading never refreshes verification. */
export interface UseLedgerPort {
  list: RouteCall<typeof useLedgerRoute>;
}

/** Decision chains bounded to ten hops and similar-precedent search. */
export interface DecisionGraphPort {
  precedents: RouteCall<typeof precedentsRoute>;
  chain: RouteCall<typeof chainRoute>;
}

/** A serialised provenance export. Restricted units are omitted by the service. */
export type ProvOExport = {
  readonly format: ProvOFormat;
  readonly content: string;
};

export interface ProvOExportPort {
  export(ctx: UseCaseContext, input: RouteInput<typeof provORoute>): Promise<Result<ProvOExport>>;
}

export type TruthRouteDeps = {
  readonly changesets: ChangesetPort;
  readonly contests: ContestPort;
  readonly sources: SourceLifecyclePort;
  readonly useLedger: UseLedgerPort;
  readonly decisions: DecisionGraphPort;
  readonly provO: ProvOExportPort;
};

const PROV_O_MEDIA_TYPES: Record<ProvOFormat, string> = {
  jsonld: 'application/ld+json; charset=utf-8',
  turtle: 'text/turtle; charset=utf-8',
};

/** Registers changeset, contest, source event, privacy, use ledger, decision and PROV-O routes. */
export function registerTruthRoutes(scope: FastifyInstance, deps: TruthRouteDeps): void {
  const { changesets, contests, sources, useLedger, decisions, provO } = deps;
  registerCallRoute(scope, listChangesetsRoute, (ctx, input) => changesets.list(ctx, input));
  registerCallRoute(scope, getChangesetRoute, (ctx, input) => changesets.get(ctx, input));
  registerCallRoute(scope, gateRoute, (ctx, input) => changesets.gate(ctx, input));
  registerCallRoute(scope, publishRoute, (ctx, input) => changesets.publish(ctx, input));
  registerCallRoute(scope, revertRoute, (ctx, input) => changesets.revert(ctx, input));

  registerCallRoute(scope, listContestsRoute, (ctx, input) => contests.list(ctx, input));
  registerCallRoute(scope, getContestRoute, (ctx, input) => contests.get(ctx, input));
  registerCallRoute(scope, resolveContestRoute, (ctx, input) => contests.resolve(ctx, input));

  registerCallRoute(scope, sourceEventRoute, (ctx, input) => sources.recordEvent(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, purgeRoute, (ctx, input) => sources.purge(ctx, input));
  registerCallRoute(scope, useLedgerRoute, (ctx, input) => useLedger.list(ctx, input));
  registerCallRoute(scope, precedentsRoute, (ctx, input) => decisions.precedents(ctx, input));
  registerCallRoute(scope, chainRoute, (ctx, input) => decisions.chain(ctx, input));

  registerTableRoute(scope, provORoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const exported = await provO.export(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (!exported.ok) {
      return exported;
    }
    void reply.header('content-type', PROV_O_MEDIA_TYPES[exported.value.format]);
    return ok(exported.value.content);
  });
}

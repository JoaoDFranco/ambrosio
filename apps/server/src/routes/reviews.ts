// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { REVIEWS_ROUTES } from '@ambrosio/schemas';

import { registerCallRoute, tableRoute, type RouteCall } from './route-kit.js';

const listPrsRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/prs');
const getPrRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/prs/{id}');
const prGraphRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/pr-graph');
const createDependencyRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/pr-dependencies');
const deleteDependencyRoute = tableRoute(REVIEWS_ROUTES, 'DELETE', '/pr-dependencies/{id}');
const startReviewRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/prs/{id}/reviews');
const getReviewRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/reviews/{id}');
const findingsRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/reviews/{id}/findings');
const verdictRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/findings/{id}/verdict');
const instructionRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/reviews/{id}/instructions');
const postOwnRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/reviews/{id}/post');
const createExternalRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/external-reviews');
const listExternalRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/external-reviews');
const getExternalRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/external-reviews/{id}');
const triageRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/external-reviews/{id}/triage');
const noteRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/external-reviews/{id}/notes');
const draftsRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/external-reviews/{id}/drafts');
const postExternalRoute = tableRoute(REVIEWS_ROUTES, 'POST', '/external-reviews/{id}/post');
const followUpsRoute = tableRoute(REVIEWS_ROUTES, 'GET', '/external-reviews/{id}/follow-ups');
const postReplyRoute = tableRoute(
  REVIEWS_ROUTES,
  'POST',
  '/external-reviews/{id}/replies/{draftId}/post',
);

/** Pull request snapshots and the dependency graph between pull requests. */
export interface PullRequestPort {
  list: RouteCall<typeof listPrsRoute>;
  get: RouteCall<typeof getPrRoute>;
  graph: RouteCall<typeof prGraphRoute>;
  /** A dependency cycle is refused with `conflict`. */
  createDependency: RouteCall<typeof createDependencyRoute>;
  deleteDependency: RouteCall<typeof deleteDependencyRoute>;
}

/**
 * Reviews of the owner's own pull requests. A verdict on a finding whose head moved is refused
 * as `stale`; posting needs a single-use approval bound to the current head.
 */
export interface OwnReviewPort {
  start: RouteCall<typeof startReviewRoute>;
  get: RouteCall<typeof getReviewRoute>;
  findings: RouteCall<typeof findingsRoute>;
  verdict: RouteCall<typeof verdictRoute>;
  instruct: RouteCall<typeof instructionRoute>;
  post: RouteCall<typeof postOwnRoute>;
}

/**
 * Reviews of a colleague's pull request. Posting is comment-only, needs an approval bound to the
 * payload hash and head, and answers `stale` without calling the host when the head moved. No
 * response ranks or aggregates by person.
 */
export interface ColleagueReviewPort {
  create: RouteCall<typeof createExternalRoute>;
  list: RouteCall<typeof listExternalRoute>;
  get: RouteCall<typeof getExternalRoute>;
  triage: RouteCall<typeof triageRoute>;
  addNote: RouteCall<typeof noteRoute>;
  draft: RouteCall<typeof draftsRoute>;
  post: RouteCall<typeof postExternalRoute>;
  followUps: RouteCall<typeof followUpsRoute>;
  postReply: RouteCall<typeof postReplyRoute>;
}

export type ReviewsRouteDeps = {
  readonly pullRequests: PullRequestPort;
  readonly reviews: OwnReviewPort;
  readonly colleagueReviews: ColleagueReviewPort;
};

/** Registers pull request, dependency, review and colleague review routes. */
export function registerReviewsRoutes(scope: FastifyInstance, deps: ReviewsRouteDeps): void {
  const { pullRequests, reviews, colleagueReviews } = deps;
  registerCallRoute(scope, listPrsRoute, (ctx, input) => pullRequests.list(ctx, input));
  registerCallRoute(scope, getPrRoute, (ctx, input) => pullRequests.get(ctx, input));
  registerCallRoute(scope, prGraphRoute, (ctx, input) => pullRequests.graph(ctx, input));
  registerCallRoute(
    scope,
    createDependencyRoute,
    (ctx, input) => pullRequests.createDependency(ctx, input),
    { created: true },
  );
  registerCallRoute(scope, deleteDependencyRoute, (ctx, input) =>
    pullRequests.deleteDependency(ctx, input),
  );

  registerCallRoute(scope, startReviewRoute, (ctx, input) => reviews.start(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, getReviewRoute, (ctx, input) => reviews.get(ctx, input));
  registerCallRoute(scope, findingsRoute, (ctx, input) => reviews.findings(ctx, input));
  registerCallRoute(scope, verdictRoute, (ctx, input) => reviews.verdict(ctx, input));
  registerCallRoute(scope, instructionRoute, (ctx, input) => reviews.instruct(ctx, input));
  registerCallRoute(scope, postOwnRoute, (ctx, input) => reviews.post(ctx, input));

  registerCallRoute(
    scope,
    createExternalRoute,
    (ctx, input) => colleagueReviews.create(ctx, input),
    { created: true },
  );
  registerCallRoute(scope, listExternalRoute, (ctx, input) => colleagueReviews.list(ctx, input));
  registerCallRoute(scope, getExternalRoute, (ctx, input) => colleagueReviews.get(ctx, input));
  registerCallRoute(scope, triageRoute, (ctx, input) => colleagueReviews.triage(ctx, input));
  registerCallRoute(scope, noteRoute, (ctx, input) => colleagueReviews.addNote(ctx, input));
  registerCallRoute(scope, draftsRoute, (ctx, input) => colleagueReviews.draft(ctx, input));
  registerCallRoute(scope, postExternalRoute, (ctx, input) => colleagueReviews.post(ctx, input));
  registerCallRoute(scope, followUpsRoute, (ctx, input) =>
    colleagueReviews.followUps(ctx, input),
  );
  registerCallRoute(scope, postReplyRoute, (ctx, input) => colleagueReviews.postReply(ctx, input));
}

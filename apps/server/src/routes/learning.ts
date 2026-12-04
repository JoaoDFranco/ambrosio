// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { LEARNING_ROUTES, LEARNING_V2_ROUTES } from '@ambrosio/schemas';

import { registerCallRoute, tableRoute, type RouteCall } from './route-kit.js';

const retrospectivesRoute = tableRoute(LEARNING_ROUTES, 'GET', '/retrospectives');
const decideRetrospectiveRoute = tableRoute(
  LEARNING_ROUTES,
  'POST',
  '/retrospectives/{id}/decision',
);
const studyItemsRoute = tableRoute(LEARNING_ROUTES, 'GET', '/study-items');
const topicsRoute = tableRoute(LEARNING_ROUTES, 'GET', '/learning-topics');
const digestsRoute = tableRoute(LEARNING_ROUTES, 'GET', '/digests');
const dueCardsRoute = tableRoute(LEARNING_ROUTES, 'GET', '/learning-cards/due');
const reviewCardRoute = tableRoute(LEARNING_ROUTES, 'POST', '/learning-cards/{id}/review');
const listDreamRunsRoute = tableRoute(LEARNING_ROUTES, 'GET', '/dream-runs');
const startDreamRunRoute = tableRoute(LEARNING_ROUTES, 'POST', '/dream-runs');
const metricsRoute = tableRoute(LEARNING_ROUTES, 'GET', '/metrics');
const recallRoute = tableRoute(LEARNING_V2_ROUTES, 'POST', '/learning-cards/{id}/recall');
const lessonCandidatesRoute = tableRoute(LEARNING_V2_ROUTES, 'GET', '/lesson-candidates');
const digestQuestionsRoute = tableRoute(LEARNING_V2_ROUTES, 'GET', '/digests/{id}/questions');

/**
 * Retrospectives, study planning, digests and metrics. Retrospective decisions are recorded for
 * a human actor only, and metrics are the owner's own local figures.
 */
export interface LearningInsightPort {
  retrospectives: RouteCall<typeof retrospectivesRoute>;
  decideRetrospective: RouteCall<typeof decideRetrospectiveRoute>;
  studyItems: RouteCall<typeof studyItemsRoute>;
  topics: RouteCall<typeof topicsRoute>;
  digests: RouteCall<typeof digestsRoute>;
  digestQuestions: RouteCall<typeof digestQuestionsRoute>;
  lessonCandidates: RouteCall<typeof lessonCandidatesRoute>;
  metrics: RouteCall<typeof metricsRoute>;
}

/**
 * Revision-bound recall cards. The due list carries fronts only; the answer is revealed by the
 * explicit recall step. Reviews touch card scheduling state and nothing in the brain.
 */
export interface LearningCardPort {
  due: RouteCall<typeof dueCardsRoute>;
  recall: RouteCall<typeof recallRoute>;
  review: RouteCall<typeof reviewCardRoute>;
}

/** Dream runs follow the current `dream.enabled` mode and never apply their proposals. */
export interface DreamRunPort {
  list: RouteCall<typeof listDreamRunsRoute>;
  start: RouteCall<typeof startDreamRunRoute>;
}

export type LearningRouteDeps = {
  readonly insights: LearningInsightPort;
  readonly cards: LearningCardPort;
  readonly dreams: DreamRunPort;
};

/** Registers retrospective, study, digest, card, dream run, lesson and metrics routes. */
export function registerLearningRoutes(scope: FastifyInstance, deps: LearningRouteDeps): void {
  const { insights, cards, dreams } = deps;
  registerCallRoute(scope, retrospectivesRoute, (ctx, input) =>
    insights.retrospectives(ctx, input),
  );
  registerCallRoute(scope, decideRetrospectiveRoute, (ctx, input) =>
    insights.decideRetrospective(ctx, input),
  );
  registerCallRoute(scope, studyItemsRoute, (ctx, input) => insights.studyItems(ctx, input));
  registerCallRoute(scope, topicsRoute, (ctx, input) => insights.topics(ctx, input));
  registerCallRoute(scope, digestsRoute, (ctx, input) => insights.digests(ctx, input));
  registerCallRoute(scope, digestQuestionsRoute, (ctx, input) =>
    insights.digestQuestions(ctx, input),
  );
  registerCallRoute(scope, lessonCandidatesRoute, (ctx, input) =>
    insights.lessonCandidates(ctx, input),
  );
  registerCallRoute(scope, metricsRoute, (ctx, input) => insights.metrics(ctx, input));

  registerCallRoute(scope, dueCardsRoute, (ctx, input) => cards.due(ctx, input));
  registerCallRoute(scope, recallRoute, (ctx, input) => cards.recall(ctx, input));
  registerCallRoute(scope, reviewCardRoute, (ctx, input) => cards.review(ctx, input));

  registerCallRoute(scope, listDreamRunsRoute, (ctx, input) => dreams.list(ctx, input));
  registerCallRoute(scope, startDreamRunRoute, (ctx, input) => dreams.start(ctx, input), {
    created: true,
  });
}

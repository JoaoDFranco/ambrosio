// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  HARNESS_ROUTES,
  SELF_IMPROVEMENT_ROUTES,
  type RoutingPreviewResponse,
} from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const discoverRoute = tableRoute(HARNESS_ROUTES, 'GET', '/harnesses');
const probeRoute = tableRoute(HARNESS_ROUTES, 'POST', '/harnesses/probe');
const importRoute = tableRoute(HARNESS_ROUTES, 'POST', '/harnesses/import');
const policyRoute = tableRoute(HARNESS_ROUTES, 'GET', '/routing/policy');
const previewRoute = tableRoute(HARNESS_ROUTES, 'POST', '/routing/preview');
const getMatrixRoute = tableRoute(SELF_IMPROVEMENT_ROUTES, 'GET', '/self-improvement/matrix');
const putMatrixRoute = tableRoute(SELF_IMPROVEMENT_ROUTES, 'PUT', '/self-improvement/matrix');
const patternsRoute = tableRoute(SELF_IMPROVEMENT_ROUTES, 'GET', '/self-improvement/patterns');
const shellExportRoute = tableRoute(
  SELF_IMPROVEMENT_ROUTES,
  'POST',
  '/self-improvement/shell-export',
);
const breakersRoute = tableRoute(SELF_IMPROVEMENT_ROUTES, 'GET', '/self-improvement/breakers');

const MIN_PATTERN_SUPPORT = 4;
const MIN_PATTERN_DAYS = 2;

/**
 * Harness discovery reports readiness booleans and versions only; no credential is represented.
 * Importing artifacts returns a preview and writes nothing into a repository.
 */
export interface HarnessPort {
  discover: RouteCall<typeof discoverRoute>;
  probe: RouteCall<typeof probeRoute>;
  importArtifacts: RouteCall<typeof importRoute>;
}

/**
 * Task capability to model profile, with a critic from a different model family than the
 * author. A sidecar or air-gapped workspace routes to local models only.
 */
export interface RoutingPort {
  policy: RouteCall<typeof policyRoute>;
  preview: RouteCall<typeof previewRoute>;
}

/**
 * Self-improvement settings and suggestions. A shell export needs an approval bound to the
 * exact aliases and writes only the workspace export file; the service decides the target and
 * refuses anything outside the export directory.
 */
export interface SelfImprovementPort {
  matrix: RouteCall<typeof getMatrixRoute>;
  updateMatrix: RouteCall<typeof putMatrixRoute>;
  patterns: RouteCall<typeof patternsRoute>;
  shellExport: RouteCall<typeof shellExportRoute>;
  breakers: RouteCall<typeof breakersRoute>;
}

export type HarnessRouteDeps = {
  readonly harnesses: HarnessPort;
  readonly routing: RoutingPort;
  readonly selfImprovement: SelfImprovementPort;
};

function checkPreview(preview: RoutingPreviewResponse): Result<RoutingPreviewResponse> {
  const { author, critic, localOnly } = preview;
  if (critic !== null && critic.family.familyId === author.family.familyId) {
    return err(
      appError('invariant_violated', 'The critic must come from a different model family', {
        familyId: author.family.familyId,
      }),
    );
  }
  if (localOnly) {
    const assignments = critic === null ? [author] : [author, critic];
    if (assignments.some((assignment) => assignment.family.kind !== 'open_weight')) {
      return err(
        appError('invariant_violated', 'A local-only route must not select a hosted model family'),
      );
    }
  }
  return ok(preview);
}

/** Registers harness discovery, routing policy and self-improvement routes. */
export function registerHarnessRoutes(scope: FastifyInstance, deps: HarnessRouteDeps): void {
  const { harnesses, routing, selfImprovement } = deps;

  registerCallRoute(scope, discoverRoute, (ctx, input) => harnesses.discover(ctx, input));
  registerCallRoute(scope, probeRoute, (ctx, input) => harnesses.probe(ctx, input));
  registerCallRoute(scope, importRoute, (ctx, input) => harnesses.importArtifacts(ctx, input));
  registerCallRoute(scope, policyRoute, (ctx, input) => routing.policy(ctx, input));

  registerTableRoute(scope, previewRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const preview = await routing.preview(ctx.value, {
      params: undefined,
      query: undefined,
      body: request.body,
    });
    return preview.ok ? checkPreview(preview.value) : preview;
  });

  registerCallRoute(scope, getMatrixRoute, (ctx, input) => selfImprovement.matrix(ctx, input));
  registerCallRoute(scope, putMatrixRoute, (ctx, input) =>
    selfImprovement.updateMatrix(ctx, input),
  );

  registerTableRoute(scope, patternsRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const mined = await selfImprovement.patterns(ctx.value, {
      params: undefined,
      query: undefined,
      body: undefined,
    });
    if (!mined.ok) {
      return mined;
    }
    return ok({
      items: mined.value.items.filter(
        (pattern) =>
          pattern.support >= MIN_PATTERN_SUPPORT && pattern.distinctDays >= MIN_PATTERN_DAYS,
      ),
    });
  });

  registerTableRoute(scope, shellExportRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    if (request.body.approvalId === undefined) {
      return err(
        appError('approval_required', 'A shell export needs an approval bound to its aliases'),
      );
    }
    return selfImprovement.shellExport(ctx.value, {
      params: undefined,
      query: undefined,
      body: request.body,
    });
  });

  registerCallRoute(scope, breakersRoute, (ctx, input) => selfImprovement.breakers(ctx, input));
}

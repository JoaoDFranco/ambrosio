// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import { ok } from '@ambrosio/kernel';
import { LOCAL_MODEL_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from '../route-kit.js';

const catalogueRoute = tableRoute(LOCAL_MODEL_ROUTES, 'GET', '/models/local');
const probeRoute = tableRoute(LOCAL_MODEL_ROUTES, 'POST', '/models/local/probe');
const cascadeRoute = tableRoute(LOCAL_MODEL_ROUTES, 'POST', '/models/local/cascade-preview');
const listLoraRoute = tableRoute(LOCAL_MODEL_ROUTES, 'GET', '/models/lora');
const registerLoraRoute = tableRoute(LOCAL_MODEL_ROUTES, 'POST', '/models/lora');
const bakeoffRoute = tableRoute(LOCAL_MODEL_ROUTES, 'POST', '/models/lora/{id}/bakeoff');

/** Local catalogue by hardware tier with licence status. */
export interface LocalCataloguePort {
  list: RouteCall<typeof catalogueRoute>;
}

/** Runtime probe. Only literal loopback addresses are reachable, which the request schema enforces. */
export interface LocalRuntimeProbePort {
  probe: RouteCall<typeof probeRoute>;
}

/** Preview of the local cascade for a project; a sidecar or air-gapped project stops below the top tier. */
export interface CascadePreviewPort {
  preview: RouteCall<typeof cascadeRoute>;
}

/**
 * Adapter registry. Only the three permitted jobs are accepted; domain-fact corpora and the
 * writer, reviewer and judge roles cannot be expressed. A bake-off splits chronologically and
 * the adapted model must beat the base model.
 */
export interface LoraRegistryPort {
  list: RouteCall<typeof listLoraRoute>;
  register: RouteCall<typeof registerLoraRoute>;
  bakeoff: RouteCall<typeof bakeoffRoute>;
}

export type ModelsLocalRouteDeps = {
  readonly catalogue: LocalCataloguePort;
  readonly probes: LocalRuntimeProbePort;
  readonly cascade: CascadePreviewPort;
  readonly lora: LoraRegistryPort;
};

const TOP_TIER = 'L3';

/** Registers local runtime, cascade preview and LoRA registry routes. */
export function registerModelsLocalRoutes(
  scope: FastifyInstance,
  deps: ModelsLocalRouteDeps,
): void {
  const { catalogue, probes, cascade, lora } = deps;
  registerCallRoute(scope, catalogueRoute, (ctx, input) => catalogue.list(ctx, input));
  registerCallRoute(scope, probeRoute, (ctx, input) => probes.probe(ctx, input));
  registerTableRoute(scope, cascadeRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const preview = await cascade.preview(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (!preview.ok || !preview.value.sidecarOrAirgap) {
      return preview;
    }
    return ok({
      ...preview.value,
      tiers: preview.value.tiers.filter((tier) => tier !== TOP_TIER),
    });
  });
  registerCallRoute(scope, listLoraRoute, (ctx, input) => lora.list(ctx, input));
  registerCallRoute(scope, registerLoraRoute, (ctx, input) => lora.register(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, bakeoffRoute, (ctx, input) => lora.bakeoff(ctx, input));
}

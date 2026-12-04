// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import { BLUEPRINTS_ROUTES, PACKAGES_V2_ROUTES } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from './route-kit.js';

const listBlueprintsRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/blueprints');
const effectiveRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/blueprints/{key}/effective');
const compileRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/blueprints/{key}/compile');
const runEvalsRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/blueprints/{key}/evals/run');
const listAgentsRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/agents');
const getAgentRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/agents/{key}');
const importAgentRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/agents/import');
const exportAgentRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/agents/{key}/export');
const trustAgentRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/agents/{key}/trust');
const pinAgentRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/agents/{key}/pin');
const proposeAgentRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/agents/{key}/propose');
const listCataloguesRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/catalogues');
const createCatalogueRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/catalogues');
const syncCatalogueRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/catalogues/{id}/sync');
const listBagRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/agents/{key}/bag');
const createReferenceRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/agents/{key}/bag/references');
const decideReferenceRoute = tableRoute(BLUEPRINTS_ROUTES, 'POST', '/references/{id}/decision');
const referenceHistoryRoute = tableRoute(BLUEPRINTS_ROUTES, 'GET', '/references/{id}/history');

const listPackagesRoute = tableRoute(PACKAGES_V2_ROUTES, 'GET', '/packages');
const importPackageRoute = tableRoute(PACKAGES_V2_ROUTES, 'POST', '/packages/import');
const scanPackageRoute = tableRoute(PACKAGES_V2_ROUTES, 'POST', '/packages/{key}/scan');
const activatePackageRoute = tableRoute(PACKAGES_V2_ROUTES, 'POST', '/packages/{key}/activate');
const exportPackagesRoute = tableRoute(PACKAGES_V2_ROUTES, 'POST', '/packages/export');
const flavourRoute = tableRoute(PACKAGES_V2_ROUTES, 'PUT', '/packages/{key}/flavour');
const bagDecisionRoute = tableRoute(PACKAGES_V2_ROUTES, 'POST', '/packages/{key}/bag-decisions');

/** Blueprint registry reads, compilation and evaluation runs. */
export interface BlueprintRegistryPort {
  list: RouteCall<typeof listBlueprintsRoute>;
  effective: RouteCall<typeof effectiveRoute>;
  /** Returns the pinned content hashes of the compiled files. */
  compile: RouteCall<typeof compileRoute>;
  runEvals: RouteCall<typeof runEvalsRoute>;
}

/**
 * Agent packages and catalogues. Imports land as `trial` with scripts disabled; trust and
 * propose need single-use approvals; export refuses any mode without the redaction gate. The
 * service errors (`toggle_off`, `approval_required`) reach the client unchanged.
 */
export interface AgentCataloguePort {
  list: RouteCall<typeof listAgentsRoute>;
  get: RouteCall<typeof getAgentRoute>;
  importAgent: RouteCall<typeof importAgentRoute>;
  exportAgent: RouteCall<typeof exportAgentRoute>;
  trust: RouteCall<typeof trustAgentRoute>;
  pin: RouteCall<typeof pinAgentRoute>;
  propose: RouteCall<typeof proposeAgentRoute>;
  listCatalogues: RouteCall<typeof listCataloguesRoute>;
  createCatalogue: RouteCall<typeof createCatalogueRoute>;
  syncCatalogue: RouteCall<typeof syncCatalogueRoute>;
}

/**
 * Knowledge bag references. A machine-origin reference stays a candidate; only a decision made
 * by a human actor changes its status.
 */
export interface AgentBagPort {
  list: RouteCall<typeof listBagRoute>;
  create: RouteCall<typeof createReferenceRoute>;
  decide: RouteCall<typeof decideReferenceRoute>;
  history: RouteCall<typeof referenceHistoryRoute>;
}

/** A `.ambpack` archive ready to download. */
export type PackageArchive = {
  readonly filename: string;
  readonly content: Uint8Array;
};

/**
 * Package catalogue. Imports always land quarantined, activation is refused unless the package
 * is verified, and no response carries sidecar contents.
 */
export interface PackageCataloguePort {
  list: RouteCall<typeof listPackagesRoute>;
  importPackage: RouteCall<typeof importPackageRoute>;
  scan: RouteCall<typeof scanPackageRoute>;
  activate: RouteCall<typeof activatePackageRoute>;
  exportByTag(ctx: UseCaseContext, tag: string): Promise<Result<PackageArchive>>;
  /** Non-mutating overlay; the package itself never changes. */
  putFlavour: RouteCall<typeof flavourRoute>;
  decideBag: RouteCall<typeof bagDecisionRoute>;
}

export type BlueprintsRouteDeps = {
  readonly blueprints: BlueprintRegistryPort;
  readonly agents: AgentCataloguePort;
  readonly bags: AgentBagPort;
  readonly packages: PackageCataloguePort;
};

/** Registers blueprint, agent, catalogue, bag and package routes. */
export function registerBlueprintsRoutes(scope: FastifyInstance, deps: BlueprintsRouteDeps): void {
  const { blueprints, agents, bags, packages } = deps;
  registerCallRoute(scope, listBlueprintsRoute, (ctx, input) => blueprints.list(ctx, input));
  registerCallRoute(scope, effectiveRoute, (ctx, input) => blueprints.effective(ctx, input));
  registerCallRoute(scope, compileRoute, (ctx, input) => blueprints.compile(ctx, input));
  registerCallRoute(scope, runEvalsRoute, (ctx, input) => blueprints.runEvals(ctx, input));

  registerCallRoute(scope, listAgentsRoute, (ctx, input) => agents.list(ctx, input));
  registerCallRoute(scope, getAgentRoute, (ctx, input) => agents.get(ctx, input));
  registerCallRoute(scope, importAgentRoute, (ctx, input) => agents.importAgent(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, exportAgentRoute, (ctx, input) => agents.exportAgent(ctx, input));
  registerCallRoute(scope, trustAgentRoute, (ctx, input) => agents.trust(ctx, input));
  registerCallRoute(scope, pinAgentRoute, (ctx, input) => agents.pin(ctx, input));
  registerCallRoute(scope, proposeAgentRoute, (ctx, input) => agents.propose(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, listCataloguesRoute, (ctx, input) => agents.listCatalogues(ctx, input));
  registerCallRoute(
    scope,
    createCatalogueRoute,
    (ctx, input) => agents.createCatalogue(ctx, input),
    { created: true },
  );
  registerCallRoute(scope, syncCatalogueRoute, (ctx, input) => agents.syncCatalogue(ctx, input));

  registerCallRoute(scope, listBagRoute, (ctx, input) => bags.list(ctx, input));
  registerCallRoute(scope, createReferenceRoute, (ctx, input) => bags.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, decideReferenceRoute, (ctx, input) => bags.decide(ctx, input));
  registerCallRoute(scope, referenceHistoryRoute, (ctx, input) => bags.history(ctx, input));

  registerCallRoute(scope, listPackagesRoute, (ctx, input) => packages.list(ctx, input));
  registerCallRoute(scope, importPackageRoute, (ctx, input) => packages.importPackage(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, scanPackageRoute, (ctx, input) => packages.scan(ctx, input));
  registerCallRoute(scope, activatePackageRoute, (ctx, input) => packages.activate(ctx, input));
  registerTableRoute(scope, exportPackagesRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const exported = await packages.exportByTag(ctx.value, request.body.tag);
    if (!exported.ok) {
      return exported;
    }
    void reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${exported.value.filename}"`);
    return { ok: true, value: Buffer.from(exported.value.content) };
  });
  registerCallRoute(scope, flavourRoute, (ctx, input) => packages.putFlavour(ctx, input));
  registerCallRoute(scope, bagDecisionRoute, (ctx, input) => packages.decideBag(ctx, input));
}

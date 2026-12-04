// SPDX-License-Identifier: Apache-2.0
// Provenance export of a project, changeset or decision graph as JSON-LD or Turtle.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  gateProvGraph,
  serializeProvOJsonLd,
  serializeProvOTurtle,
  type ProvGraph,
  type ProvNode,
} from '@ambrosio/book-compiler';
import type { Classification } from '@ambrosio/domain-knowledge';
import { appError, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';

import type { DecisionReadPolicy, ProvGraphReader, ProvScope } from './ports/decision-graph';

const EXTERNAL_SIDECAR_URI = /^external_sidecar:/i;

export type ProvExportFormat = 'jsonld' | 'turtle';

export type ProvExportResult = {
  readonly body: string;
  readonly mediaType: 'application/ld+json' | 'text/turtle';
  readonly sha256: string;
};

function exportable(node: ProvNode): boolean {
  return node.classification !== 'restricted' && !EXTERNAL_SIDECAR_URI.test(node.id);
}

function dropUnexportable(graph: ProvGraph): ProvGraph {
  return {
    ...graph,
    entities: graph.entities.filter(exportable),
    activities: graph.activities.filter(exportable),
    agents: graph.agents.filter(exportable),
  };
}

export class ProvOExportService {
  private readonly deps: AppDeps;
  private readonly ports: {
    readonly reader: ProvGraphReader;
    readonly readPolicy: DecisionReadPolicy;
  };

  constructor(
    deps: AppDeps,
    ports: { readonly reader: ProvGraphReader; readonly readPolicy: DecisionReadPolicy },
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Loads under the ceiling and filters again here: restricted nodes and external sidecar URIs are
   * never emitted, and an edge that touches a dropped node goes with it.
   */
  async export(
    ctx: UseCaseContext,
    input: {
      readonly scope: ProvScope;
      readonly format: ProvExportFormat;
    },
  ): Promise<Result<ProvExportResult>> {
    if (input.scope.id.trim().length === 0) {
      return err(appError('validation_failed', 'an export needs a scope id'));
    }
    const loaded = await this.deps.uow.read(async (tx) => {
      const policy = await this.ports.readPolicy.readCeiling(tx, ctx);
      if (!policy.ok) {
        return policy;
      }
      const ceiling: Classification = policy.value === 'restricted' ? 'confidential' : policy.value;
      const graph = await this.ports.reader.load(tx, input.scope, ceiling);
      return graph.ok ? ok({ graph: graph.value, ceiling }) : graph;
    });
    if (!loaded.ok) {
      return loaded;
    }
    const { ceiling } = loaded.value;
    const gated = gateProvGraph(dropUnexportable(loaded.value.graph), {
      workspaceId: ctx.workspaceId,
      ceiling,
    });
    const body =
      input.format === 'jsonld' ? serializeProvOJsonLd(gated) : serializeProvOTurtle(gated);
    return ok({
      body,
      mediaType: input.format === 'jsonld' ? 'application/ld+json' : 'text/turtle',
      sha256: sha256Hex(body),
    });
  }
}

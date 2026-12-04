// SPDX-License-Identifier: Apache-2.0
// Deterministic PROV-O serialisation (JSON-LD and Turtle) of a gated provenance graph.

import { canonicalJson, invariant } from '@ambrosio/kernel';
import { CLASSIFICATIONS, type Classification } from '@ambrosio/schemas';

export type ProvNode = {
  readonly id: string;
  readonly label: string;
  readonly workspaceId: string;
  readonly classification: Classification;
  readonly at?: string;
};

export type ProvGraph = {
  readonly workspaceId: string;
  readonly entities: readonly ProvNode[];
  readonly activities: readonly ProvNode[];
  readonly agents: readonly ProvNode[];
  readonly derivedFrom: readonly { readonly from: string; readonly to: string }[];
  readonly informedBy: readonly { readonly from: string; readonly to: string }[];
  readonly generatedBy: readonly { readonly entity: string; readonly activity: string }[];
  readonly associatedWith: readonly { readonly activity: string; readonly agent: string }[];
};

export type ProvGate = { readonly workspaceId: string; readonly ceiling: Classification };

function rankClassification(classification: Classification): number {
  const index = CLASSIFICATIONS.indexOf(classification);
  if (index < 0) {
    // Fail closed: an unknown label is treated as above every export ceiling.
    return CLASSIFICATIONS.length;
  }
  return index;
}

function rankCeiling(ceiling: Classification): number {
  const index = CLASSIFICATIONS.indexOf(ceiling);
  invariant(index >= 0, 'unknown classification ceiling');
  return index;
}

/** Drops nodes from another workspace or above the ceiling, then every edge touching a dropped node. */
export function gateProvGraph(g: ProvGraph, gate: ProvGate): ProvGraph {
  const ceilingRank = rankCeiling(gate.ceiling);
  const allowed = (node: ProvNode): boolean =>
    node.workspaceId === gate.workspaceId &&
    rankClassification(node.classification) <= ceilingRank;
  const entities = g.entities.filter(allowed);
  const activities = g.activities.filter(allowed);
  const agents = g.agents.filter(allowed);
  const entityIds = new Set(entities.map((node) => node.id));
  const activityIds = new Set(activities.map((node) => node.id));
  const agentIds = new Set(agents.map((node) => node.id));
  return {
    workspaceId: gate.workspaceId,
    entities,
    activities,
    agents,
    derivedFrom: g.derivedFrom.filter((e) => entityIds.has(e.from) && entityIds.has(e.to)),
    informedBy: g.informedBy.filter((e) => activityIds.has(e.from) && activityIds.has(e.to)),
    generatedBy: g.generatedBy.filter(
      (e) => entityIds.has(e.entity) && activityIds.has(e.activity),
    ),
    associatedWith: g.associatedWith.filter(
      (e) => activityIds.has(e.activity) && agentIds.has(e.agent),
    ),
  };
}

type Kind = 'entity' | 'activity' | 'agent';

type Subject = {
  readonly iri: string;
  readonly type: string;
  readonly label: string;
  readonly time: { readonly predicate: string; readonly value: string } | null;
  readonly links: Map<string, Set<string>>;
};

function iri(workspaceId: string, kind: Kind, id: string): string {
  return `urn:ambrosio:${encodeURIComponent(workspaceId)}:${kind}:${encodeURIComponent(id)}`;
}

function buildSubjects(g: ProvGraph): Subject[] {
  const ids: Record<Kind, Set<string>> = {
    entity: new Set(g.entities.map((n) => n.id)),
    activity: new Set(g.activities.map((n) => n.id)),
    agent: new Set(g.agents.map((n) => n.id)),
  };
  const subjects = new Map<string, Subject>();
  const add = (
    nodes: readonly ProvNode[],
    kind: Kind,
    type: string,
    timePredicate: string | null,
  ): void => {
    for (const node of nodes) {
      invariant(
        node.workspaceId === g.workspaceId,
        'provenance graph holds a node from another workspace; gate it before serialising',
      );
      const key = iri(g.workspaceId, kind, node.id);
      subjects.set(key, {
        iri: key,
        type,
        label: node.label,
        time:
          node.at !== undefined && timePredicate !== null
            ? { predicate: timePredicate, value: node.at }
            : null,
        links: new Map(),
      });
    }
  };
  add(g.entities, 'entity', 'prov:Entity', 'prov:generatedAtTime');
  add(g.activities, 'activity', 'prov:Activity', 'prov:startedAtTime');
  add(g.agents, 'agent', 'prov:Agent', null);

  const link = (
    fromKind: Kind,
    from: string,
    predicate: string,
    toKind: Kind,
    to: string,
  ): void => {
    invariant(
      ids[fromKind].has(from) && ids[toKind].has(to),
      'provenance edge references an unknown node',
    );
    const subject = subjects.get(iri(g.workspaceId, fromKind, from));
    invariant(subject !== undefined, 'provenance edge references an unknown node');
    const targets = subject.links.get(predicate) ?? new Set<string>();
    targets.add(iri(g.workspaceId, toKind, to));
    subject.links.set(predicate, targets);
  };
  for (const e of g.derivedFrom) {
    link('entity', e.from, 'prov:wasDerivedFrom', 'entity', e.to);
  }
  for (const e of g.informedBy) {
    link('activity', e.from, 'prov:wasInformedBy', 'activity', e.to);
  }
  for (const e of g.generatedBy) {
    link('entity', e.entity, 'prov:wasGeneratedBy', 'activity', e.activity);
  }
  for (const e of g.associatedWith) {
    link('activity', e.activity, 'prov:wasAssociatedWith', 'agent', e.agent);
  }
  return [...subjects.values()].sort((a, b) => compare(a.iri, b.iri));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedTargets(targets: ReadonlySet<string>): string[] {
  return [...targets].sort(compare);
}

/** Serialises a gated graph as canonical JSON-LD with an inline context object. */
export function serializeProvOJsonLd(g: ProvGraph): string {
  const graph = buildSubjects(g).map((subject) => {
    const node: Record<string, unknown> = {
      '@id': subject.iri,
      '@type': subject.type,
      'rdfs:label': subject.label,
    };
    if (subject.time !== null) {
      node[subject.time.predicate] = { '@type': 'xsd:dateTime', '@value': subject.time.value };
    }
    for (const [predicate, targets] of subject.links) {
      node[predicate] = sortedTargets(targets).map((target) => ({ '@id': target }));
    }
    return node;
  });
  return canonicalJson({
    '@context': {
      prov: 'http://www.w3.org/ns/prov#',
      xsd: 'http://www.w3.org/2001/XMLSchema#',
      rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
    },
    '@graph': graph,
  });
}

function turtleLiteral(text: string): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

/** Serialises a gated graph as Turtle with sorted subjects, predicates and objects. */
export function serializeProvOTurtle(g: ProvGraph): string {
  const lines: string[] = [
    '@prefix prov: <http://www.w3.org/ns/prov#> .',
    '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
    '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
  ];
  for (const subject of buildSubjects(g)) {
    const predicates: { readonly name: string; readonly objects: string }[] = [
      { name: 'rdfs:label', objects: turtleLiteral(subject.label) },
    ];
    if (subject.time !== null) {
      predicates.push({
        name: subject.time.predicate,
        objects: `${turtleLiteral(subject.time.value)}^^xsd:dateTime`,
      });
    }
    for (const [predicate, targets] of subject.links) {
      predicates.push({
        name: predicate,
        objects: sortedTargets(targets)
          .map((target) => `<${target}>`)
          .join(', '),
      });
    }
    predicates.sort((a, b) => compare(a.name, b.name));
    lines.push('');
    lines.push(`<${subject.iri}> a ${subject.type} ;`);
    predicates.forEach((predicate, index) => {
      const end = index === predicates.length - 1 ? '.' : ';';
      lines.push(`    ${predicate.name} ${predicate.objects} ${end}`);
    });
  }
  return `${lines.join('\n')}\n`;
}

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  gateProvGraph,
  serializeProvOJsonLd,
  serializeProvOTurtle,
  type ProvGraph,
  type ProvNode,
} from './prov-o-serializer';

function node(id: string, extra?: Partial<ProvNode>): ProvNode {
  return {
    id,
    label: `label "${id}"\nline`,
    workspaceId: 'ws-1',
    classification: 'internal',
    ...extra,
  };
}

function graph(): ProvGraph {
  return {
    workspaceId: 'ws-1',
    entities: [
      node('e2', { at: '2026-01-02T00:00:00Z' }),
      node('e1'),
      node('secret', { classification: 'restricted' }),
    ],
    activities: [node('a1', { at: '2026-01-01T00:00:00Z' }), node('a2')],
    agents: [node('g1')],
    derivedFrom: [
      { from: 'e2', to: 'e1' },
      { from: 'e2', to: 'secret' },
    ],
    informedBy: [{ from: 'a2', to: 'a1' }],
    generatedBy: [
      { entity: 'e2', activity: 'a1' },
      { entity: 'secret', activity: 'a1' },
    ],
    associatedWith: [{ activity: 'a1', agent: 'g1' }],
  };
}

const gate = { workspaceId: 'ws-1', ceiling: 'confidential' } as const;

describe('provenance gating', () => {
  it('drops a restricted node and every edge that touches it', () => {
    const gated = gateProvGraph(graph(), gate);
    expect(gated.entities.map((n) => n.id)).toEqual(['e2', 'e1']);
    expect(gated.derivedFrom).toEqual([{ from: 'e2', to: 'e1' }]);
    expect(gated.generatedBy).toEqual([{ entity: 'e2', activity: 'a1' }]);
    expect(gated.associatedWith).toHaveLength(1);
  });

  it('drops a node whose classification is not recognised and every edge that touches it', () => {
    const rogue = {
      ...node('rogue'),
      classification: 'mystery' as unknown as ProvNode['classification'],
    };
    const withRogue: ProvGraph = {
      ...graph(),
      entities: [...graph().entities, rogue],
      derivedFrom: [...graph().derivedFrom, { from: 'rogue', to: 'e1' }],
    };
    const gated = gateProvGraph(withRogue, { workspaceId: 'ws-1', ceiling: 'confidential' });
    expect(gated.entities.map((n) => n.id)).not.toContain('rogue');
    expect(gated.derivedFrom.some((e) => e.from === 'rogue' || e.to === 'rogue')).toBe(false);
  });

  it('drops nodes from another workspace', () => {
    const base = graph();
    const mixed: ProvGraph = {
      ...base,
      agents: [...base.agents, node('g2', { workspaceId: 'ws-2' })],
    };
    expect(gateProvGraph(mixed, gate).agents.map((n) => n.id)).toEqual(['g1']);
  });

  it('refuses to serialise a graph that holds a foreign node', () => {
    const base = graph();
    const mixed: ProvGraph = { ...base, agents: [node('g2', { workspaceId: 'ws-2' })] };
    expect(() => serializeProvOJsonLd(mixed)).toThrow();
    expect(() => serializeProvOTurtle(mixed)).toThrow();
  });
});

describe('provenance serialisation', () => {
  it('produces JSON-LD whose every type is a prov term', () => {
    const parsed: unknown = JSON.parse(serializeProvOJsonLd(gateProvGraph(graph(), gate)));
    const doc = parsed as {
      '@context': Record<string, string>;
      '@graph': Record<string, unknown>[];
    };
    expect(doc['@context']['prov']).toBe('http://www.w3.org/ns/prov#');
    expect(doc['@graph']).toHaveLength(5);
    for (const item of doc['@graph']) {
      expect(String(item['@type'])).toMatch(/^prov:(Entity|Activity|Agent)$/);
    }
    const ids = doc['@graph'].map((item) => String(item['@id']));
    expect(ids).toEqual([...ids].sort());
    expect(ids[0]).toMatch(/^urn:ambrosio:ws-1:(activity|agent|entity):/);
  });

  it('keeps derivation edges in the JSON-LD output', () => {
    const text = serializeProvOJsonLd(gateProvGraph(graph(), gate));
    expect(text).toContain('prov:wasDerivedFrom');
    expect(text).toContain('urn:ambrosio:ws-1:entity:e1');
    expect(text).not.toContain('secret');
  });

  it('writes Turtle that follows the line grammar', () => {
    const turtle = serializeProvOTurtle(gateProvGraph(graph(), gate));
    const lines = turtle.split('\n');
    expect(lines.slice(0, 3).every((line) => /^@prefix [a-z]+: <[^>]+> \.$/.test(line))).toBe(true);
    let open = false;
    for (const line of lines.slice(3)) {
      if (line === '') {
        expect(open).toBe(false);
        continue;
      }
      if (line.startsWith('<')) {
        expect(open).toBe(false);
        expect(line).toMatch(/^<urn:[^>\s]+> a prov:(Entity|Activity|Agent) ;$/);
        open = true;
        continue;
      }
      expect(open).toBe(true);
      expect(line).toMatch(/^ {4}[a-z]+:[A-Za-z]+ .+ [;.]$/);
      if (line.endsWith(' .')) {
        open = false;
      }
    }
    expect(open).toBe(false);
    expect(turtle).toContain('\\"e2\\"\\nline');
    expect(turtle).toContain('^^xsd:dateTime');
  });

  it('is byte-identical across runs with shuffled input order', () => {
    const base = gateProvGraph(graph(), gate);
    const shuffled: ProvGraph = {
      ...base,
      entities: [...base.entities].reverse(),
      activities: [...base.activities].reverse(),
      derivedFrom: [...base.derivedFrom].reverse(),
      generatedBy: [...base.generatedBy].reverse(),
    };
    expect(serializeProvOTurtle(shuffled)).toBe(serializeProvOTurtle(base));
    expect(serializeProvOJsonLd(shuffled)).toBe(serializeProvOJsonLd(base));
    expect(serializeProvOTurtle(base)).toBe(serializeProvOTurtle(base));
  });
});

// SPDX-License-Identifier: Apache-2.0
import type { AppDeps } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ProvGraph, ProvNode } from '@ambrosio/book-compiler';
import { sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { ProvOExportService } from './prov-o-export-service';
import {
  FixedDecisionReadPolicy,
  InMemoryProvGraphs,
  MutableClock,
  TEST_WORKSPACE_ID,
  sequentialIds,
  testContext,
} from './testing';

const ctx = testContext();

function node(id: string, classification: ProvNode['classification'] = 'internal'): ProvNode {
  return { id, label: `label ${id}`, workspaceId: TEST_WORKSPACE_ID, classification };
}

function graph(): ProvGraph {
  return {
    workspaceId: TEST_WORKSPACE_ID,
    entities: [node('e2'), node('e1'), node('secret', 'restricted'), node('external_sidecar:blob')],
    activities: [node('a1')],
    agents: [node('g1')],
    derivedFrom: [
      { from: 'e1', to: 'e2' },
      { from: 'e1', to: 'secret' },
      { from: 'e1', to: 'external_sidecar:blob' },
    ],
    informedBy: [],
    generatedBy: [
      { entity: 'e1', activity: 'a1' },
      { entity: 'secret', activity: 'a1' },
    ],
    associatedWith: [{ activity: 'a1', agent: 'g1' }],
  };
}

function build() {
  const deps: AppDeps = {
    clock: new MutableClock(),
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const reader = new InMemoryProvGraphs();
  reader.graphs.set('project:p1', graph());
  reader.graphs.set('changeset:empty', {
    workspaceId: TEST_WORKSPACE_ID,
    entities: [],
    activities: [],
    agents: [],
    derivedFrom: [],
    informedBy: [],
    generatedBy: [],
    associatedWith: [],
  });
  const readPolicy = new FixedDecisionReadPolicy();
  return { service: new ProvOExportService(deps, { reader, readPolicy }), reader, readPolicy };
}

describe('ProvOExportService', () => {
  it('emits JSON-LD with the PROV context', async () => {
    const result = await build().service.export(ctx, {
      scope: { kind: 'project', id: 'p1' },
      format: 'jsonld',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.mediaType).toBe('application/ld+json');
      expect(
        (JSON.parse(result.value.body) as { '@context': { prov: string } })['@context'].prov,
      ).toBe('http://www.w3.org/ns/prov#');
      expect(result.value.sha256).toBe(sha256Hex(result.value.body));
    }
  });

  it('emits Turtle that starts with the prov prefix', async () => {
    const result = await build().service.export(ctx, {
      scope: { kind: 'project', id: 'p1' },
      format: 'turtle',
    });
    expect(result.ok && result.value.body.startsWith('@prefix prov:')).toBe(true);
    expect(result.ok && result.value.mediaType).toBe('text/turtle');
  });

  it('leaves out restricted nodes, external sidecar URIs and their edges', async () => {
    const h = build();
    h.readPolicy.ceiling = 'restricted';
    const result = await h.service.export(ctx, {
      scope: { kind: 'project', id: 'p1' },
      format: 'turtle',
    });
    expect(h.reader.ceilings).toEqual(['confidential']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.body).not.toContain('secret');
      expect(result.value.body).not.toContain('external_sidecar');
      expect(result.value.body).toContain('label e1');
    }
  });

  it('produces the same digest for two exports', async () => {
    const h = build();
    const input = { scope: { kind: 'project', id: 'p1' }, format: 'jsonld' } as const;
    const first = await h.service.export(ctx, input);
    const second = await h.service.export(ctx, input);
    expect(first.ok && second.ok && first.value.sha256 === second.value.sha256).toBe(true);
  });

  it('returns a valid bundle for an empty graph', async () => {
    const result = await build().service.export(ctx, {
      scope: { kind: 'changeset', id: 'empty' },
      format: 'jsonld',
    });
    expect(result.ok && (JSON.parse(result.value.body) as { '@graph': unknown })['@graph']).toEqual(
      [],
    );
  });

  it('returns not found for an unknown scope', async () => {
    const result = await build().service.export(ctx, {
      scope: { kind: 'decision', id: 'nope' },
      format: 'jsonld',
    });
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

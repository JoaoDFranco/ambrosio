// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { KnowledgeUnit } from './unit';
import {
  EMPTY_WORKSPACE_LINK_POLICY,
  traverseRelations,
  validateRelation,
  type Relation,
  type WorkspaceLinkPolicy,
} from './relations';

const at = '2026-06-01T00:00:00.000Z';

function unit(overrides: Partial<KnowledgeUnit>): KnowledgeUnit {
  return {
    id: 'unit-default',
    workspaceId: 'ws-work',
    key: 'acme/example/default',
    flavour: 'concept',
    status: 'accepted',
    currentRevisionId: 'rev-1',
    dok: 1,
    confidence: 'supported',
    humanConfirmed: true,
    classification: 'internal',
    halfLife: 'short',
    scope: { domains: ['platform'], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function relation(overrides: Partial<Relation>): Relation {
  return {
    id: 'rel-1',
    fromUnit: 'unit-a',
    toUnit: 'unit-b',
    relation: 'supports',
    origin: 'human',
    status: 'accepted',
    validFrom: null,
    validTo: null,
    ...overrides,
  };
}

describe('validateRelation', () => {
  it('rejects self-relations, unknown kinds, inverted validity windows and duplicate active relations with validation_failed', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['unit-a', unit({ id: 'unit-a', key: 'acme/a' })],
      ['unit-b', unit({ id: 'unit-b', key: 'acme/b' })],
    ]);
    const base = relation({ fromUnit: 'unit-a', toUnit: 'unit-b' });

    const selfRelation = validateRelation({
      relation: { ...base, toUnit: 'unit-a' },
      units,
      existing: [],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(selfRelation.ok).toBe(false);
    if (!selfRelation.ok) {
      expect(selfRelation.error.code).toBe('validation_failed');
    }

    const unknownKind = validateRelation({
      relation: { ...base, relation: 'unknown' as Relation['relation'] },
      units,
      existing: [],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(unknownKind.ok).toBe(false);
    if (!unknownKind.ok) {
      expect(unknownKind.error.code).toBe('validation_failed');
    }

    const invertedWindow = validateRelation({
      relation: {
        ...base,
        validFrom: '2026-06-02T00:00:00.000Z',
        validTo: '2026-06-01T00:00:00.000Z',
      },
      units,
      existing: [],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(invertedWindow.ok).toBe(false);
    if (!invertedWindow.ok) {
      expect(invertedWindow.error.code).toBe('validation_failed');
    }

    const duplicate = validateRelation({
      relation: { ...base, id: 'rel-new' },
      units,
      existing: [base],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('validation_failed');
    }
  });

  it('rejects relations whose endpoints are missing from the units map', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['unit-a', unit({ id: 'unit-a', key: 'acme/a' })],
    ]);
    const missingEndpoint = validateRelation({
      relation: relation({ fromUnit: 'unit-a', toUnit: 'unit-missing' }),
      units,
      existing: [],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(missingEndpoint.ok).toBe(false);
    if (!missingEndpoint.ok) {
      expect(missingEndpoint.error.code).toBe('validation_failed');
    }
  });

  it('allows a new relation when the only duplicate is retired', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['unit-a', unit({ id: 'unit-a', key: 'acme/a' })],
      ['unit-b', unit({ id: 'unit-b', key: 'acme/b' })],
    ]);
    const retired = relation({ id: 'rel-old', status: 'retired' });
    const fresh = validateRelation({
      relation: { ...retired, id: 'rel-new', status: 'accepted' },
      units,
      existing: [retired],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(fresh.ok).toBe(true);
  });

  it('forbids cross-workspace relations unless the link policy allows the directed pair', () => {
    const work = unit({ id: 'unit-work', workspaceId: 'ws-work', key: 'acme/work' });
    const lit = unit({ id: 'unit-lit', workspaceId: 'ws-lit', key: 'literature/book' });
    const units = new Map([
      ['unit-work', work],
      ['unit-lit', lit],
    ]);
    const cite = relation({
      id: 'rel-cross',
      fromUnit: 'unit-work',
      toUnit: 'unit-lit',
      relation: 'cites',
    });

    const forbidden = validateRelation({
      relation: cite,
      units,
      existing: [],
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('forbidden');
    }

    const policy: WorkspaceLinkPolicy = {
      allowed: [{ fromWorkspaceId: 'ws-work', toWorkspaceId: 'ws-lit' }],
    };
    const allowed = validateRelation({
      relation: cite,
      units,
      existing: [],
      linkPolicy: policy,
    });
    expect(allowed.ok).toBe(true);
  });
});

describe('traverseRelations', () => {
  it('follows accepted, currently valid relations up to two hops, is cycle-safe and orders by hop then key', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['seed', unit({ id: 'seed', key: 'acme/seed' })],
      ['mid', unit({ id: 'mid', key: 'acme/mid' })],
      ['far', unit({ id: 'far', key: 'acme/far' })],
      ['loop', unit({ id: 'loop', key: 'acme/loop' })],
      ['hop1-a', unit({ id: 'hop1-a', key: 'acme/hop1-a' })],
      ['hop1-b', unit({ id: 'hop1-b', key: 'acme/hop1-b' })],
    ]);
    const relations: Relation[] = [
      relation({ id: 'r1', fromUnit: 'seed', toUnit: 'mid' }),
      relation({ id: 'r2', fromUnit: 'mid', toUnit: 'far' }),
      relation({ id: 'r3', fromUnit: 'far', toUnit: 'loop' }),
      relation({ id: 'r4', fromUnit: 'loop', toUnit: 'seed' }),
      relation({ id: 'r5', fromUnit: 'seed', toUnit: 'hop1-b' }),
      relation({ id: 'r6', fromUnit: 'seed', toUnit: 'hop1-a' }),
      relation({
        id: 'r-retired',
        fromUnit: 'seed',
        toUnit: 'loop',
        status: 'retired',
      }),
      relation({
        id: 'r-proposed',
        fromUnit: 'seed',
        toUnit: 'loop',
        status: 'proposed',
      }),
      relation({
        id: 'r-future',
        fromUnit: 'seed',
        toUnit: 'loop',
        validFrom: '2026-12-01T00:00:00.000Z',
        validTo: null,
      }),
      relation({
        id: 'r-expired',
        fromUnit: 'mid',
        toUnit: 'loop',
        validFrom: '2026-01-01T00:00:00.000Z',
        validTo: '2026-05-01T00:00:00.000Z',
      }),
      relation({
        id: 'r-valid-window',
        fromUnit: 'far',
        toUnit: 'hop1-a',
        validFrom: '2026-05-15T00:00:00.000Z',
        validTo: '2026-06-15T00:00:00.000Z',
      }),
    ];

    const result = traverseRelations(['seed'], relations, units, {
      at,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.map((hit) => [hit.unitKey, hit.hops])).toEqual([
        ['acme/hop1-a', 1],
        ['acme/hop1-b', 1],
        ['acme/mid', 1],
        ['acme/far', 2],
      ]);
      const midHit = result.value.find((hit) => hit.unitId === 'mid');
      expect(midHit?.path).toEqual(['r1']);
      const farHit = result.value.find((hit) => hit.unitId === 'far');
      expect(farHit?.path).toEqual(['r1', 'r2']);
    }

    const oneHop = traverseRelations(['seed'], relations, units, {
      maxHops: 1,
      at,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(oneHop.ok).toBe(true);
    if (oneHop.ok) {
      expect(oneHop.value.every((hit) => hit.hops === 1)).toBe(true);
      expect(oneHop.value.some((hit) => hit.unitId === 'far')).toBe(false);
    }

    const invalidHops = traverseRelations(['seed'], relations, units, {
      maxHops: 3,
      at,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(invalidHops.ok).toBe(false);
  });

  it('does not return the seed as a hop-2 hit through a two-node cycle', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['seed', unit({ id: 'seed', key: 'acme/seed' })],
      ['other', unit({ id: 'other', key: 'acme/other' })],
    ]);
    const relations: Relation[] = [
      relation({ id: 'r-ab', fromUnit: 'seed', toUnit: 'other' }),
      relation({ id: 'r-ba', fromUnit: 'other', toUnit: 'seed' }),
    ];
    const result = traverseRelations(['seed'], relations, units, {
      at,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.some((hit) => hit.unitId === 'seed')).toBe(false);
      expect(result.value.map((hit) => hit.unitId)).toEqual(['other']);
    }
  });

  it('never reaches a unit in another workspace through an intermediate unit without link policy', () => {
    const work = unit({ id: 'seed', workspaceId: 'ws-work', key: 'acme/seed' });
    const bridge = unit({ id: 'bridge', workspaceId: 'ws-work', key: 'acme/bridge' });
    const lit = unit({ id: 'lit', workspaceId: 'ws-lit', key: 'literature/note' });
    const units = new Map([
      ['seed', work],
      ['bridge', bridge],
      ['lit', lit],
    ]);
    const relations: Relation[] = [
      relation({ id: 'r-bridge', fromUnit: 'seed', toUnit: 'bridge' }),
      relation({
        id: 'r-cross',
        fromUnit: 'bridge',
        toUnit: 'lit',
        relation: 'cites',
      }),
    ];

    const blocked = traverseRelations(['seed'], relations, units, {
      maxHops: 2,
      at,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
    });
    expect(blocked.ok).toBe(true);
    if (blocked.ok) {
      expect(blocked.value.some((hit) => hit.unitId === 'lit')).toBe(false);
    }

    const policy: WorkspaceLinkPolicy = {
      allowed: [{ fromWorkspaceId: 'ws-work', toWorkspaceId: 'ws-lit' }],
    };
    const allowed = traverseRelations(['seed'], relations, units, {
      maxHops: 2,
      at,
      linkPolicy: policy,
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.value.some((hit) => hit.unitId === 'lit')).toBe(true);
    }
  });

  it('does not reach a hop-2 workspace when only seed-to-bridge and bridge-to-target links exist', () => {
    const wsA = 'ws-a';
    const wsB = 'ws-b';
    const wsC = 'ws-c';
    const units = new Map<string, KnowledgeUnit>([
      ['seed', unit({ id: 'seed', workspaceId: wsA, key: 'acme/seed' })],
      ['bridge', unit({ id: 'bridge', workspaceId: wsB, key: 'acme/bridge' })],
      ['target', unit({ id: 'target', workspaceId: wsC, key: 'acme/target' })],
    ]);
    const relations: Relation[] = [
      relation({ id: 'r-ab', fromUnit: 'seed', toUnit: 'bridge' }),
      relation({ id: 'r-bc', fromUnit: 'bridge', toUnit: 'target', relation: 'cites' }),
    ];
    const policy: WorkspaceLinkPolicy = {
      allowed: [
        { fromWorkspaceId: wsA, toWorkspaceId: wsB },
        { fromWorkspaceId: wsB, toWorkspaceId: wsC },
      ],
    };
    const result = traverseRelations(['seed'], relations, units, {
      maxHops: 2,
      at,
      linkPolicy: policy,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.some((hit) => hit.unitId === 'bridge')).toBe(true);
      expect(result.value.some((hit) => hit.unitId === 'target')).toBe(false);
    }
  });
});

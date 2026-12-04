// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { HOVER_EXPLAINER_SCHEMA_ID, HoverCodeExplainerPayloadSchema } from './hover-explainer-v2';

const PAYLOAD = {
  repoSlug: 'example-repo',
  filePath: 'src/orders/order-planner.ts',
  blobSha: 'abc123',
  astNodeRange: { startLine: 10, startCol: 2, endLine: 24, endCol: 3 },
  symbol: 'OrderPlanner.publishDueWindow',
  latencyMs: 120,
  what: {
    summarySte100: 'Publishes orders that are due.',
    signature: 'publishDueWindow(now: Date): void',
    microExample: 'planner.publishDueWindow(new Date());',
    docRefs: [{ ref: 'docs/orders.md', note: 'Window rules' }],
  },
  why: {
    governingUnits: ['orders/publication@r3'],
    callers: ['OrderScheduler.tick'],
    callees: ['OrderStore.markPublished'],
    blastRadiusSummary: 'Affects order publication only.',
  },
  actions: { canSteerPatch: true, canLockAsPreference: false },
};

describe('hover explainer payload schema', () => {
  it('registers the versioned schema id', () => {
    expect(HoverCodeExplainerPayloadSchema.$id).toBe(HOVER_EXPLAINER_SCHEMA_ID);
  });

  it('round-trips a payload and rejects extra properties', () => {
    expect(Value.Check(HoverCodeExplainerPayloadSchema, PAYLOAD)).toBe(true);
    expect(Value.Check(HoverCodeExplainerPayloadSchema, { ...PAYLOAD, extra: 1 })).toBe(false);
  });

  it('enforces the governing unit key@revision pattern', () => {
    const bad = { ...PAYLOAD, why: { ...PAYLOAD.why, governingUnits: ['orders/publication'] } };
    expect(Value.Check(HoverCodeExplainerPayloadSchema, bad)).toBe(false);
  });

  it('rejects absolute and parent-relative file paths', () => {
    expect(Value.Check(HoverCodeExplainerPayloadSchema, { ...PAYLOAD, filePath: '/etc/x' })).toBe(
      false,
    );
    expect(Value.Check(HoverCodeExplainerPayloadSchema, { ...PAYLOAD, filePath: '../x.ts' })).toBe(
      false,
    );
  });

  it('limits the micro example to three lines', () => {
    const four = { ...PAYLOAD, what: { ...PAYLOAD.what, microExample: 'a\nb\nc\nd' } };
    expect(Value.Check(HoverCodeExplainerPayloadSchema, four)).toBe(false);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  contextHeader,
  indexText,
  packCacheKey,
  routeQuery,
} from './context-header-and-multipart-router';

describe('contextHeader', () => {
  it('renders source, scope, path and validity', () => {
    expect(
      contextHeader({
        sourceTitle: 'Runbook',
        scope: 'acme/payments',
        breadcrumb: ['Ops', 'Failover'],
        validFrom: '2026-07-15',
      }),
    ).toBe(
      '[Context Header: source=Runbook | scope=acme/payments | path=Ops > Failover | valid=2026-07-15]',
    );
  });

  it('reports unknown validity and escapes pipes and brackets', () => {
    const header = contextHeader({
      sourceTitle: 'A|B [draft]',
      scope: 's',
      breadcrumb: [],
      validFrom: null,
    });
    expect(header).toContain('source=A\\|B \\[draft\\]');
    expect(header).toContain('valid=unknown]');
  });

  it('prefixes the chunk without changing raw offsets', () => {
    const chunk = 'The timeout is 30s.';
    const header = '[Context Header: source=x | scope=y | path= | valid=unknown]';
    const text = indexText(header, chunk);
    expect(text).toBe(`${header}\n${chunk}`);
    expect(text.slice(header.length + 1)).toBe(chunk);
    expect(chunk.indexOf('30s')).toBe(15);
  });
});

describe('routeQuery', () => {
  it('routes a three-part compound query to retrieval, SQL and causal modes', () => {
    const routed = routeQuery(
      'summarize the failover runbook; how many incidents closed last week and also why did the ledger migration happen?',
    );
    expect(routed.map((r) => r.modality)).toEqual(['hybrid_rag', 'semantic_sql', 'causal_cte']);
    expect(routed[0]?.text).toBe('summarize the failover runbook');
  });

  it('merges clauses beyond the fourth into the last one', () => {
    const routed = routeQuery('a; b; c; d; e; f');
    expect(routed).toHaveLength(4);
    expect(routed[3]?.text).toBe('d; e; f');
  });

  it('returns nothing for blank input and one clause for a simple question', () => {
    expect(routeQuery('  ')).toEqual([]);
    expect(routeQuery('what is the retry policy')).toHaveLength(1);
  });
});

describe('packCacheKey', () => {
  const key = {
    queryHash: 'q',
    workspaceId: 'w',
    classificationCeiling: 'internal',
    changesetWatermark: '7',
    asOf: null,
    visibilityEpoch: 'e1',
  };

  it('ignores property order', () => {
    const reordered = {
      asOf: null,
      visibilityEpoch: 'e1',
      changesetWatermark: '7',
      classificationCeiling: 'internal',
      workspaceId: 'w',
      queryHash: 'q',
    };
    expect(packCacheKey(key)).toBe(packCacheKey(reordered));
    expect(packCacheKey(key)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes when any component changes', () => {
    expect(packCacheKey({ ...key, changesetWatermark: '8' })).not.toBe(packCacheKey(key));
    expect(packCacheKey({ ...key, asOf: '2026-01-01' })).not.toBe(packCacheKey(key));
    expect(packCacheKey({ ...key, visibilityEpoch: 'e2' })).not.toBe(packCacheKey(key));
  });
});

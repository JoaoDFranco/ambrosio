// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { orderPrStack } from './pr-stack';

describe('orderPrStack', () => {
  it('orders migration then code then cleanup with each base on the previous head', () => {
    const expectedPrs = [
      { key: 'migration', repo: 'acme/monolith', title: 'Migration' },
      { key: 'code', repo: 'acme/monolith', title: 'Code change' },
      { key: 'cleanup', repo: 'acme/monolith', title: 'Cleanup' },
    ];
    const prEdges = [
      { from: 'code', to: 'migration', kind: 'stacked_on' as const },
      { from: 'cleanup', to: 'code', kind: 'stacked_on' as const },
    ];
    const result = orderPrStack(expectedPrs, prEdges, 'develop');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.map((entry) => entry.key)).toEqual(['migration', 'code', 'cleanup']);
    expect(result.value[0]?.baseBranch).toBe('develop');
    expect(result.value[1]?.baseBranch).toBe(result.value[0]?.headBranch);
    expect(result.value[2]?.baseBranch).toBe(result.value[1]?.headBranch);
  });

  it('rejects cyclic or cross-repository stacked_on edges', () => {
    const prs = [
      { key: 'a', repo: 'org/one', title: 'A' },
      { key: 'b', repo: 'org/one', title: 'B' },
      { key: 'c', repo: 'org/two', title: 'C' },
    ];
    expect(orderPrStack(prs, [{ from: 'a', to: 'c', kind: 'stacked_on' }])).toMatchObject({
      ok: false,
    });
    expect(
      orderPrStack(
        [
          { key: 'a', repo: 'org/one', title: 'A' },
          { key: 'b', repo: 'org/one', title: 'B' },
        ],
        [
          { from: 'a', to: 'b', kind: 'stacked_on' },
          { from: 'b', to: 'a', kind: 'stacked_on' },
        ],
      ),
    ).toMatchObject({ ok: false });
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  LAYER_ORDER,
  LAYERS,
  LOCKING_LAYERS,
  compareLayerInputs,
  mergeLayers,
  layerRank,
} from '@ambrosio/domain-packs';

describe('layer precedence helpers', () => {
  it('layerRank and LOCKING_LAYERS match the declared precedence', () => {
    expect(LAYERS).toEqual(LAYER_ORDER);
    expect([...LAYERS]).toEqual(['core', 'org', 'brain', 'project', 'personal', 'run']);
    expect(LOCKING_LAYERS).toEqual(['core', 'org']);
    for (let index = 0; index < LAYERS.length; index += 1) {
      expect(layerRank(LAYERS[index] ?? 'core')).toBe(index);
    }
  });

  it('same-layer inputs retain caller order when ranks tie', () => {
    const forward = mergeLayers([
      { layer: 'project', packId: 'first', config: { marker: 1 } },
      { layer: 'project', packId: 'second', config: { marker: 2 } },
    ]);
    const reverse = mergeLayers([
      { layer: 'project', packId: 'second', config: { marker: 2 } },
      { layer: 'project', packId: 'first', config: { marker: 1 } },
    ]);
    expect(forward.ok).toBe(true);
    expect(reverse.ok).toBe(true);
    if (!forward.ok || !reverse.ok) {
      return;
    }
    expect((forward.value.effective as Record<string, unknown>).marker).toBe(2);
    expect((reverse.value.effective as Record<string, unknown>).marker).toBe(1);
  });

  it('compareLayerInputs sorts by rank, then binding order, then pack id', () => {
    const inputs = [
      { layer: 'brain', order: 1, packId: 'b', config: {} },
      { layer: 'project', packId: 'p', config: {} },
      { layer: 'brain', order: 0, packId: 'z', config: {} },
      { layer: 'brain', order: 0, packId: 'a', config: {} },
      { layer: 'org', packId: 'o', config: {} },
    ] as const;
    const sorted = [...inputs].sort(compareLayerInputs).map((input) => input.packId);
    expect(sorted).toEqual(['o', 'a', 'z', 'b', 'p']);
  });
});

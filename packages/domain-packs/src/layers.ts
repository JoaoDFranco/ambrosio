// SPDX-License-Identifier: Apache-2.0
// Pack layer precedence for configuration overlays.

import { LAYER_ORDER, LAYERS, type Layer } from '@ambrosio/schemas';

export { LAYER_ORDER, LAYERS, type Layer };

/** Layers that may declare locked configuration paths. */
export const LOCKING_LAYERS = ['core', 'org'] as const satisfies readonly Layer[];

const LAYER_RANK: Readonly<Record<Layer, number>> = {
  core: 0,
  org: 1,
  brain: 2,
  project: 3,
  personal: 4,
  run: 5,
};

/** Lower rank means lower precedence; missing layers are not passed as inputs. */
export function layerRank(layer: Layer): number {
  return LAYER_RANK[layer];
}

/** One pack contribution at a configuration layer. */
export type LayerInput = {
  readonly layer: Layer;
  readonly packId: string;
  /** Binding order for mounted brains; required when the layer is `brain`. */
  readonly order?: number;
  /** Populated for mounted brain inputs. */
  readonly brainKey?: string;
  readonly file?: string;
  readonly config: unknown;
  readonly lockedKeys?: readonly string[];
};

/** Orders inputs by layer rank, then binding order, then pack id. */
export function compareLayerInputs(left: LayerInput, right: LayerInput): number {
  const rankDelta = layerRank(left.layer) - layerRank(right.layer);
  if (rankDelta !== 0) {
    return rankDelta;
  }
  const orderDelta = (left.order ?? 0) - (right.order ?? 0);
  if (orderDelta !== 0) {
    return orderDelta;
  }
  return left.packId < right.packId ? -1 : left.packId > right.packId ? 1 : 0;
}

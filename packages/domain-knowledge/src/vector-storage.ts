// SPDX-License-Identifier: Apache-2.0
// Chooses the storage precision of an embedding index. Quantised storage costs recall and only pays
// off on a large index, so a small index always stays at full precision.

export const VECTOR_STORAGES = ['float32', 'halfvec', 'int8_binary_rescore'] as const;

export type VectorStorage = (typeof VECTOR_STORAGES)[number];

/** Smallest chunk count at which a quantised index is used. */
export const QUANTISATION_MIN_CHUNKS = 25_000;

/** The requested storage when the index is large enough to quantise, otherwise full precision. */
export function vectorStorageFor(chunkCount: number, requested: VectorStorage): VectorStorage {
  if (!Number.isInteger(chunkCount) || chunkCount < 0) {
    return 'float32';
  }
  return chunkCount >= QUANTISATION_MIN_CHUNKS ? requested : 'float32';
}

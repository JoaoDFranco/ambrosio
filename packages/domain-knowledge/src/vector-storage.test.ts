// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { QUANTISATION_MIN_CHUNKS, vectorStorageFor } from './vector-storage';

describe('vectorStorageFor', () => {
  it('keeps full precision below the quantisation threshold', () => {
    expect(vectorStorageFor(QUANTISATION_MIN_CHUNKS - 1, 'int8_binary_rescore')).toBe('float32');
    expect(vectorStorageFor(0, 'halfvec')).toBe('float32');
  });

  it('uses the requested storage at and above the threshold', () => {
    expect(vectorStorageFor(QUANTISATION_MIN_CHUNKS, 'int8_binary_rescore')).toBe(
      'int8_binary_rescore',
    );
    expect(vectorStorageFor(QUANTISATION_MIN_CHUNKS * 2, 'halfvec')).toBe('halfvec');
  });

  it('keeps full precision when the chunk count is not a count', () => {
    expect(vectorStorageFor(Number.NaN, 'halfvec')).toBe('float32');
    expect(vectorStorageFor(-5, 'halfvec')).toBe('float32');
  });
});

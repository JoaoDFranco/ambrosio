// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { buildAcMatrix } from './ac-matrix';

describe('buildAcMatrix', () => {
  const criteria = [
    { id: 'ac1', text: 'First criterion' },
    { id: 'ac2', text: 'Second criterion' },
  ];

  it('marks each criterion covered, partial or missing from its evidence', () => {
    const matrix = buildAcMatrix(
      criteria,
      [
        { criterionId: 'ac1', paths: ['src/a.ts'], status: 'covered' },
        { criterionId: 'ac2', paths: ['tests/b.test.ts'], status: 'partial' },
      ],
      ['src/a.ts', 'tests/b.test.ts', 'src/unmapped.ts'],
    );
    expect(matrix.rows[0]?.status).toBe('covered');
    expect(matrix.rows[1]?.status).toBe('partial');
    expect(matrix.outOfScopeChanges).toEqual(['src/unmapped.ts']);
  });

  it('lists criteria without evidence as missing', () => {
    const matrix = buildAcMatrix(criteria, [], ['only.ts']);
    expect(matrix.rows.every((row) => row.status === 'missing')).toBe(true);
    expect(matrix.outOfScopeChanges).toEqual(['only.ts']);
  });
});

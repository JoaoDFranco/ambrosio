// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { isErr, isOk } from '@ambrosio/kernel';

import { EXPECTED_SCHEMA_VERSION, evaluateSchemaHistory } from './schema-version.js';

describe('evaluateSchemaHistory', () => {
  it('returns ok only when the highest successful version equals EXPECTED_SCHEMA_VERSION', () => {
    const rows = [
      { version: '001', success: true, installed_rank: 1 },
      { version: null, success: true, installed_rank: 2 },
    ];
    const match = evaluateSchemaHistory(rows, EXPECTED_SCHEMA_VERSION);
    expect(isOk(match)).toBe(true);
    if (isOk(match)) {
      expect(match.value.version).toBe(EXPECTED_SCHEMA_VERSION);
    }
  });

  it('returns schema_mismatch for a failed migration row, an older version or a newer version', () => {
    const failed = evaluateSchemaHistory(
      [{ version: '011', success: false, installed_rank: 11 }],
      EXPECTED_SCHEMA_VERSION,
    );
    expect(isErr(failed)).toBe(true);
    if (isErr(failed)) {
      expect(failed.error.details?.['reason']).toBe('failed_migration');
    }

    const behind = evaluateSchemaHistory(
      [{ version: '010', success: true, installed_rank: 10 }],
      '011',
    );
    expect(isErr(behind)).toBe(true);
    if (isErr(behind)) {
      expect(behind.error.details?.['reason']).toBe('behind');
    }

    const ahead = evaluateSchemaHistory(
      [{ version: '012', success: true, installed_rank: 12 }],
      '011',
    );
    expect(isErr(ahead)).toBe(true);
    if (isErr(ahead)) {
      expect(ahead.error.details?.['reason']).toBe('ahead');
    }
  });

  it('ignores repeatable migrations when picking the current version', () => {
    const rows = [
      { version: '011', success: true, installed_rank: 11 },
      { version: null, success: true, installed_rank: 20 },
    ];
    const result = evaluateSchemaHistory(rows, '011');
    expect(isOk(result)).toBe(true);
  });
});

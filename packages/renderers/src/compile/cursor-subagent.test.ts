// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import { compileCursorSubagent } from './cursor-subagent';

describe('compileCursorSubagent', () => {
  it('emits a cursor agents markdown file with name and description frontmatter', () => {
    const result = compileCursorSubagent({
      name: 'verifier',
      description: 'Checks implementation against acceptance criteria.',
      instructions: 'Compare the diff to the ticket.',
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files).toHaveLength(1);
    const file = result.value.files[0];
    expect(file?.path).toBe('.cursor/agents/verifier.md');
    expect(file?.content).toContain('name: verifier');
    expect(file?.content).toContain(
      'description: Checks implementation against acceptance criteria.',
    );
  });

  it('returns validation_failed when description is empty', () => {
    const result = compileCursorSubagent({
      name: 'verifier',
      description: '',
      instructions: 'Compare the diff to the ticket.',
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('rejects instructions that embed a credential value', () => {
    const result = compileCursorSubagent({
      name: 'verifier',
      description: 'Verifies work.',
      instructions: 'Call the API with Authorization: Bearer abcdefghijklmnop1234',
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});

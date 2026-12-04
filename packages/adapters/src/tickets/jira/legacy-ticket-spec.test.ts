// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { decodeStoredTicketSpec } from './legacy-ticket-spec';

const shared = {
  schema: 'ambrosio.ticket/spike@1',
  draftId: '018f1234-5678-7890-abcd-ef1234567890',
  origin: 'studio',
  flavour: { key: 'spike', version: '1.0.0' },
  title: 'Validate local streaming',
  sections: { goal: 'Confirm event streaming.' },
  references: [],
  classification: 'internal',
};

describe('decodeStoredTicketSpec', () => {
  it('converts the stored vendor block into a neutral target', () => {
    const result = decodeStoredTicketSpec({
      ...shared,
      jira: {
        site: 'example',
        project: 'DEMO',
        issueType: 'Spike',
        parent: 'DEMO-100',
        boardId: '42',
        sprint: '7',
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.target).toEqual({
      provider: 'jira',
      container: 'DEMO',
      kind: 'Spike',
      parentKey: 'DEMO-100',
      boardId: '42',
      iterationId: '7',
    });
    expect('jira' in result.value).toBe(false);
  });

  it('omits optional target keys that the stored block did not carry', () => {
    const result = decodeStoredTicketSpec({
      ...shared,
      jira: { site: 'example', project: 'DEMO', issueType: 'Task' },
    });
    expect(result.ok && result.value.target).toEqual({
      provider: 'jira',
      container: 'DEMO',
      kind: 'Task',
    });
  });

  it('passes the current shape through unchanged', () => {
    const current = {
      ...shared,
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    };
    const result = decodeStoredTicketSpec(current);
    expect(result.ok && result.value).toEqual(current);
  });

  it('rejects malformed input with validation_failed', () => {
    const inputs: unknown[] = [
      null,
      'text',
      [],
      shared,
      { ...shared, jira: { project: 'DEMO' } },
      { ...shared, jira: 'DEMO' },
      { ...shared, target: { provider: 'Bad Id', container: 'DEMO', kind: 'Spike' } },
    ];
    for (const input of inputs) {
      const result = decodeStoredTicketSpec(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });
});

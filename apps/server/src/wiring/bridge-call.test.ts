// SPDX-License-Identifier: Apache-2.0
import { appError, err, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { backgroundJob, callProvider, remoteTokensOf } from './bridge-call.js';
import { TEST_CONTEXT, batchResult } from './test-support.js';

describe('callProvider', () => {
  it('returns a successful result unchanged', async () => {
    const result = await callProvider('a call', () => Promise.resolve(ok(7)));

    expect(result).toEqual(ok(7));
  });

  it('returns a failed result unchanged', async () => {
    const failure = err(appError('conflict', 'busy', { id: 'a' }));

    const result = await callProvider('a call', () => Promise.resolve(failure));

    expect(result).toBe(failure);
  });

  it('turns a thrown failure into external_failed and keeps the cause', async () => {
    const cause = new Error('socket closed');

    const result = await callProvider('a call', () => Promise.reject(cause));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
      expect(result.error.cause).toBe(cause);
      expect(result.error.details).toEqual({ operation: 'a call' });
    }
  });
});

describe('backgroundJob', () => {
  it('sends a background-lane job under the scope limits', () => {
    const job = backgroundJob(
      { ctx: TEST_CONTEXT, budgetWindow: '2026-03-02', containsCode: true },
      { jobType: 'x.y', input: { a: 1 }, classification: 'internal', params: { p: 1 } },
    );

    expect(job).toEqual({
      lane: 'background',
      jobType: 'x.y',
      input: { a: 1 },
      classification: 'internal',
      containsCode: true,
      budgetWindow: '2026-03-02',
      params: { p: 1 },
    });
  });

  it('leaves params out when the job has none', () => {
    const job = backgroundJob(
      { ctx: TEST_CONTEXT, budgetWindow: 'w', containsCode: false },
      { jobType: 'x.y', input: null, classification: 'public' },
    );

    expect('params' in job).toBe(false);
  });
});

describe('remoteTokensOf', () => {
  it.each([
    ['cursor', 40, 40],
    ['api', 40, 40],
    ['local', 40, 0],
    ['decision', 40, 0],
  ] as const)(
    'charges %s work at the remote token count of %i as %i',
    (provider, tokens, expected) => {
      expect(remoteTokensOf(batchResult({ provider, tokens }))).toBe(expected);
    },
  );
});

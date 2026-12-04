// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { classifySourceResult, recordToolCallSource } from './sources';

describe('recordToolCallSource', () => {
  it('keeps server, tool, args, result hash and time', () => {
    const at = new Date('2026-02-10T09:30:00.000Z');
    const source = recordToolCallSource({
      intakeRunId: 'run-1',
      server: 'github',
      tool: 'search_code',
      args: { query: 'ExampleFlag' },
      resultHash: 'sha256:abc',
      ref: 'gh:acme/app@deadbeef',
      at,
    });
    expect(source.tool).toBe('search_code');
    expect(source.resultHash).toBe('sha256:abc');
    expect(source.fetchedAt).toBe('2026-02-10T09:30:00.000Z');
    expect(source.query).toContain('github');
    expect(source.query).toContain('ExampleFlag');
  });
});

describe('classifySourceResult', () => {
  it('stores a restricted source as skipped with no content', () => {
    const classified = classifySourceResult({
      intakeRunId: 'run-1',
      kind: 'doc',
      ref: 'doc:secret',
      tool: null,
      query: null,
      resultHash: null,
      classification: 'restricted',
      status: 'read',
      fetchedAt: '2026-02-10T09:30:00.000Z',
      content: 'secret body',
      summary: 'secret summary',
      excerpt: 'secret excerpt',
    });
    expect(classified.status).toBe('skipped');
    expect('content' in classified).toBe(false);
    expect('summary' in classified).toBe(false);
    expect('excerpt' in classified).toBe(false);
  });

  it('keeps failure reasons for failed reads', () => {
    const classified = classifySourceResult({
      intakeRunId: 'run-1',
      kind: 'link',
      ref: 'https://example.com/doc',
      tool: null,
      query: null,
      resultHash: null,
      classification: 'public',
      status: 'failed',
      fetchedAt: '2026-02-10T09:30:00.000Z',
      failureReason: 'timeout',
    });
    expect(classified.status).toBe('failed');
    expect(classified.failureReason).toBe('timeout');
  });
});

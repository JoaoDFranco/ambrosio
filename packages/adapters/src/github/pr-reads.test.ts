// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import os from 'node:os';

import { describe, expect, it } from 'vitest';

import { GhCli } from './gh.js';
import { GhGraphqlClient, GRAPHQL_BATCH_SIZE, buildSnapshotQuery } from './graphql.js';
import { GhPrReader } from './pr-reads.js';
import { toSnapshotData } from './reviews-post.js';
import { createFakeProcess, exitReply, stdoutReply } from './testing/fake-process.js';

const cwd = os.tmpdir();

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function nodeWith(number: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...(JSON.parse(fixture('pr-node.json')) as Record<string, unknown>), number, ...patch };
}

function connectionOf(
  nodes: readonly unknown[],
  next: string | null,
): { nodes: readonly unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } {
  return { nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } };
}

function queryOf(args: readonly string[]): string {
  const field = args.find((arg) => arg.startsWith('query='));
  return field === undefined ? '' : field.slice('query='.length);
}

describe('GhPrReader', () => {
  it('parses the recorded pull request list', async () => {
    const fake = createFakeProcess(() => stdoutReply(fixture('pr-list.json')));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }));
    const result = await reader.list('example-org/example-repo');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.map((entry) => entry.number)).toEqual([12, 13]);
    }
    expect(fake.calls[0]?.args).toContain('--json');
  });

  it('reports bad JSON as schema_mismatch', async () => {
    const fake = createFakeProcess(() => stdoutReply('not json'));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }));
    const result = await reader.list('example-org/example-repo');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
    }
  });

  it('reports a wrong shape as schema_mismatch', async () => {
    const fake = createFakeProcess(() => stdoutReply('[{"number":"x"}]'));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }));
    const result = await reader.list('example-org/example-repo');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
    }
  });

  it('truncates a diff above the cap and flags it', async () => {
    const fake = createFakeProcess(() => stdoutReply('x'.repeat(100)));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }), 40);
    const result = await reader.diff('example-org/example-repo', 12);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.truncated).toBe(true);
      expect(result.value.diff).toHaveLength(40);
    }
  });

  it('returns a small diff untouched', async () => {
    const fake = createFakeProcess(() => stdoutReply('diff --git a b\n'));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }), 1000);
    const result = await reader.diff('example-org/example-repo', 12);
    expect(result).toEqual({ ok: true, value: { diff: 'diff --git a b\n', truncated: false } });
  });

  it('flattens paginated file pages', async () => {
    const page = [{ filename: 'a.ts', status: 'modified', additions: 1, deletions: 0 }];
    const fake = createFakeProcess(() => stdoutReply(JSON.stringify([page, page])));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }));
    const result = await reader.files('example-org/example-repo', 12);
    expect(result.ok && result.value.length).toBe(2);
    expect(fake.calls[0]?.args).toContain('--paginate');
  });

  it('rejects a malformed head SHA from gh', async () => {
    const fake = createFakeProcess(() => stdoutReply('{"headRefOid":"zzz"}'));
    const reader = new GhPrReader(new GhCli({ cwd, run: fake.run }));
    const result = await reader.headSha('example-org/example-repo', 12);
    expect(result.ok).toBe(false);
  });
});

describe('GhGraphqlClient', () => {
  it('batches pull requests ten per request with one alias each', async () => {
    const numbers = Array.from({ length: 12 }, (_, index) => index + 1);
    const fake = createFakeProcess((spec) => {
      const aliases = [...queryOf(spec.args).matchAll(/pr(\d+): pullRequest/g)].map((m) =>
        Number(m[1]),
      );
      const repository = Object.fromEntries(aliases.map((n) => [`pr${n}`, nodeWith(n)]));
      return stdoutReply(JSON.stringify({ data: { repository } }));
    });
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.snapshot('example-org/example-repo', numbers);
    expect(result.ok).toBe(true);
    expect(fake.calls).toHaveLength(2);
    expect(GRAPHQL_BATCH_SIZE).toBe(10);
    expect([...queryOf(fake.calls[0]?.args ?? []).matchAll(/pullRequest\(/g)]).toHaveLength(10);
    expect([...queryOf(fake.calls[1]?.args ?? []).matchAll(/pullRequest\(/g)]).toHaveLength(2);
    if (result.ok) {
      expect(result.value.map((node) => node.number)).toEqual(numbers);
    }
  });

  it('keeps the owner and name out of the query text and passes them as variables', async () => {
    const fake = createFakeProcess(() =>
      stdoutReply(JSON.stringify({ data: { repository: { pr1: nodeWith(1) } } })),
    );
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    await client.snapshot('example-org/example-repo', [1]);
    const args = fake.calls[0]?.args ?? [];
    expect(args).toContain('owner=example-org');
    expect(args).toContain('name=example-repo');
    expect(queryOf(args)).not.toContain('example-org');
    expect(queryOf(args)).toBe(buildSnapshotQuery([1]));
  });

  it('follows review thread cursors until the last page', async () => {
    const thread = (id: string): unknown => ({
      id,
      path: 'src/a.ts',
      line: 1,
      isResolved: false,
      isOutdated: false,
      comments: { nodes: [] },
    });
    const fake = createFakeProcess((spec, index) => {
      if (index === 0) {
        return stdoutReply(
          JSON.stringify({
            data: {
              repository: {
                pr1: nodeWith(1, { reviewThreads: connectionOf([thread('t1')], 'c1') }),
              },
            },
          }),
        );
      }
      if (index === 1) {
        expect(spec.args).toContain('cursor=c1');
        return stdoutReply(
          JSON.stringify({
            data: { repository: { pr: { reviewThreads: connectionOf([thread('t2')], 'c2') } } },
          }),
        );
      }
      return stdoutReply(
        JSON.stringify({
          data: { repository: { pr: { reviewThreads: connectionOf([thread('t3')], null) } } },
        }),
      );
    });
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.snapshot('example-org/example-repo', [1]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value[0]?.reviewThreads.nodes.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
    }
    expect(fake.calls).toHaveLength(3);
  });

  it('turns a GraphQL errors array into external_failed', async () => {
    const fake = createFakeProcess(() =>
      stdoutReply(JSON.stringify({ data: null, errors: [{ message: 'rate limited' }] })),
    );
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.snapshot('example-org/example-repo', [1]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
    }
  });

  it('reports a missing pull request as not_found', async () => {
    const fake = createFakeProcess(() =>
      stdoutReply(JSON.stringify({ data: { repository: { pr1: null } } })),
    );
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.snapshot('example-org/example-repo', [1]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });

  it('reports an unexpected response shape as schema_mismatch', async () => {
    const fake = createFakeProcess(() =>
      stdoutReply(JSON.stringify({ data: { repository: { pr1: { number: 1 } } } })),
    );
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.snapshot('example-org/example-repo', [1]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
    }
  });

  it('probes with If-None-Match and treats a 304 failure as unchanged', async () => {
    const fake = createFakeProcess(() => exitReply(1, 'gh: HTTP 304'));
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.probe('example-org/example-repo', 12, 'W/"abc123"');
    expect(result).toEqual({ ok: true, value: { kind: 'not_modified' } });
    expect(fake.calls[0]?.args).toContain('If-None-Match: W/"abc123"');
  });

  it('reads the ETag from a fresh response header block', async () => {
    const fake = createFakeProcess(() =>
      stdoutReply(
        'HTTP/2.0 200 OK\r\nEtag: W/"fresh1"\r\nContent-Type: application/json\r\n\r\n{}',
      ),
    );
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.probe('example-org/example-repo', 12, null);
    expect(result).toEqual({ ok: true, value: { kind: 'modified', etag: 'W/"fresh1"' } });
  });

  it('refuses a malformed ETag before spawning', async () => {
    const fake = createFakeProcess(() => stdoutReply(''));
    const client = new GhGraphqlClient(new GhCli({ cwd, run: fake.run }));
    const result = await client.probe('example-org/example-repo', 12, 'bad\nvalue');
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('toSnapshotData', () => {
  it('maps the recorded node into persisted snapshot data', () => {
    const node = nodeWith(12) as never;
    const result = toSnapshotData('example-org/example-repo', node, 'W/"e1"');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.snapshot.pr.ci.state).toBe('failing');
    expect(result.value.snapshot.pr.ci.failing.map((check) => check.name)).toEqual(['unit']);
    expect(result.value.snapshot.pr.unresolvedThreads).toBe(1);
    expect(result.value.snapshot.pr.ticketKeys).toEqual(['DEMO-42']);
    expect(result.value.snapshot.pr.workItemExternalKey).toBe('DEMO-42');
    expect(result.value.snapshot.pr.title).toBe('DEMO-42 Add retry to sync');
    expect(result.value.snapshot.pr.createdAt).toBe('2026-03-20T09:00:00Z');
    expect(result.value.reviews[0]?.githubReviewId).toBe(900);
    expect(result.value.labels).toEqual(['backend']);
    expect(result.value.etag).toBe('W/"e1"');
  });

  it('rejects an unknown merge state', () => {
    const node = nodeWith(12, { mergeStateStatus: 'WEIRD' }) as never;
    const result = toSnapshotData('example-org/example-repo', node, 'W/"e1"');
    expect(result.ok).toBe(false);
  });
});

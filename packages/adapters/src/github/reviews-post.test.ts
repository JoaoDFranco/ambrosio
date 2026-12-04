// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';

import { describe, expect, it } from 'vitest';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import { hashPayload } from '@ambrosio/kernel';
import type { PostedReviewPayload } from '@ambrosio/schemas';

import { GhCli } from './gh.js';
import { GhGraphqlClient } from './graphql.js';
import { GhPrReader } from './pr-reads.js';
import { GhGitHubGateway, GhReviewPoster } from './reviews-post.js';
import { createFakeProcess, exitReply, stdoutReply, timeoutReply } from './testing/fake-process.js';

const cwd = os.tmpdir();
const HEAD = '1111111111111111111111111111111111111111';
const ref = { repo: 'example-org/example-repo', number: 12 };

const payload: PostedReviewPayload = {
  event: 'COMMENT',
  commit_id: HEAD,
  body: 'Drafted with Ambrosio, reviewed by me.',
  comments: [{ path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'Consider a cap', start_line: 2 }],
};

function receiptFor(value: unknown): ApprovalReceipt {
  return {
    approvalId: 'approval-1',
    payloadHash: hashPayload(value),
    consumedAt: '2026-01-15T09:30:00Z',
  };
}

function isHeadRead(args: readonly string[]): boolean {
  return args[0] === 'pr' && args[1] === 'view';
}

function isPost(args: readonly string[]): boolean {
  return args.includes('POST');
}

function posterWith(script: Parameters<typeof createFakeProcess>[0]): {
  readonly poster: GhReviewPoster;
  readonly fake: ReturnType<typeof createFakeProcess>;
} {
  const fake = createFakeProcess(script);
  const gh = new GhCli({ cwd, run: fake.run });
  return { poster: new GhReviewPoster(gh, new GhPrReader(gh)), fake };
}

const headReply = stdoutReply(JSON.stringify({ headRefOid: HEAD }));

describe('GhReviewPoster.createCommentReview', () => {
  it('refuses an approving event even when the hash matches', async () => {
    const { poster, fake } = posterWith(() => headReply);
    const forged = { ...payload, event: 'APPROVE' } as unknown as PostedReviewPayload;
    const result = await poster.createCommentReview(ref, forged, receiptFor(forged));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a payload whose hash differs from the approved one', async () => {
    const { poster, fake } = posterWith(() => headReply);
    const result = await poster.createCommentReview(ref, payload, receiptFor({ other: true }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('reports a moved head as stale and posts nothing', async () => {
    const { poster, fake } = posterWith(() =>
      stdoutReply(JSON.stringify({ headRefOid: '2222222222222222222222222222222222222222' })),
    );
    const result = await poster.createCommentReview(ref, payload, receiptFor(payload));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('stale');
    }
    expect(fake.calls.some((call) => isPost(call.args))).toBe(false);
  });

  it('posts a comment review bound to the commit and reads back the review id', async () => {
    const { poster, fake } = posterWith((spec) =>
      isHeadRead(spec.args) ? headReply : stdoutReply('{"id":777}'),
    );
    const result = await poster.createCommentReview(ref, payload, receiptFor(payload));
    expect(result).toEqual({ ok: true, value: { reviewId: 777 } });
    const post = fake.calls.find((call) => isPost(call.args));
    expect(post?.args.at(-1)).toBe('repos/example-org/example-repo/pulls/12/reviews');
    const sent = JSON.parse(post?.stdin as string) as Record<string, unknown>;
    expect(sent['event']).toBe('COMMENT');
    expect(sent['commit_id']).toBe(HEAD);
    expect(sent['comments']).toEqual([
      {
        path: 'src/a.ts',
        line: 4,
        side: 'RIGHT',
        body: 'Consider a cap',
        start_line: 2,
        start_side: 'RIGHT',
      },
    ]);
  });

  it('treats an unknown outcome with a matching review as success without re-posting', async () => {
    const { poster, fake } = posterWith((spec) => {
      if (isHeadRead(spec.args)) {
        return headReply;
      }
      if (isPost(spec.args)) {
        return timeoutReply();
      }
      return stdoutReply(
        JSON.stringify([[{ id: 55, state: 'COMMENTED', body: payload.body, commit_id: HEAD }]]),
      );
    });
    const result = await poster.createCommentReview(ref, payload, receiptFor(payload));
    expect(result).toEqual({ ok: true, value: { reviewId: 55 } });
    expect(fake.calls.filter((call) => isPost(call.args))).toHaveLength(1);
  });

  it('reports unknown_outcome when no matching review exists after a failure', async () => {
    const { poster, fake } = posterWith((spec) => {
      if (isHeadRead(spec.args)) {
        return headReply;
      }
      if (isPost(spec.args)) {
        return exitReply(1, 'gateway error');
      }
      return stdoutReply(JSON.stringify([[]]));
    });
    const result = await poster.createCommentReview(ref, payload, receiptFor(payload));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unknown_outcome');
    }
    expect(fake.calls.filter((call) => isPost(call.args))).toHaveLength(1);
  });
});

describe('GhGitHubGateway', () => {
  function gatewayWith(script: Parameters<typeof createFakeProcess>[0]): {
    readonly gateway: GhGitHubGateway;
    readonly fake: ReturnType<typeof createFakeProcess>;
  } {
    const fake = createFakeProcess(script);
    const gh = new GhCli({ cwd, run: fake.run });
    return {
      gateway: new GhGitHubGateway(gh, new GhPrReader(gh), new GhGraphqlClient(gh)),
      fake,
    };
  }

  it('finds an earlier blocker comment by its marker', async () => {
    const { gateway } = gatewayWith(() =>
      stdoutReply(
        JSON.stringify([
          [
            { id: 1, body: 'unrelated' },
            { id: 2, body: 'blocked <!-- ambrosio:blocker-v1 -->' },
          ],
        ]),
      ),
    );
    const found = await gateway.findIssueCommentByMarker(ref, 'ambrosio:blocker-v1');
    expect(found).toEqual({
      ok: true,
      value: { id: 2, body: 'blocked <!-- ambrosio:blocker-v1 -->' },
    });
  });

  it('returns null when no comment carries the marker', async () => {
    const { gateway } = gatewayWith(() => stdoutReply('[[]]'));
    const found = await gateway.findIssueCommentByMarker(ref, 'ambrosio:blocker-v1');
    expect(found).toEqual({ ok: true, value: null });
  });

  it('posts an issue comment and a label through the allowed endpoints', async () => {
    const { gateway, fake } = gatewayWith((spec) =>
      spec.args.at(-1)?.endsWith('/comments') ? stdoutReply('{"id":9}') : stdoutReply('[]'),
    );
    const destination = { repo: ref.repo, number: ref.number };
    expect(
      await gateway.postIssueComment(ref, 'hello', receiptFor({ destination, body: 'hello' })),
    ).toEqual({
      ok: true,
      value: { commentId: 9 },
    });
    expect(
      (await gateway.addLabel(ref, 'blocked', receiptFor({ destination, label: 'blocked' }))).ok,
    ).toBe(true);
    expect(fake.calls.map((call) => call.args.at(-1))).toEqual([
      'repos/example-org/example-repo/issues/12/comments',
      'repos/example-org/example-repo/issues/12/labels',
    ]);
  });

  it('maps a comment timeout to unknown_outcome so the caller looks before re-posting', async () => {
    const { gateway } = gatewayWith(() => timeoutReply());
    const destination = { repo: ref.repo, number: ref.number };
    const result = await gateway.postIssueComment(
      ref,
      'hello',
      receiptFor({ destination, body: 'hello' }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unknown_outcome');
    }
  });

  it('refuses an issue comment or label whose payload differs from the approved hash', async () => {
    const { gateway, fake } = gatewayWith(() => stdoutReply('{"id":9}'));
    const stale = receiptFor({ any: 'payload' });
    const comment = await gateway.postIssueComment(ref, 'hello', stale);
    const label = await gateway.addLabel(ref, 'blocked', stale);
    expect(comment.ok || label.ok).toBe(false);
    if (!comment.ok && !label.ok) {
      expect([comment.error.code, label.error.code]).toEqual([
        'approval_invalid',
        'approval_invalid',
      ]);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('lists open pull requests as repo and number pairs', async () => {
    const { gateway } = gatewayWith(() =>
      stdoutReply(
        JSON.stringify([
          {
            number: 5,
            title: 't',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'h',
            baseRefName: 'main',
            headRefOid: HEAD,
            updatedAt: '2026-01-15T09:30:00Z',
            url: 'https://example.invalid/5',
          },
        ]),
      ),
    );
    expect(await gateway.listOpenPrs(ref.repo)).toEqual({
      ok: true,
      value: [{ repo: ref.repo, number: 5 }],
    });
  });

  it('returns not_modified for a pull request whose ETag is unchanged', async () => {
    const { gateway, fake } = gatewayWith(() => exitReply(1, 'gh: HTTP 304'));
    const result = await gateway.fetchSnapshotBatch(ref.repo, [{ number: 12, etag: 'W/"old"' }]);
    expect(result).toEqual({ ok: true, value: [{ kind: 'not_modified', number: 12 }] });
    expect(fake.calls).toHaveLength(1);
  });
});

// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';

import { describe, expect, it } from 'vitest';

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import { hashPayload } from '@ambrosio/kernel';

import { GhCli } from './gh.js';
import { GhPrCreator, type PrCreateSpec } from './pr-create.js';
import { createFakeProcess, stdoutReply } from './testing/fake-process.js';

const cwd = os.tmpdir();

const spec: PrCreateSpec = {
  repo: 'example-org/example-repo',
  head: 'feature/retry',
  base: 'main',
  title: 'Add retry',
  body: 'Body text',
  draft: false,
};

function receiptFor(value: unknown): ApprovalReceipt {
  return { approvalId: 'a1', payloadHash: hashPayload(value), consumedAt: '2026-01-15T09:30:00Z' };
}

function creator(
  script: Parameters<typeof createFakeProcess>[0],
  enabled = true,
): { readonly creator: GhPrCreator; readonly fake: ReturnType<typeof createFakeProcess> } {
  const fake = createFakeProcess(script);
  return {
    creator: new GhPrCreator(new GhCli({ cwd, run: fake.run }), {
      isEnabled: () => Promise.resolve(enabled),
    }),
    fake,
  };
}

describe('GhPrCreator', () => {
  it('returns the existing pull request for the head branch without creating another', async () => {
    const { creator: subject, fake } = creator(() =>
      stdoutReply('[{"number":7,"url":"https://github.com/example-org/example-repo/pull/7"}]'),
    );
    const result = await subject.create(spec, receiptFor(spec));
    expect(result).toEqual({
      ok: true,
      value: {
        number: 7,
        url: 'https://github.com/example-org/example-repo/pull/7',
        created: false,
      },
    });
    expect(fake.calls.every((call) => call.args[1] === 'list')).toBe(true);
  });

  it('creates the pull request with the body on standard input', async () => {
    const { creator: subject, fake } = creator((call) =>
      call.args[1] === 'list'
        ? stdoutReply('[]')
        : stdoutReply('https://github.com/example-org/example-repo/pull/8\n'),
    );
    const result = await subject.create(spec, receiptFor(spec));
    expect(result).toEqual({
      ok: true,
      value: {
        number: 8,
        url: 'https://github.com/example-org/example-repo/pull/8',
        created: true,
      },
    });
    const create = fake.calls.find((call) => call.args[1] === 'create');
    expect(create?.stdin).toBe('Body text');
    expect(create?.args).not.toContain('Body text');
  });

  it('refuses a spec whose hash differs from the approved one', async () => {
    const { creator: subject, fake } = creator(() => stdoutReply('[]'));
    const result = await subject.create(spec, receiptFor({ ...spec, title: 'Other' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('returns toggle_off with the exact command when creation is disabled', async () => {
    const { creator: subject, fake } = creator(() => stdoutReply('[]'), false);
    const result = await subject.create(spec, receiptFor(spec));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
      expect(result.error.details?.['command']).toBe(
        'gh pr create --repo example-org/example-repo --head feature/retry --base main --title <title> --body-file -',
      );
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an option-like branch before spawning', async () => {
    const bad = { ...spec, head: '--web' };
    const { creator: subject, fake } = creator(() => stdoutReply('[]'));
    const result = await subject.create(bad, receiptFor(bad));
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });
});

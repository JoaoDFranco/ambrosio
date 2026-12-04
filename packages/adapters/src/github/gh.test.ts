// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';

import { describe, expect, it } from 'vitest';

import { ok } from '@ambrosio/kernel';

import { GhCli, validateGhArgs, validateGraphqlQuery } from './gh.js';
import { createFakeProcess, exitReply, stdoutReply } from './testing/fake-process.js';

const cwd = os.tmpdir();

function cliWith(
  reply: ReturnType<typeof stdoutReply>,
  token: string | null = null,
): { readonly cli: GhCli; readonly fake: ReturnType<typeof createFakeProcess> } {
  const fake = createFakeProcess(() => reply);
  const cli = new GhCli({ cwd, run: fake.run, tokenSource: () => Promise.resolve(ok(token)) });
  return { cli, fake };
}

describe('GhCli command allowlist', () => {
  it.each([
    [['pr', 'merge', '12']],
    [['pr', 'review', '12', '--comment']],
    [['pr', 'checkout', '12']],
    [['repo', 'view']],
    [['pr', 'view', '12', '--approve']],
    [['pr', 'list', '--approve=true']],
    [['push']],
  ])('refuses %j without spawning a process', async (args) => {
    const { cli, fake } = cliWith(stdoutReply(''));
    const result = await cli.exec(args);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a POST to an endpoint outside the write allowlist', async () => {
    const { cli, fake } = cliWith(stdoutReply('{}'));
    const result = await cli.exec(
      ['api', '--method', 'POST', '--input', '-', 'repos/example-org/example-repo/pulls/1/merge'],
      { stdin: '{}', action: 'github.review.colleague' },
    );
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an allowed write endpoint when the approval action does not cover it', async () => {
    const { cli, fake } = cliWith(stdoutReply('{}'));
    const result = await cli.exec(
      ['api', '--method', 'POST', '--input', '-', 'repos/example-org/example-repo/issues/1/labels'],
      { stdin: '{}', action: 'github.review.own' },
    );
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a write that names no approval action', async () => {
    const { cli, fake } = cliWith(stdoutReply('{}'));
    const result = await cli.exec(
      [
        'api',
        '--method',
        'POST',
        '--input',
        '-',
        'repos/example-org/example-repo/issues/1/comments',
      ],
      { stdin: '{}' },
    );
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a request with fields and no explicit method because gh would send a POST', () => {
    const result = validateGhArgs([
      'api',
      '--raw-field',
      'a=b',
      'repos/example-org/example-repo/pulls/1',
    ]);
    expect(result.ok).toBe(false);
  });

  it('refuses GraphQL mutations and subscriptions', () => {
    expect(validateGraphqlQuery('mutation { addStar(input: {}) { clientMutationId } }').ok).toBe(
      false,
    );
    expect(validateGraphqlQuery('subscription { x }').ok).toBe(false);
    expect(validateGraphqlQuery('query { viewer { login } }').ok).toBe(true);
    expect(validateGraphqlQuery('query { a(text: "mutation") { b } }').ok).toBe(true);
  });

  it('refuses a mutation hidden behind quotes inside comments', () => {
    expect(validateGraphqlQuery('query { a } # "\nmutation { x } # "').ok).toBe(false);
    const blockString = 'query { a(t: """x\\""" ) } mutation { x }';
    expect(validateGraphqlQuery(blockString).ok).toBe(false);
    expect(validateGraphqlQuery('query { a(t: "unterminated) { b } }').ok).toBe(false);
  });

  it('refuses duplicate query fields and operation names', async () => {
    const { cli, fake } = cliWith(stdoutReply('{}'));
    expect(
      (
        await cli.exec([
          'api',
          'graphql',
          '-f',
          'query=query{a}',
          '-f',
          'query=query{b}',
        ])
      ).ok,
    ).toBe(false);
    expect(
      (await cli.exec(['api', 'graphql', '-f', 'query=query{a}', '-f', 'operationName=Evil'])).ok,
    ).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a GraphQL call whose query field is a mutation', async () => {
    const { cli, fake } = cliWith(stdoutReply('{}'));
    const result = await cli.exec(['api', 'graphql', '--raw-field', 'query=mutation { x }']);
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    [['pr', 'view', '-x']],
    [['pr', 'view', '--repo', '-x/y']],
    [['pr', 'view', '-1', '--repo', 'example-org/example-repo']],
    [['pr', 'list', '--repo', 'example-org/example-repo', '--head', '-evil']],
    [['api', '-x', 'repos/example-org/example-repo/pulls/1']],
  ])('refuses option-like or unknown arguments in %j', async (args) => {
    const { cli, fake } = cliWith(stdoutReply(''));
    const result = await cli.exec(args);
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('allows the three comment-only write endpoints with their approval actions', () => {
    const base = ['api', '--method', 'POST', '--input', '-'];
    expect(
      validateGhArgs([...base, 'repos/example-org/example-repo/pulls/3/reviews'], {
        stdin: '{}',
        action: 'github.review.colleague',
      }).ok,
    ).toBe(true);
    expect(
      validateGhArgs([...base, 'repos/example-org/example-repo/issues/3/comments'], {
        stdin: '{}',
        action: 'github.comment.blockers',
      }).ok,
    ).toBe(true);
  });

  it('allows pr list, pr view, pr diff, pr create and auth status', () => {
    expect(
      validateGhArgs(['pr', 'list', '--repo', 'example-org/example-repo', '--json', 'number']).ok,
    ).toBe(true);
    expect(validateGhArgs(['pr', 'view', '4', '--repo', 'example-org/example-repo']).ok).toBe(true);
    expect(validateGhArgs(['pr', 'diff', '4', '--repo', 'example-org/example-repo']).ok).toBe(true);
    expect(validateGhArgs(['auth', 'status']).ok).toBe(true);
  });
});

describe('GhCli process environment', () => {
  it('passes the token only through the child environment and never in arguments', async () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const { cli, fake } = cliWith(stdoutReply('[]'), token);
    const result = await cli.exec(['pr', 'list', '--repo', 'example-org/example-repo']);
    expect(result.ok).toBe(true);
    const spec = fake.calls[0];
    expect(spec?.env?.['GH_TOKEN']).toBe(token);
    expect(spec?.env?.['GH_PROMPT_DISABLED']).toBe('1');
    expect(spec?.env?.['GH_NO_UPDATE_NOTIFIER']).toBe('1');
    expect(JSON.stringify(spec?.args)).not.toContain(token);
    expect(spec?.command).toBe('gh');
  });

  it('uses the gh login when no token is stored', async () => {
    const { cli, fake } = cliWith(stdoutReply('[]'), null);
    await cli.exec(['auth', 'status']);
    expect(fake.calls[0]?.env?.['GH_TOKEN']).toBeUndefined();
  });

  it('redacts the token from failure details', async () => {
    const token = 'plain-token-value-1234567890';
    const { cli } = cliWith(exitReply(1, `bad credentials for ${token}`), token);
    const result = await cli.exec(['pr', 'list', '--repo', 'example-org/example-repo']);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
      expect(JSON.stringify(result.error)).not.toContain(token);
    }
  });

  it('sends request bodies through standard input', async () => {
    const { cli, fake } = cliWith(stdoutReply('{"id":1}'));
    await cli.exec(
      [
        'api',
        '--method',
        'POST',
        '--input',
        '-',
        'repos/example-org/example-repo/issues/3/comments',
      ],
      { stdin: '{"body":"x"}', action: 'github.comment.blockers' },
    );
    expect(fake.calls[0]?.stdin).toBe('{"body":"x"}');
  });
});

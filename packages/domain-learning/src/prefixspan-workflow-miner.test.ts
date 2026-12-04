// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  mineWorkflowPatterns,
  normalizeActivityCommand,
  tokenKey,
  type ActivitySession,
  type ActivityToken,
} from './prefixspan-workflow-miner';

function token(verb: string, subcommand?: string): ActivityToken {
  return { verb, ...(subcommand === undefined ? {} : { subcommand }), toolKind: 'shell' };
}

const PULL = token('git', 'pull');
const TEST = token('pnpm', 'test');
const PUSH = token('git', 'push');
const NOISE = token('ls');

function session(id: string, day: string, tokens: readonly ActivityToken[]): ActivitySession {
  return { sessionId: id, day, tokens };
}

const TWO_DAY_SESSIONS: readonly ActivitySession[] = [
  session('s1', '2026-01-01', [PULL, NOISE, TEST, PUSH]),
  session('s2', '2026-01-01', [PULL, TEST, PUSH]),
  session('s3', '2026-01-02', [NOISE, PULL, TEST]),
  session('s4', '2026-01-02', [PULL, TEST, NOISE, PUSH]),
];

describe('workflow pattern mining', () => {
  it('finds a support-4 pattern that spans two days, allowing gaps', () => {
    const patterns = mineWorkflowPatterns(TWO_DAY_SESSIONS);
    const pullThenTest = patterns.find(
      (pattern) =>
        pattern.tokens.length === 2 &&
        pattern.tokens[0] === tokenKey(PULL) &&
        pattern.tokens[1] === tokenKey(TEST),
    );
    expect(pullThenTest).toMatchObject({
      support: 4,
      distinctDays: 2,
      sessionIds: ['s1', 's2', 's3', 's4'],
    });
  });

  it('does not return patterns of length one or support below four', () => {
    const patterns = mineWorkflowPatterns(TWO_DAY_SESSIONS);
    expect(patterns.every((pattern) => pattern.tokens.length >= 2)).toBe(true);
    expect(patterns.some((pattern) => pattern.tokens.includes(tokenKey(PUSH)))).toBe(false);
  });

  it('ignores a burst of sessions on a single day', () => {
    const burst = Array.from({ length: 10 }, (_, index) =>
      session(`b${index}`, '2026-01-01', [PULL, TEST]),
    );
    expect(mineWorkflowPatterns(burst)).toEqual([]);
  });

  it('gives the same output for any permutation of the sessions', () => {
    const expected = mineWorkflowPatterns(TWO_DAY_SESSIONS);
    const reversed = [...TWO_DAY_SESSIONS].reverse();
    const rotated = [...TWO_DAY_SESSIONS.slice(2), ...TWO_DAY_SESSIONS.slice(0, 2)];
    expect(mineWorkflowPatterns(reversed)).toEqual(expected);
    expect(mineWorkflowPatterns(rotated)).toEqual(expected);
  });

  it('orders by support, then length, then token keys', () => {
    const patterns = mineWorkflowPatterns(TWO_DAY_SESSIONS);
    for (let index = 0; index < patterns.length - 1; index += 1) {
      const left = patterns[index];
      const right = patterns[index + 1];
      if (left === undefined || right === undefined) {
        continue;
      }
      if (left.support !== right.support) {
        expect(left.support).toBeGreaterThanOrEqual(right.support);
        continue;
      }
      if (left.tokens.length !== right.tokens.length) {
        expect(left.tokens.length).toBeGreaterThanOrEqual(right.tokens.length);
        continue;
      }
      const keys = [left.tokens.join('\0'), right.tokens.join('\0')].sort();
      expect(keys[0]).toBe(left.tokens.join('\0'));
    }
  });

  it('counts each session id at most once toward support', () => {
    const firstSession = TWO_DAY_SESSIONS[0];
    if (firstSession === undefined) {
      throw new Error('fixture sessions required');
    }
    const duplicate: readonly ActivitySession[] = [...TWO_DAY_SESSIONS, firstSession];
    const patterns = mineWorkflowPatterns(duplicate);
    const pullThenTest = patterns.find(
      (pattern) => pattern.tokens[0] === tokenKey(PULL) && pattern.tokens[1] === tokenKey(TEST),
    );
    expect(pullThenTest?.support).toBe(4);
    expect(pullThenTest?.sessionIds).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('caps pattern length at the configured maximum', () => {
    const long = [token('a'), token('b'), token('c'), token('d')];
    const sessions = Array.from({ length: 4 }, (_, index) =>
      session(`l${index}`, index % 2 === 0 ? '2026-01-01' : '2026-01-02', long),
    );
    const patterns = mineWorkflowPatterns(sessions, { maxLength: 2 });
    expect(Math.max(...patterns.map((pattern) => pattern.tokens.length))).toBe(2);
  });
});

describe('activity command normalisation', () => {
  it('strips export assignments and keeps the command that follows', () => {
    expect(normalizeActivityCommand('export FOO=bar && pnpm test')).toEqual({
      ok: true,
      value: { verb: 'pnpm', subcommand: 'test', toolKind: 'package-manager' },
    });
    expect(normalizeActivityCommand('FOO=bar pnpm test').ok).toBe(true);
  });

  it('refuses a bare export assignment', () => {
    expect(normalizeActivityCommand('export FOO=bar').ok).toBe(false);
  });

  it('drops flag values given with equals or as the next word', () => {
    expect(normalizeActivityCommand('deploy --token=abc')).toEqual({
      ok: true,
      value: { verb: 'deploy', toolKind: 'shell' },
    });
    expect(normalizeActivityCommand('mysql -p hunter2')).toEqual({
      ok: true,
      value: { verb: 'mysql', toolKind: 'shell' },
    });
  });

  it('drops URLs with credentials', () => {
    expect(normalizeActivityCommand('curl https://u:p@example.com/path')).toEqual({
      ok: true,
      value: { verb: 'curl', toolKind: 'shell' },
    });
  });

  it('drops quoted commit messages', () => {
    expect(normalizeActivityCommand('git commit -m "fix the login flow"')).toEqual({
      ok: true,
      value: { verb: 'git', subcommand: 'commit', toolKind: 'vcs' },
    });
  });

  it('drops path arguments and reduces a path verb to its tool name', () => {
    expect(normalizeActivityCommand('cat /etc/hosts')).toEqual({
      ok: true,
      value: { verb: 'cat', toolKind: 'shell' },
    });
    expect(normalizeActivityCommand('/usr/bin/git status')).toEqual({
      ok: true,
      value: { verb: 'git', subcommand: 'status', toolKind: 'vcs' },
    });
  });

  it('does not keep free-text or password-like tokens as subcommands for shell verbs', () => {
    expect(normalizeActivityCommand('echo s3cr3tPassw0rd')).toEqual({
      ok: true,
      value: { verb: 'echo', toolKind: 'shell' },
    });
    expect(normalizeActivityCommand('login hunter2')).toEqual({
      ok: true,
      value: { verb: 'login', toolKind: 'shell' },
    });
  });

  it('drops a github token argument instead of keeping it in the token', () => {
    expect(normalizeActivityCommand(`tool ghp_${'a'.repeat(36)}`)).toEqual({
      ok: true,
      value: { verb: 'tool', toolKind: 'shell' },
    });
  });

  it('returns validation_failed when a secret pattern survives in the kept verb', () => {
    const result = normalizeActivityCommand(`ghp_${'a'.repeat(36)} status`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('rejects an empty command', () => {
    expect(normalizeActivityCommand('   ').ok).toBe(false);
  });
});

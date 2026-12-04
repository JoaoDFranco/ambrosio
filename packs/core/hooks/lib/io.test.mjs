// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  appendHookLog,
  denyRunDirUnavailable,
  failClosed,
  failureReason,
  HOOK_DENY_EXIT_CODE,
  loadPolicy,
  parsePayload,
  readStdin,
  resolveRunDir,
  resolveWorktree,
  respond,
} from './io.mjs';

const tempDirs = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('lib/io', () => {
  it('malformed payloads fail closed for before hooks', () => {
    expect(parsePayload('beforeShellExecution', '{')).toEqual({
      ok: false,
      reason: 'invalid_json',
    });
    const closed = failClosed('beforeShellExecution');
    expect(closed.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(closed.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'Hook failed closed',
    });
  });

  it('failureReason maps timeouts and other errors', () => {
    expect(failureReason(new Error('timeout'))).toBe('timeout');
    expect(failureReason(new Error('stdin_timeout'))).toBe('timeout');
    expect(failureReason(new Error('boom'))).toBe('exception');
    expect(failureReason('not an error')).toBe('exception');
  });

  it('respond builds permission and continue shapes', () => {
    expect(JSON.parse(respond('beforeShellExecution', 'allow'))).toEqual({
      permission: 'allow',
    });
    expect(JSON.parse(respond('beforeSubmitPrompt', 'block'))).toEqual({
      continue: false,
    });
    const session = JSON.parse(respond('sessionStart', 'allow', '{"runId":"r"}'));
    expect(session.additional_context).toBe('{"runId":"r"}');
  });

  it('resolveRunDir needs an absolute existing directory with a well-formed current-step', () => {
    const runDir = mkdtempSync(join(tmpdir(), 'amb-io-run-'));
    tempDirs.push(runDir);
    expect(resolveRunDir({})).toEqual({ ok: false, reason: 'run directory unavailable' });
    expect(resolveRunDir({ AMBROSIO_RUN_DIR: 'relative' }).ok).toBe(false);
    expect(resolveRunDir({ AMBROSIO_RUN_DIR: runDir }).ok).toBe(false);
    writeFileSync(join(runDir, 'current-step'), '../escape\n');
    expect(resolveRunDir({ AMBROSIO_RUN_DIR: runDir }).ok).toBe(false);
    writeFileSync(join(runDir, 'current-step'), 'implement\n');
    expect(resolveRunDir({ AMBROSIO_RUN_DIR: runDir })).toEqual({
      ok: true,
      runDir,
      stepId: 'implement',
    });
  });

  it('resolveWorktree prefers --root and falls back to the working directory', () => {
    expect(resolveWorktree(['--root', '/wt'], '/cwd')).toBe('/wt');
    expect(resolveWorktree([], '/cwd')).toBe('/cwd');
    expect(resolveWorktree(['--root'], '/cwd')).toBe('/cwd');
  });

  it('loadPolicy reads the policy of the step current-step names and hashes its bytes', () => {
    const runDir = mkdtempSync(join(tmpdir(), 'amb-io-policy-'));
    tempDirs.push(runDir);
    mkdirSync(join(runDir, 'steps', 'implement'), { recursive: true });
    writeFileSync(join(runDir, 'current-step'), 'implement\n');
    expect(loadPolicy(runDir).reason).toBe('policy_missing');
    const policy = {
      version: 1,
      runId: 'run-1',
      stepId: 'implement',
      shell: { allow: [], deny: [] },
      mcp: { allow: [] },
      network: false,
      writeRoots: [],
      forbiddenFlags: [],
    };
    writeFileSync(join(runDir, 'steps', 'implement', 'tool-policy.json'), JSON.stringify(policy));
    const loaded = loadPolicy(runDir);
    expect(loaded.ok).toBe(true);
    expect(loaded.policyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('denyRunDirUnavailable denies before hooks and blocks prompts', () => {
    const shell = denyRunDirUnavailable('beforeShellExecution');
    expect(shell.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(shell.stdout).agent_message).toBe('run directory unavailable');
    expect(denyRunDirUnavailable('beforeSubmitPrompt').exitCode).toBe(HOOK_DENY_EXIT_CODE);
  });

  it('appendHookLog writes injected time and redacted subject', () => {
    const root = mkdtempSync(join(tmpdir(), 'amb-io-log-'));
    tempDirs.push(root);
    const token = 'gh' + 'p_' + '01234567890123456789';
    const result = appendHookLog(
      root,
      {
        hook: 'beforeShellExecution',
        decision: 'deny',
        reason: 'secret_detected',
        subject: `cmd ${token}`,
        policyHash: 'abc',
      },
      () => '2026-01-02T03:04:05.000Z',
    );
    expect(result.ok).toBe(true);
    const line = JSON.parse(readFileSync(join(root, 'logs', 'hook-log.jsonl'), 'utf8').trim());
    expect(line.at).toBe('2026-01-02T03:04:05.000Z');
    expect(line.subject.includes(token)).toBe(false);
    expect(line.subject).toMatch(/\[REDACTED\]/);
  });

  it('readStdin resolves string input', async () => {
    expect(await readStdin('hello', 10)).toBe('hello');
  });
});

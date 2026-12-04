// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { run } from './before-shell-execution.mjs';
import { HOOK_DENY_EXIT_CODE } from './lib/io.mjs';

const scriptPath = fileURLToPath(new URL('./before-shell-execution.mjs', import.meta.url));

const basePolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'step-1',
  shell: { allow: ['rg', 'git diff', 'gh api'], deny: [] },
  mcp: { allow: [] },
  network: false,
  writeRoots: ['src/'],
  forbiddenFlags: [],
};

const tempDirs = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runDirOf(root) {
  return `${root}-run`;
}

function envFor(root) {
  return { ...process.env, AMBROSIO_RUN_DIR: runDirOf(root) };
}

function writeRunDir(root, policy) {
  const runDir = runDirOf(root);
  tempDirs.push(runDir);
  mkdirSync(join(runDir, 'steps', 'step-1'), { recursive: true });
  mkdirSync(join(runDir, 'logs'), { recursive: true });
  writeFileSync(join(runDir, 'current-step'), 'step-1\n');
  writeFileSync(join(runDir, 'steps', 'step-1', 'tool-policy.json'), JSON.stringify(policy));
  return runDir;
}

function makeRoot(withPolicy = true) {
  const root = mkdtempSync(join(tmpdir(), 'amb-hooks-shell-'));
  tempDirs.push(root);
  if (withPolicy) {
    writeRunDir(root, basePolicy);
  } else {
    const runDir = runDirOf(root);
    tempDirs.push(runDir);
    mkdirSync(join(runDir, 'steps', 'step-1'), { recursive: true });
    mkdirSync(join(runDir, 'logs'), { recursive: true });
    writeFileSync(join(runDir, 'current-step'), 'step-1\n');
  }
  return root;
}

function readLog(root) {
  return readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8');
}

function lastLogDecision(root) {
  const line = readLog(root).trim().split('\n').at(-1);
  const entry = JSON.parse(line);
  return { decision: entry.decision, reason: entry.reason };
}

describe('before-shell-execution', () => {
  it('fail-closed on unparsable stdin with non-zero exit', async () => {
    const root = makeRoot(true);
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: '{not json',
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(result.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'Hook failed closed',
    });
  });

  it('logs a redacted deny line when stdin is unparsable', async () => {
    const root = makeRoot(true);
    await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: '{not json',
      now: () => '2026-01-01T00:00:00.000Z',
    });
    const entry = JSON.parse(readLog(root).trim().split('\n').at(-1));
    expect({
      hook: entry.hook,
      decision: entry.decision,
      reason: entry.reason,
      subject: entry.subject,
    }).toEqual({
      hook: 'beforeShellExecution',
      decision: 'deny',
      reason: 'invalid_json',
      subject: '[REDACTED]',
    });
  });

  it('logs a timeout deny line when stdin never ends', async () => {
    const root = makeRoot(true);
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: new PassThrough(),
      now: () => '2026-01-01T00:00:00.000Z',
      timeoutMs: 20,
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(lastLogDecision(root)).toEqual({ decision: 'deny', reason: 'timeout' });
  });

  it('spawns with non-zero exit on unparsable stdin', () => {
    const root = makeRoot(true);
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: '{bad',
      encoding: 'utf8',
    });
    expect(proc.status).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(proc.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'Hook failed closed',
    });
  });

  it('spawns and allows an allowlisted command read from real stdin', () => {
    const root = makeRoot(true);
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: JSON.stringify({ command: 'rg foo' }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    expect(JSON.parse(proc.stdout)).toEqual({ permission: 'allow' });
    expect(lastLogDecision(root)).toEqual({ decision: 'allow', reason: 'allowlisted' });
  });

  it('denies and logs when the run directory holds no policy for the current step', async () => {
    const rootNoPolicy = makeRoot(false);
    const denied = await run({
      argv: ['--root', rootNoPolicy],
      env: envFor(rootNoPolicy),
      cwd: rootNoPolicy,
      stdin: JSON.stringify({ command: 'rg foo' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(denied.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(lastLogDecision(rootNoPolicy)).toEqual({
      decision: 'deny',
      reason: 'policy_missing',
    });
  });

  it('denies every command with a fixed reason when AMBROSIO_RUN_DIR is unset', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'amb-hooks-out-'));
    tempDirs.push(outside);
    const denied = await run({
      argv: ['--root', outside],
      env: {},
      cwd: outside,
      stdin: JSON.stringify({ command: 'rg foo' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(denied.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(denied.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'run directory unavailable',
    });
  });

  it('denies when AMBROSIO_RUN_DIR is relative, missing or has no current-step file', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'amb-hooks-out-'));
    tempDirs.push(outside);
    for (const value of ['relative/run', join(outside, 'missing'), outside]) {
      const denied = await run({
        argv: ['--root', outside],
        env: { AMBROSIO_RUN_DIR: value },
        cwd: outside,
        stdin: JSON.stringify({ command: 'rg foo' }),
      });
      expect(denied.exitCode).toBe(HOOK_DENY_EXIT_CODE);
      expect(JSON.parse(denied.stdout).agent_message).toBe('run directory unavailable');
    }
  });

  it('reads the policy of the step that current-step names', async () => {
    const root = makeRoot(true);
    const runDir = runDirOf(root);
    mkdirSync(join(runDir, 'steps', 'step-2'), { recursive: true });
    writeFileSync(
      join(runDir, 'steps', 'step-2', 'tool-policy.json'),
      JSON.stringify({ ...basePolicy, stepId: 'step-2', shell: { allow: ['ls'], deny: [] } }),
    );
    writeFileSync(join(runDir, 'current-step'), 'step-2\n');
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ command: 'rg foo' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(lastLogDecision(root)).toEqual({ decision: 'deny', reason: 'not_allowlisted' });
  });

  it('denies dangerous gh commands and logs them', async () => {
    const root = makeRoot(true);
    const postReview = 'gh api -X POST repos/o/r/pulls/1/reviews --field event=APPROVE';
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ command: postReview }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(lastLogDecision(root)).toEqual({
      decision: 'deny',
      reason: 'mandatory_denied',
    });

    const approve = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ command: 'gh pr review --approve' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(approve.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(lastLogDecision(root)).toEqual({
      decision: 'deny',
      reason: 'mandatory_denied',
    });
  });

  it('denies --approve-mcps', async () => {
    const root = makeRoot(true);
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ command: 'rg foo --approve-mcps' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(lastLogDecision(root)).toEqual({
      decision: 'deny',
      reason: 'forbidden_flag',
    });
  });

  it('denies allowlisted shell commands that embed secrets', async () => {
    const root = makeRoot(true);
    const token = 'gh' + 'p_' + '01234567890123456789';
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ command: `rg ${token}` }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(result.stdout)).toEqual({
      permission: 'deny',
      agent_message: 'secret_detected',
    });
    expect(readLog(root).includes(token)).toBe(false);
    expect(lastLogDecision(root)).toEqual({
      decision: 'deny',
      reason: 'secret_detected',
    });
  });
});

// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fileURLToPath } from 'node:url';

import { run } from './before-submit-prompt.mjs';
import { HOOK_DENY_EXIT_CODE } from './lib/io.mjs';

const scriptPath = fileURLToPath(new URL('./before-submit-prompt.mjs', import.meta.url));

const basePolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'step-1',
  shell: { allow: [], deny: [] },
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

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'amb-hooks-prompt-'));
  tempDirs.push(root);
  writeRunDir(root, basePolicy);
  return root;
}

describe('before-submit-prompt', () => {
  it('blocks prompts with slack tokens without logging token text', async () => {
    const root = makeRoot();
    const token = 'xox' + 'b-' + '1234567890-abcdefghij';
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ prompt: `use ${token} here` }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(result.stdout)).toEqual({
      continue: false,
      user_message: 'Secret-like content blocked',
    });
    const log = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8');
    expect(log.includes(token)).toBe(false);
    const entry = JSON.parse(log.trim().split('\n').at(-1));
    expect({ decision: entry.decision, reason: entry.reason }).toEqual({
      decision: 'deny',
      reason: 'secret_detected',
    });
  });

  it('continues clean prompts and logs email counts', async () => {
    const root = makeRoot();
    const clean = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ prompt: 'ship the feature' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(clean.exitCode).toBe(0);
    expect(JSON.parse(clean.stdout)).toEqual({ continue: true });
    const cleanLog = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8');
    const cleanEntry = JSON.parse(cleanLog.trim().split('\n').at(-1));
    expect({ decision: cleanEntry.decision, reason: cleanEntry.reason }).toEqual({
      decision: 'allow',
      reason: 'prompt_accepted',
    });

    const email = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ prompt: 'contact owner@example.com please' }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(email.exitCode).toBe(0);
    const log = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8');
    const lastLine = JSON.parse(log.trim().split('\n').at(-1));
    const subject = JSON.parse(lastLine.subject);
    expect(subject.pii.email).toBe(1);
  });

  it('blocks malformed JSON and logs a redacted deny line', async () => {
    const root = makeRoot();
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: '{bad',
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(HOOK_DENY_EXIT_CODE);
    expect(JSON.parse(result.stdout)).toEqual({
      continue: false,
      user_message: 'Hook failed closed',
    });
    const log = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8');
    const entry = JSON.parse(log.trim().split('\n').at(-1));
    expect({ decision: entry.decision, reason: entry.reason, subject: entry.subject }).toEqual({
      decision: 'deny',
      reason: 'invalid_json',
      subject: '[REDACTED]',
    });
  });

  it('spawns with the deny exit code on malformed JSON', () => {
    const root = makeRoot();
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: '{bad',
      encoding: 'utf8',
    });
    expect(proc.status).toBe(HOOK_DENY_EXIT_CODE);
  });

  it('spawns and continues a clean prompt read from real stdin', () => {
    const root = makeRoot();
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: JSON.stringify({ prompt: 'ship the feature' }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    expect(JSON.parse(proc.stdout)).toEqual({ continue: true });
  });
});

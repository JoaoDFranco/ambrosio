// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from './after-file-edit.mjs';

const scriptPath = fileURLToPath(new URL('./after-file-edit.mjs', import.meta.url));

const basePolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'step-1',
  shell: { allow: [], deny: [] },
  mcp: { allow: [] },
  network: false,
  writeRoots: ['src/', 'packs/'],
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
  const root = mkdtempSync(join(tmpdir(), 'amb-hooks-edit-'));
  tempDirs.push(root);
  writeRunDir(root, basePolicy);
  return root;
}

function lastLogLine(root) {
  const lines = readFileSync(join(runDirOf(root), 'logs', 'hook-log.jsonl'), 'utf8')
    .trim()
    .split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

describe('after-file-edit', () => {
  it('records edits inside write roots with redacted path subject', async () => {
    const root = makeRoot();
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ file_path: join(root, 'src/foo.ts') }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(0);
    const entry = lastLogLine(root);
    expect(entry.decision).toBe('recorded');
    expect(entry.subject).toBe('src/foo.ts');
    expect(entry.hook).toBe('afterFileEdit');
  });

  it('records edits when write roots are absolute paths under the worktree', async () => {
    const root = makeRoot();
    const policy = { ...basePolicy, writeRoots: [join(root, 'src/')] };
    writeRunDir(root, policy);
    mkdirSync(join(root, 'src'), { recursive: true });
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ file_path: join(root, 'src/foo.ts') }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(0);
    const entry = lastLogLine(root);
    expect({ decision: entry.decision, reason: entry.reason, subject: entry.subject }).toEqual({
      decision: 'recorded',
      reason: 'within_write_roots',
      subject: 'src/foo.ts',
    });
  });

  it('records violations for protected paths and outside write roots', async () => {
    const root = makeRoot();
    await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ file_path: join(root, '.ambrosio/tool-policy.json') }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    let entry = lastLogLine(root);
    expect({ decision: entry.decision, reason: entry.reason }).toEqual({
      decision: 'violation',
      reason: 'protected_segment',
    });

    await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ file_path: join(root, 'docs/readme.md') }),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    entry = lastLogLine(root);
    expect({ decision: entry.decision, reason: entry.reason }).toEqual({
      decision: 'violation',
      reason: 'outside_write_roots',
    });
  });

  it('spawns and records an edit read from real stdin', () => {
    const root = makeRoot();
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: JSON.stringify({ file_path: join(root, 'src/foo.ts') }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    const entry = lastLogLine(root);
    expect({ decision: entry.decision, reason: entry.reason, subject: entry.subject }).toEqual({
      decision: 'recorded',
      reason: 'within_write_roots',
      subject: 'src/foo.ts',
    });
  });

  it('logs unparsable payloads without throwing', async () => {
    const root = makeRoot();
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: '[]',
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.exitCode).toBe(0);
    const entry = lastLogLine(root);
    expect(entry.decision).toBe('unparsable_payload');
    expect(entry.reason).toBe('invalid_shape');
  });
});

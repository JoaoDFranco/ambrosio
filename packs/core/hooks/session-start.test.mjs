// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from './session-start.mjs';

const scriptPath = fileURLToPath(new URL('./session-start.mjs', import.meta.url));

const basePolicy = {
  version: 1,
  runId: 'run-abc',
  stepId: 'step-xyz',
  shell: { allow: ['rg'], deny: ['git push'] },
  mcp: { allow: [{ server: 'secret', tool: 'write' }] },
  network: true,
  writeRoots: ['src/'],
  forbiddenFlags: ['--approve-mcps'],
};

const expectedSummary = {
  runId: 'run-abc',
  stepId: 'step-xyz',
  contextStepId: 'context-step',
  contextPackPath: '.ambrosio/context/implement/',
  outputs: [{ path: 'src/foo.ts', schema: 'FileEdit' }],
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

function makeRoot(withContext = true) {
  const root = mkdtempSync(join(tmpdir(), 'amb-hooks-session-'));
  tempDirs.push(root);
  const runDir = writeRunDir(root, basePolicy);
  if (withContext) {
    mkdirSync(join(runDir, 'context', 'step-1'), { recursive: true });
    writeFileSync(
      join(runDir, 'context', 'step-1', 'run-context.json'),
      JSON.stringify({
        stepId: 'context-step',
        contextPackPath: '.ambrosio/context/implement/',
        outputs: [{ path: 'src/foo.ts', schema: 'FileEdit' }],
      }),
    );
  }
  return root;
}

describe('session-start', () => {
  it('stays silent when inert', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'amb-hooks-session-out-'));
    tempDirs.push(outside);
    const result = await run({ argv: ['--root', outside], cwd: outside, stdin: '{}' });
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('injects allowlisted run summary without policy secrets', async () => {
    const root = makeRoot(true);
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: JSON.stringify({ session_id: 's1' }),
    });
    const outer = JSON.parse(result.stdout);
    expect(Object.keys(outer)).toEqual(['additional_context']);
    expect(JSON.parse(outer.additional_context)).toEqual(expectedSummary);
    const blob = result.stdout;
    expect(blob.includes('git push')).toBe(false);
    expect(blob.includes('--approve-mcps')).toBe(false);
    expect(blob.includes('secret')).toBe(false);
  });

  it('spawns and injects the run summary after reading real stdin', () => {
    const root = makeRoot(true);
    const proc = spawnSync(process.execPath, [scriptPath, '--root', root], {
      env: envFor(root),
      input: JSON.stringify({ session_id: 's1' }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    const outer = JSON.parse(proc.stdout);
    expect(JSON.parse(outer.additional_context)).toEqual(expectedSummary);
  });

  it('stays silent when run context missing', async () => {
    const root = makeRoot(false);
    const result = await run({
      argv: ['--root', root],
      env: envFor(root),
      cwd: root,
      stdin: '{}',
    });
    expect(result.stdout).toBe('');
  });
});

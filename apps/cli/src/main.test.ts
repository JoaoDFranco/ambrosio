// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ok } from '@ambrosio/kernel';
import { afterEach, describe, expect, it } from 'vitest';

import { main, type MainDeps } from './main.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function deps(): Promise<{ deps: MainDeps; stdout: string[]; stderr: string[] }> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'amb-main-'));
  tempDirs.push(home);
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    deps: {
      env: { HOME: home, AMBROSIO_HOME: home },
      osHomeDir: home,
      stdout: { write: (chunk) => void stdout.push(chunk) },
      stderr: { write: (chunk) => void stderr.push(chunk) },
      isTty: false,
      fetch: () => Promise.reject(new Error('no network in tests')),
      exec: () => Promise.resolve(ok({ exitCode: 1, stdout: '', stderr: 'docker unavailable' })),
      now: { now: () => new Date('2026-03-01T09:00:00.000Z') },
    },
  };
}

describe('main', () => {
  it('prints one JSON document for status in json mode', async () => {
    const run = await deps();
    await main(['node', 'ambrosio', '--json', 'status'], run.deps);
    const lines = run.stdout.join('').trim().split('\n');
    expect(lines).toHaveLength(1);
    const document = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(Object.keys(document).sort()).toEqual(['compose', 'server', 'workspaces']);
  });

  it('exits with the usage code for an unknown command', async () => {
    const run = await deps();
    expect(await main(['node', 'ambrosio', 'no-such-command'], run.deps)).toBe(2);
    expect(run.stderr.join('')).toContain('unknown command');
  });

  it('exits with the usage code and a problem document for an unknown command in json mode', async () => {
    const run = await deps();
    expect(await main(['node', 'ambrosio', '--json', 'no-such-command'], run.deps)).toBe(2);
    const problem = JSON.parse(run.stderr.join('').trim()) as { code: string };
    expect(problem.code).toBe('validation_failed');
  });

  it('exits zero and prints the platform verbs in the help text', async () => {
    const run = await deps();
    expect(await main(['node', 'ambrosio', '--help'], run.deps)).toBe(0);
    const help = run.stdout.join('');
    for (const name of [
      'dream',
      'library',
      'package',
      'harness',
      'egm',
      'signal',
      'dlq',
      'admission',
    ]) {
      expect(help).toContain(name);
    }
  });
});

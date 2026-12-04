// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { createCliHarness } from '../testing/cli-harness.js';

import { startServerProcess } from './infra-server-process.js';
import {
  OSS_DEMO_ENV_NAME,
  OSS_DEMO_ENV_VALUE,
  OSS_DEMO_WORKSPACES,
  describeOssDemo,
  ossDemoSummary,
} from './up-oss-demo.js';

const LAUNCHER = fileURLToPath(new URL('../start-server-detached.mjs', import.meta.url));

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amb-oss-demo-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function fakePnpm(binDir: string, envDump: string): Promise<void> {
  await mkdir(binDir, { recursive: true });
  const script = path.join(binDir, 'pnpm');
  await writeFile(script, `#!/bin/sh\nprintf '%s' "$AMBROSIO_OSS_DEMO" > "${envDump}"\n`, 'utf8');
  await chmod(script, 0o755);
}

async function runLauncher(extra: readonly string[]): Promise<string> {
  const dir = await tempDir();
  const envDump = path.join(dir, 'env.txt');
  await fakePnpm(path.join(dir, 'bin'), envDump);
  const result = spawnSync(
    process.execPath,
    [LAUNCHER, '--', dir, path.join(dir, 'home'), 'true', 'server.pid', ...extra],
    {
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env['PATH'] ?? ''}` },
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(0);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      return await readFile(envDump, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return 'never written';
}

describe('up --oss-demo', () => {
  it('sets the demo variable in the server environment when the starter gets the flag', async () => {
    expect(await runLauncher(['oss-demo'])).toBe(OSS_DEMO_ENV_VALUE);
  });

  it('leaves the demo variable unset without the flag', async () => {
    expect(await runLauncher([])).toBe('');
  });

  it('passes the flag to the detached starter as its last argument', async () => {
    const repo = await tempDir();
    await mkdir(path.join(repo, 'apps', 'server', 'dist'), { recursive: true });
    await writeFile(path.join(repo, 'apps', 'server', 'dist', 'main.js'), 'export {};\n');
    const harness = await createCliHarness({ home: await tempDir() });
    const compose = {
      composeFile: path.join(repo, 'compose.yaml'),
      composeDir: repo,
      repoRoot: repo,
    };
    await startServerProcess(harness.ctx, compose, false, true);
    await startServerProcess(harness.ctx, compose, false);
    const [withDemo, without] = harness.execCalls;
    expect(withDemo?.args.at(-1)).toBe('oss-demo');
    expect(without?.args.at(-1)).toBe('server.pid');
  });

  it('names the two demo workspaces and the open hint without asking for credentials', () => {
    expect(OSS_DEMO_ENV_NAME).toBe('AMBROSIO_OSS_DEMO');
    expect(OSS_DEMO_WORKSPACES).toEqual(['ws-oss-feature', 'ws-oss-study']);
    const text = describeOssDemo('server running', ossDemoSummary());
    expect(text).toContain('ws-oss-feature');
    expect(text).toContain('ws-oss-study');
    expect(text).toContain('ambrosio open');
    expect(text).not.toMatch(/enter|paste/i);
  });
});

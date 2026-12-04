// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { DockerSandboxRunner, sandboxContainerName } from './sandbox-runner.js';

const runProcessMock = vi.fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>();

vi.mock('../system/process.js', () => ({
  DEFAULT_MAX_OUTPUT_BYTES: 10_485_760,
  DEFAULT_PROCESS_TIMEOUT_MS: 300_000,
  runProcess: (spec: ProcessSpec) => runProcessMock(spec),
}));

let root = '';
let checkout = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sandbox-test-')));
  checkout = path.join(root, 'checkout');
  await mkdir(checkout);
  process.env['SSH_AUTH_SOCK'] = '/tmp/agent.sock';
  process.env['GH_TOKEN'] = 'ghp_secret';
});

afterEach(async () => {
  runProcessMock.mockReset();
  delete process.env['SSH_AUTH_SOCK'];
  delete process.env['GH_TOKEN'];
  await rm(root, { recursive: true, force: true });
});

const on = { isOn: (): boolean => true };
const off = { isOn: (): boolean => false };

function completed(exitCode = 0): Result<ProcessResult> {
  return ok({ exitCode, stdout: 'passed', stderr: '', durationMs: 12 });
}

describe('DockerSandboxRunner', () => {
  it('passes the checkout and command as argv with an allowlisted environment', async () => {
    runProcessMock.mockResolvedValue(completed());
    const runner = new DockerSandboxRunner({
      toggles: on,
      allowedRoot: root,
      scriptPath: '/opt/run.sh',
    });
    const result = await runner.run({
      checkoutPath: checkout,
      command: ['pnpm', 'test'],
      timeoutSec: 60,
      externalPr: false,
    });
    expect(result.ok && result.value.exitCode).toBe(0);
    const spec = runProcessMock.mock.calls[0]?.[0];
    expect(spec?.command).toBe('/opt/run.sh');
    expect(spec?.args).toEqual([checkout, 'pnpm', 'test']);
    const keys = Object.keys(spec?.env ?? {});
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key === 'AMBROSIO_HOME' || key === 'PATH' || key.startsWith('AMBROSIO_SANDBOX_')).toBe(
        true,
      );
    }
    expect(spec?.env?.['AMBROSIO_HOME']).toBe(root);
    expect(spec?.env?.['AMBROSIO_SANDBOX_TIMEOUT_SECONDS']).toBe('60');
    expect(JSON.stringify(spec?.env)).not.toMatch(/ghp_secret|agent\.sock/);
  });

  it('returns toggle_off before doing anything when execution is switched off', async () => {
    const runner = new DockerSandboxRunner({ toggles: off, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: checkout,
      command: ['true'],
      timeoutSec: 5,
      externalPr: false,
    });
    expect(!result.ok && result.error.code).toBe('toggle_off');
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('refuses to run code from an external pull request', async () => {
    const runner = new DockerSandboxRunner({ toggles: on, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: checkout,
      command: ['true'],
      timeoutSec: 5,
      externalPr: true,
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('refuses a checkout outside the allowed root', async () => {
    const runner = new DockerSandboxRunner({ toggles: on, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: os.tmpdir(),
      command: ['true'],
      timeoutSec: 5,
      externalPr: false,
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('rejects an empty command', async () => {
    const runner = new DockerSandboxRunner({ toggles: on, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: checkout,
      command: [],
      timeoutSec: 5,
      externalPr: false,
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('kills the named container and returns timeout when the run exceeds its limit', async () => {
    runProcessMock.mockImplementation((spec) =>
      Promise.resolve(
        spec.command === 'docker' ? completed() : err(appError('timeout', 'Process timed out')),
      ),
    );
    const runner = new DockerSandboxRunner({ toggles: on, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: checkout,
      command: ['sleep', '999'],
      timeoutSec: 1,
      externalPr: false,
    });
    expect(!result.ok && result.error.code).toBe('timeout');
    const kill = runProcessMock.mock.calls[1]?.[0];
    expect(kill?.command).toBe('docker');
    expect(kill?.args).toEqual(['kill', sandboxContainerName(checkout, ['sleep', '999'])]);
  });

  it('reports a failing command as a result with its exit code', async () => {
    runProcessMock.mockResolvedValue(
      err(
        appError('external_failed', 'Process exited with a non-zero status', {
          exitCode: 3,
          stderrExcerpt: 'tests failed',
        }),
      ),
    );
    const runner = new DockerSandboxRunner({ toggles: on, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: checkout,
      command: ['pnpm', 'test'],
      timeoutSec: 5,
      externalPr: false,
    });
    expect(result.ok && result.value.exitCode).toBe(3);
    expect(result.ok && result.value.stderr).toBe('tests failed');
  });

  it('caps captured output', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'x'.repeat(2_000_000), stderr: '', durationMs: 1 }),
    );
    const runner = new DockerSandboxRunner({ toggles: on, allowedRoot: root });
    const result = await runner.run({
      checkoutPath: checkout,
      command: ['true'],
      timeoutSec: 5,
      externalPr: false,
    });
    expect(result.ok && result.value.truncated).toBe(true);
    expect(result.ok && result.value.stdout.length).toBe(1_048_576);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { ComposeStack } from './compose.js';

const runProcessMock = vi.fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>();

vi.mock('../system/process.js', () => ({
  DEFAULT_MAX_OUTPUT_BYTES: 10_485_760,
  DEFAULT_PROCESS_TIMEOUT_MS: 300_000,
  runProcess: (spec: ProcessSpec) => runProcessMock(spec),
}));

afterEach(() => {
  runProcessMock.mockReset();
});

function exited(stdout = ''): Result<ProcessResult> {
  return ok({ exitCode: 0, stdout, stderr: '', durationMs: 1 });
}

describe('ComposeStack', () => {
  it('starts the stack and waits for health with an argv array', async () => {
    runProcessMock.mockResolvedValue(exited());
    const result = await new ComposeStack({ projectDirectory: '/srv/ambrosio' }).up();
    expect(result.ok).toBe(true);
    const spec = runProcessMock.mock.calls[0]?.[0];
    expect(spec?.command).toBe('docker');
    expect(spec?.args).toEqual([
      'compose',
      '--project-directory',
      '/srv/ambrosio',
      'up',
      '-d',
      '--wait',
    ]);
  });

  it('stops the stack', async () => {
    runProcessMock.mockResolvedValue(exited());
    await new ComposeStack({ projectDirectory: '/srv/ambrosio' }).down();
    expect(runProcessMock.mock.calls[0]?.[0].args.slice(-1)).toEqual(['down']);
  });

  it('parses line-delimited status output', async () => {
    runProcessMock.mockResolvedValue(
      exited(
        '{"Service":"postgres","State":"running","Health":"healthy"}\n{"Service":"web","State":"exited"}\n',
      ),
    );
    const result = await new ComposeStack({ projectDirectory: '/srv/ambrosio' }).status();
    expect(result.ok && result.value).toEqual([
      { service: 'postgres', state: 'running', health: 'healthy' },
      { service: 'web', state: 'exited', health: null },
    ]);
  });

  it('parses array status output', async () => {
    runProcessMock.mockResolvedValue(exited('[{"Service":"postgres","State":"running"}]'));
    const result = await new ComposeStack({ projectDirectory: '/srv/ambrosio' }).status();
    expect(result.ok && result.value).toHaveLength(1);
  });

  it('reports a missing Docker installation as unavailable with an install hint', async () => {
    runProcessMock.mockResolvedValue(
      err(appError('unavailable', 'Process executable was not found')),
    );
    const result = await new ComposeStack({ projectDirectory: '/srv/ambrosio' }).up();
    expect(!result.ok && result.error.code).toBe('unavailable');
    expect(!result.ok && result.error.message).toMatch(/Install Docker/);
  });

  it('rejects a relative project directory without running anything', async () => {
    const result = await new ComposeStack({ projectDirectory: 'relative' }).up();
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('fails on malformed status output', async () => {
    runProcessMock.mockResolvedValue(exited('not json'));
    const result = await new ComposeStack({ projectDirectory: '/srv/ambrosio' }).status();
    expect(!result.ok && result.error.code).toBe('external_failed');
  });
});

// SPDX-License-Identifier: Apache-2.0
import { inspect } from 'node:util';
import os from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { appError, ok, type Result } from '@ambrosio/kernel';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import {
  DEV_SECRET_ENV_PREFIX,
  KEYCHAIN_SERVICE,
  LINUX_SECRET_TOOL_ENV_KEYS,
  SecretValue,
  createSecretStore,
} from './keychain.js';

const runProcessMock = vi.fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>();

vi.mock('../system/process.js', () => ({
  DEFAULT_MAX_OUTPUT_BYTES: 10_485_760,
  DEFAULT_PROCESS_TIMEOUT_MS: 300_000,
  runProcess: (spec: ProcessSpec) => runProcessMock(spec),
}));

afterEach(() => {
  runProcessMock.mockReset();
});

function processExitFailure(exitCode: number, stderr: string): Result<ProcessResult> {
  return {
    ok: false,
    error: appError('external_failed', 'Process exited with a non-zero status', {
      exitCode,
      stderrExcerpt: stderr,
    }),
  };
}

describe('createSecretStore on darwin', () => {
  const cwd = os.tmpdir();

  it('get runs security find-generic-password with the ambrosio service and returns the trimmed value', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'my-token\n', stderr: '', durationMs: 1 }),
    );
    const store = createSecretStore({ platform: 'darwin', cwd });
    const result = await store.get('tracker.token');

    expect(result.ok).toBe(true);
    if (!result.ok || result.value === null) {
      return;
    }
    expect(result.value.reveal()).toBe('my-token');
    expect(runProcessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'security',
        args: ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', 'tracker.token', '-w'],
        cwd,
      }),
    );
  });

  it('registers retrieved secrets with the optional redactor', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'my-token\n', stderr: '', durationMs: 1 }),
    );
    const redactor = { remember: vi.fn(), redact: (text: string) => text };
    const store = createSecretStore({ platform: 'darwin', cwd, redactor });
    await store.get('tracker.token');
    expect(redactor.remember).toHaveBeenCalledOnce();
  });

  it('set passes the secret on stdin and never in any recorded argv on macOS', async () => {
    runProcessMock.mockResolvedValue(ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }));
    const store = createSecretStore({ platform: 'darwin', cwd });
    const result = await store.set('tracker.token', 'super-secret-value');

    expect(result.ok).toBe(true);
    const spec = runProcessMock.mock.calls[0]?.[0] as {
      args: readonly string[];
      stdin?: string;
    };
    expect(spec.args).toEqual(['-i']);
    expect(spec.stdin).toContain('super-secret-value');
    for (const arg of spec.args) {
      expect(arg).not.toContain('super-secret-value');
    }
  });

  it('set rejects empty values before invoking security', async () => {
    const store = createSecretStore({ platform: 'darwin', cwd });
    const result = await store.set('tracker.token', '   ');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('set rejects secret values with newlines before invoking security', async () => {
    const store = createSecretStore({ platform: 'darwin', cwd });
    const result = await store.set('tracker.token', 'line-one\nline-two');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('not-found maps to ok(null); missing binary maps to unavailable', async () => {
    const store = createSecretStore({ platform: 'darwin', cwd });

    runProcessMock.mockResolvedValueOnce(processExitFailure(44, 'not found'));
    const missing = await store.get('tracker.token');
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      expect(missing.value).toBeNull();
    }

    runProcessMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'unavailable', message: 'Process executable was not found' },
    });
    const unavailable = await store.get('tracker.token');
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.error.code).toBe('unavailable');
    }
  });
});

describe('createSecretStore on linux', () => {
  const cwd = os.tmpdir();

  it('forwards D-Bus session env vars to secret-tool through the process runner', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'tok\n', stderr: '', durationMs: 1 }),
    );
    const readEnv = vi.fn((key: string) => {
      if (key === LINUX_SECRET_TOOL_ENV_KEYS[0]) {
        return 'unix:path=/run/user/1000/bus';
      }
      if (key === LINUX_SECRET_TOOL_ENV_KEYS[1]) {
        return '/run/user/1000';
      }
      return undefined;
    });
    const store = createSecretStore({ platform: 'linux', cwd, readEnv });
    await store.get('tracker.token');
    expect(runProcessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          [LINUX_SECRET_TOOL_ENV_KEYS[0]]: 'unix:path=/run/user/1000/bus',
          [LINUX_SECRET_TOOL_ENV_KEYS[1]]: '/run/user/1000',
        },
      }),
    );
  });

  it('set passes the secret on stdin and never in any recorded argv on Linux', async () => {
    runProcessMock.mockResolvedValue(ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }));
    const store = createSecretStore({ platform: 'linux', cwd });
    await store.set('backup.key', 'linux-secret');

    const spec = runProcessMock.mock.calls[0]?.[0] as {
      args: readonly string[];
      stdin?: string;
    };
    expect(spec.stdin).toBe('linux-secret');
    for (const arg of spec.args) {
      expect(arg).not.toContain('linux-secret');
    }
  });

  it('timeout from the process runner maps to unavailable', async () => {
    runProcessMock.mockResolvedValue({
      ok: false,
      error: { code: 'timeout', message: 'Process exceeded the configured timeout' },
    });
    const store = createSecretStore({ platform: 'linux', cwd });
    const result = await store.get('tracker.token');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });

  it('not-found maps to ok(null); other failures map to unavailable', async () => {
    const store = createSecretStore({ platform: 'linux', cwd });

    runProcessMock.mockResolvedValueOnce(processExitFailure(1, ''));
    const missing = await store.get('tracker.token');
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      expect(missing.value).toBeNull();
    }

    runProcessMock.mockResolvedValueOnce(processExitFailure(2, 'Secret service is locked'));
    const locked = await store.get('tracker.token');
    expect(locked.ok).toBe(false);
    if (!locked.ok) {
      expect(locked.error.code).toBe('unavailable');
    }
  });

  it('clear failure returns unavailable instead of succeeding silently', async () => {
    runProcessMock.mockResolvedValue(processExitFailure(2, 'Secret service is locked'));
    const store = createSecretStore({ platform: 'linux', cwd });
    const result = await store.delete('tracker.token');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
  });

  it('store failure stderr scrubs the attempted secret value', async () => {
    const secret = 'hunter2hunter2';
    runProcessMock.mockResolvedValue(processExitFailure(2, `store rejected ${secret}`));
    const store = createSecretStore({ platform: 'linux', cwd });
    const result = await store.set('tracker.token', secret);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['stderrExcerpt']).not.toContain(secret);
      expect(result.error.details?.['stderrExcerpt']).toContain('[REDACTED]');
    }
  });
});

describe('dev env fallback', () => {
  const cwd = os.tmpdir();

  it('ignores env fallback unless devEnvFallback is true', async () => {
    runProcessMock.mockResolvedValue(processExitFailure(44, ''));
    const store = createSecretStore({
      platform: 'darwin',
      cwd,
      readEnv: () => 'from-env',
    });
    const withoutFlag = await store.get('tracker.token');
    expect(withoutFlag.ok).toBe(true);
    if (withoutFlag.ok) {
      expect(withoutFlag.value).toBeNull();
    }

    const storeDev = createSecretStore({
      platform: 'darwin',
      cwd,
      devEnvFallback: true,
      readEnv: (key) => (key === `${DEV_SECRET_ENV_PREFIX}TRACKER_TOKEN` ? 'from-env' : undefined),
      onDevEnvFallback: vi.fn(),
    });
    const withFlag = await storeDev.get('tracker.token');
    expect(withFlag.ok).toBe(true);
    if (!withFlag.ok) {
      throw new Error('expected ok result');
    }
    expect(withFlag.value).not.toBeNull();
    if (withFlag.value === null) {
      throw new Error('expected secret value');
    }
    expect(withFlag.value.reveal()).toBe('from-env');
  });

  it('does not use dev env fallback when the keychain fails for a reason other than not-found', async () => {
    runProcessMock.mockResolvedValue(processExitFailure(1, 'User canceled unlock'));
    const onFallback = vi.fn();
    const store = createSecretStore({
      platform: 'darwin',
      cwd,
      devEnvFallback: true,
      readEnv: () => 'from-env',
      onDevEnvFallback: onFallback,
    });
    const result = await store.get('tracker.token');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
    }
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('uses dev env fallback only after linux secret-tool not-found', async () => {
    runProcessMock.mockResolvedValueOnce(processExitFailure(2, 'locked'));
    const onFallback = vi.fn();
    const store = createSecretStore({
      platform: 'linux',
      cwd,
      devEnvFallback: true,
      readEnv: () => 'from-env',
      onDevEnvFallback: onFallback,
    });
    const failed = await store.get('tracker.token');
    expect(failed.ok).toBe(false);
    expect(onFallback).not.toHaveBeenCalled();

    runProcessMock.mockResolvedValueOnce(processExitFailure(1, ''));
    const fromEnv = await store.get('tracker.token');
    expect(fromEnv.ok).toBe(true);
    if (!fromEnv.ok) {
      throw new Error('expected ok result');
    }
    expect(fromEnv.value).not.toBeNull();
    if (fromEnv.value === null) {
      throw new Error('expected secret value');
    }
    expect(fromEnv.value.reveal()).toBe('from-env');
    expect(onFallback).toHaveBeenCalledWith('tracker.token');
  });

  it('returns unsupported for set when devEnvFallback is enabled', async () => {
    const store = createSecretStore({
      platform: 'darwin',
      cwd,
      devEnvFallback: true,
      readEnv: () => undefined,
      onDevEnvFallback: vi.fn(),
    });
    const result = await store.set('tracker.token', 'nope');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unsupported');
    }
  });
});

describe('SecretValue', () => {
  it('serialises as [REDACTED] through JSON.stringify, String() and util.inspect', () => {
    const secret = new SecretValue('hidden-material');
    expect(String(secret)).toBe('[REDACTED]');
    expect(JSON.stringify(secret)).toBe('"[REDACTED]"');
    expect(inspect(secret)).toBe('[REDACTED]');
  });
});

describe('validation', () => {
  it('rejects invalid secret names before spawning a process', async () => {
    const store = createSecretStore({ platform: 'darwin', cwd: os.tmpdir() });
    const result = await store.get('INVALID NAME');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it('rejects invalid secret names for set and delete on unsupported platforms', async () => {
    const store = createSecretStore({ platform: 'win32', cwd: os.tmpdir() });
    const setResult = await store.set('INVALID NAME', 'value-12345678');
    const deleteResult = await store.delete('INVALID NAME');
    expect(setResult.ok).toBe(false);
    expect(deleteResult.ok).toBe(false);
    if (!setResult.ok && !deleteResult.ok) {
      expect(setResult.error.code).toBe('validation_failed');
      expect(deleteResult.error.code).toBe('validation_failed');
    }
  });
});

describe('createSecretStore with a per-name service', () => {
  const cwd = os.tmpdir();
  const serviceForName = (name: string): string => `com.example.scope.${name}`;

  it('darwin passes the derived service to every security command', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'my-token\n', stderr: '', durationMs: 1 }),
    );
    const store = createSecretStore({ platform: 'darwin', cwd, serviceForName });
    const service = 'com.example.scope.tracker.token';

    await store.get('tracker.token');
    await store.has('tracker.token');
    await store.set('tracker.token', 'super-secret-value');
    await store.delete('tracker.token');

    const specs = runProcessMock.mock.calls.map((call) => call[0]);
    expect(specs[0]?.args).toEqual([
      'find-generic-password',
      '-s',
      service,
      '-a',
      'tracker.token',
      '-w',
    ]);
    expect(specs[1]?.args).toEqual(['find-generic-password', '-s', service, '-a', 'tracker.token']);
    expect(specs[2]?.stdin).toBe(
      `add-generic-password -s ${service} -a tracker.token -w "super-secret-value" -U\n`,
    );
    expect(specs[3]?.args).toEqual([
      'delete-generic-password',
      '-s',
      service,
      '-a',
      'tracker.token',
    ]);
  });

  it('darwin quotes a derived service that is not a plain token inside the security script', async () => {
    runProcessMock.mockResolvedValue(ok({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }));
    const store = createSecretStore({
      platform: 'darwin',
      cwd,
      serviceForName: () => 'my "team" service',
    });

    await store.set('tracker.token', 'super-secret-value');

    expect(runProcessMock.mock.calls[0]?.[0].stdin).toBe(
      'add-generic-password -s "my \\"team\\" service" -a tracker.token -w "super-secret-value" -U\n',
    );
  });

  it('linux passes the derived service to every secret-tool command', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'my-token\n', stderr: '', durationMs: 1 }),
    );
    const store = createSecretStore({ platform: 'linux', cwd, serviceForName });
    const service = 'com.example.scope.tracker.token';

    await store.get('tracker.token');
    await store.has('tracker.token');
    await store.set('tracker.token', 'super-secret-value');
    await store.delete('tracker.token');

    const specs = runProcessMock.mock.calls.map((call) => call[0]);
    expect(specs[0]?.args).toEqual(['lookup', 'service', service, 'account', 'tracker.token']);
    expect(specs[1]?.args).toEqual(['lookup', 'service', service, 'account', 'tracker.token']);
    expect(specs[2]?.args).toEqual([
      'store',
      '--label',
      'tracker.token',
      'service',
      service,
      'account',
      'tracker.token',
    ]);
    expect(specs[3]?.args).toEqual(['clear', 'service', service, 'account', 'tracker.token']);
  });

  it.each(['darwin', 'linux'])(
    '%s rejects an empty or control-character service before running any process',
    async (platform) => {
      for (const service of ['', 'line\nbreak', 'nul\0byte']) {
        const store = createSecretStore({ platform, cwd, serviceForName: () => service });

        const results = [
          await store.get('tracker.token'),
          await store.has('tracker.token'),
          await store.set('tracker.token', 'super-secret-value'),
          await store.delete('tracker.token'),
        ];

        for (const result of results) {
          expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
        }
      }
      expect(runProcessMock).not.toHaveBeenCalled();
    },
  );

  it('keeps the shared service when no derivation is supplied', async () => {
    runProcessMock.mockResolvedValue(
      ok({ exitCode: 0, stdout: 'my-token\n', stderr: '', durationMs: 1 }),
    );
    const linux = createSecretStore({ platform: 'linux', cwd });

    await linux.get('tracker.token');

    expect(runProcessMock.mock.calls[0]?.[0].args).toEqual([
      'lookup',
      'service',
      KEYCHAIN_SERVICE,
      'account',
      'tracker.token',
    ]);
  });
});

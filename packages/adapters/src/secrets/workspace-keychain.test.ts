// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { appError, ok, type Result } from '@ambrosio/kernel';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { KEYCHAIN_SERVICE, type SecretStore } from './keychain.js';
import { createWorkspaceSecretStore, workspaceDevEnvPrefix } from './workspace-keychain.js';

const runProcessMock = vi.fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>();

vi.mock('../system/process.js', () => ({
  DEFAULT_MAX_OUTPUT_BYTES: 10_485_760,
  DEFAULT_PROCESS_TIMEOUT_MS: 300_000,
  runProcess: (spec: ProcessSpec) => runProcessMock(spec),
}));

afterEach(() => {
  runProcessMock.mockReset();
});

const cwd = os.tmpdir();

function exited(exitCode: number, stdout = '', stderr = ''): Result<ProcessResult> {
  return ok({ exitCode, stdout, stderr, durationMs: 1 });
}

function exitFailure(exitCode: number, stderr: string): Result<ProcessResult> {
  return {
    ok: false,
    error: appError('external_failed', 'Process exited with a non-zero status', {
      exitCode,
      stderrExcerpt: stderr,
    }),
  };
}

function lastSpec(): ProcessSpec {
  const spec = runProcessMock.mock.calls.at(-1)?.[0];
  expect(spec).toBeDefined();
  return spec as ProcessSpec;
}

describe('createWorkspaceSecretStore on darwin', () => {
  it('addresses every operation by the workspace service and the secret name', async () => {
    runProcessMock.mockResolvedValue(exited(0, 'token-value\n'));
    const store = createWorkspaceSecretStore('acme-core', { platform: 'darwin', cwd });
    const service = 'com.ambrosio.ws.acme-core.slack.token';

    await store.get('slack.token');
    expect(lastSpec().args).toEqual([
      'find-generic-password',
      '-s',
      service,
      '-a',
      'slack.token',
      '-w',
    ]);

    await store.has('slack.token');
    expect(lastSpec().args).toEqual(['find-generic-password', '-s', service, '-a', 'slack.token']);

    await store.set('slack.token', 'a-new-token-value');
    expect(lastSpec().args).toEqual(['-i']);
    expect(lastSpec().stdin).toBe(
      `add-generic-password -s ${service} -a slack.token -w "a-new-token-value" -U\n`,
    );

    await store.delete('slack.token');
    expect(lastSpec().args).toEqual([
      'delete-generic-password',
      '-s',
      service,
      '-a',
      'slack.token',
    ]);
  });

  it('never uses the shared ambrosio service name', async () => {
    runProcessMock.mockResolvedValue(exited(0, 'value\n'));
    const store = createWorkspaceSecretStore('acme-core', { platform: 'darwin', cwd });

    await store.get('integrations.token');

    expect(lastSpec().args).not.toContain(KEYCHAIN_SERVICE);
  });

  it('keeps the attempted value out of the error when storing fails', async () => {
    runProcessMock.mockResolvedValue(exitFailure(1, 'could not store super-secret-value'));
    const store = createWorkspaceSecretStore('acme-core', { platform: 'darwin', cwd });

    const result = await store.set('slack.token', 'super-secret-value');

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(JSON.stringify(result.error)).not.toContain('super-secret-value');
    expect(JSON.stringify(result.error)).toContain('[REDACTED]');
  });
});

describe('createWorkspaceSecretStore on linux', () => {
  it('addresses every operation by the workspace service and the secret name', async () => {
    runProcessMock.mockResolvedValue(exited(0, 'token-value\n'));
    const store = createWorkspaceSecretStore('acme-core', { platform: 'linux', cwd });
    const service = 'com.ambrosio.ws.acme-core.slack.token';

    await store.get('slack.token');
    expect(lastSpec().args).toEqual(['lookup', 'service', service, 'account', 'slack.token']);

    await store.has('slack.token');
    expect(lastSpec().args).toEqual(['lookup', 'service', service, 'account', 'slack.token']);

    await store.set('slack.token', 'a-new-token-value');
    expect(lastSpec().args).toEqual([
      'store',
      '--label',
      'slack.token',
      'service',
      service,
      'account',
      'slack.token',
    ]);
    expect(lastSpec().stdin).toBe('a-new-token-value');

    await store.delete('slack.token');
    expect(lastSpec().args).toEqual(['clear', 'service', service, 'account', 'slack.token']);
  });

  it('keeps the attempted value out of the error when storing fails', async () => {
    runProcessMock.mockResolvedValue(exitFailure(1, 'could not store super-secret-value'));
    const store = createWorkspaceSecretStore('acme-core', { platform: 'linux', cwd });

    const result = await store.set('slack.token', 'super-secret-value');

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(JSON.stringify(result.error)).not.toContain('super-secret-value');
    expect(JSON.stringify(result.error)).toContain('[REDACTED]');
  });

  it('forwards the session bus variables without scoping them to the workspace', async () => {
    runProcessMock.mockResolvedValue(exited(0, 'value\n'));
    const store = createWorkspaceSecretStore('acme-core', {
      platform: 'linux',
      cwd,
      readEnv: (key) =>
        key === 'DBUS_SESSION_BUS_ADDRESS' ? 'unix:path=/run/user/1000/bus' : undefined,
    });

    await store.get('slack.token');

    expect(lastSpec().env).toEqual({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' });
  });
});

describe.each(['darwin', 'linux'] as const)('workspace secret names on %s', (platform) => {
  it.each(['Slack.Token', 'token', 'a..b', 'slack.', '.token', 'slack token', 'slack.tok_en', ''])(
    'rejects the invalid name %j with validation_failed before running any process',
    async (name) => {
      const store = createWorkspaceSecretStore('acme-core', { platform, cwd });

      const results = [
        await store.get(name),
        await store.has(name),
        await store.set(name, 'a-new-token-value'),
        await store.delete(name),
      ];

      for (const result of results) {
        expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      }
      expect(runProcessMock).not.toHaveBeenCalled();
    },
  );

  it('gives two workspaces different services for the same secret name', async () => {
    runProcessMock.mockResolvedValue(exited(0, 'value\n'));
    const services: string[] = [];
    for (const slug of ['acme', 'acme-core', 'other-team']) {
      const store = createWorkspaceSecretStore(slug, { platform, cwd });
      await store.get('slack.token');
      const args = lastSpec().args;
      const service = args[args.indexOf(platform === 'darwin' ? '-s' : 'service') + 1];
      expect(service).toBeDefined();
      services.push(service as string);
    }

    expect(services).toEqual([
      'com.ambrosio.ws.acme.slack.token',
      'com.ambrosio.ws.acme-core.slack.token',
      'com.ambrosio.ws.other-team.slack.token',
    ]);
    expect(new Set(services).size).toBe(services.length);
  });
});

describe('workspace development environment fallback', () => {
  function storeFor(
    slug: string,
    env: Record<string, string>,
  ): { store: SecretStore; asked: string[]; used: string[] } {
    const asked: string[] = [];
    const used: string[] = [];
    const store = createWorkspaceSecretStore(slug, {
      platform: 'linux',
      cwd,
      devEnvFallback: true,
      readEnv: (key) => {
        asked.push(key);
        return env[key];
      },
      onDevEnvFallback: (name) => used.push(name),
    });
    return { store, asked, used };
  }

  it('builds the prefix from the upper-cased SQL-safe slug', () => {
    expect(workspaceDevEnvPrefix('acme-core')).toBe('AMBROSIO_SECRET_WS_ACME_CORE__');
    expect(workspaceDevEnvPrefix('ab')).toBe('AMBROSIO_SECRET_WS_AB__');
  });

  it('reads only the variable that carries the workspace slug', async () => {
    runProcessMock.mockResolvedValue(exited(1));
    const { store, asked, used } = storeFor('acme-core', {
      AMBROSIO_SECRET_WS_ACME_CORE__SLACK_TOKEN: 'workspace-value',
      AMBROSIO_SECRET_SLACK_TOKEN: 'unscoped-value',
      AMBROSIO_SECRET_WS_OTHER_TEAM__SLACK_TOKEN: 'other-value',
    });

    const result = await store.get('slack.token');

    expect(result.ok).toBe(true);
    if (!result.ok || result.value === null) {
      return;
    }
    expect(result.value.reveal()).toBe('workspace-value');
    expect(used).toEqual(['slack.token']);
    expect(asked).not.toContain('AMBROSIO_SECRET_SLACK_TOKEN');
    expect(asked).toContain('AMBROSIO_SECRET_WS_ACME_CORE__SLACK_TOKEN');
  });

  it('does not let similar slug segments share the same development variable', async () => {
    runProcessMock.mockResolvedValue(exited(1));
  const acme = storeFor('acme', {
      AMBROSIO_SECRET_WS_ACME__CORE_SLACK_TOKEN: 'acme-value',
    });
    const acmeCore = storeFor('acme-core', {
      AMBROSIO_SECRET_WS_ACME_CORE__SLACK_TOKEN: 'acme-core-value',
    });

    const acmeResult = await acme.store.get('core.slack.token');
    const coreResult = await acmeCore.store.get('slack.token');

    expect(acmeResult.ok).toBe(true);
    expect(coreResult.ok).toBe(true);
    if (!acmeResult.ok || acmeResult.value === null || !coreResult.ok || coreResult.value === null) {
      return;
    }
    expect(acmeResult.value.reveal()).toBe('acme-value');
    expect(coreResult.value.reveal()).toBe('acme-core-value');
  });

  it('finds nothing for a workspace whose own variable is unset', async () => {
    runProcessMock.mockResolvedValue(exited(1));
    const { store, used } = storeFor('other-team', {
      AMBROSIO_SECRET_WS_ACME_CORE__SLACK_TOKEN: 'workspace-value',
      AMBROSIO_SECRET_SLACK_TOKEN: 'unscoped-value',
    });

    const present = await store.has('slack.token');
    const result = await store.get('slack.token');

    expect(present).toEqual(ok(false));
    expect(result).toEqual(ok(null));
    expect(used).toEqual([]);
  });

  it('refuses to write or delete while the fallback is enabled', async () => {
    const { store } = storeFor('acme-core', {});

    expect(await store.set('slack.token', 'a-new-token-value')).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(await store.delete('slack.token')).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(runProcessMock).not.toHaveBeenCalled();
  });
});

describe('createWorkspaceSecretStore on an unsupported platform', () => {
  it('fails closed without a file-based fallback', async () => {
    const store = createWorkspaceSecretStore('acme-core', { platform: 'win32', cwd });

    expect(await store.get('slack.token')).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(await store.set('slack.token', 'a-new-token-value')).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(runProcessMock).not.toHaveBeenCalled();
  });
});

describe('createWorkspaceSecretStore slug handling', () => {
  it('treats a slug that was never validated as a programmer error', () => {
    expect(() => createWorkspaceSecretStore('Not A Slug', { platform: 'linux', cwd })).toThrow();
  });
});

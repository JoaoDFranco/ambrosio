// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApprovalService } from '@ambrosio/app-platform';

import type { Container } from '../container.js';
import {
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type TempHome,
} from '../test-support/server-fakes.js';

import {
  DEV_ENV_FLAG,
  OSS_DEMO_ENV_FLAG,
  buildDevContainer,
  createDevAdapters,
  isDevMode,
  isOssDemo,
  refuseNetwork,
} from './dev-container.js';
import { FakeGitHub } from './fake-github.js';
import { FakeSlack } from './fake-slack.js';
import { FakeTicketProviders } from './fake-ticket-providers.js';

describe('dev flags', () => {
  it('names the two environment flags', () => {
    expect(DEV_ENV_FLAG).toBe('AMBROSIO_DEV');
    expect(OSS_DEMO_ENV_FLAG).toBe('AMBROSIO_OSS_DEMO');
  });

  it('reads a flag only when it is exactly 1', () => {
    expect(isDevMode({ AMBROSIO_DEV: '1' })).toBe(true);
    expect(isDevMode({ AMBROSIO_DEV: '0' })).toBe(false);
    expect(isDevMode({ AMBROSIO_DEV: 'true' })).toBe(false);
    expect(isDevMode({})).toBe(false);
    expect(isOssDemo({ AMBROSIO_OSS_DEMO: '1' })).toBe(true);
    expect(isOssDemo({ AMBROSIO_DEV: '1' })).toBe(false);
  });
});

describe('buildDevContainer', () => {
  let temp: TempHome;

  beforeEach(async () => {
    temp = await createTempHome();
  });

  afterEach(async () => {
    await temp.remove();
  });

  it('refuses to build without a dev flag', async () => {
    const built = await buildDevContainer(await loadTestConfig(temp.home), {});
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.error.code).toBe('precondition_failed');
      expect(built.error.message).toContain(DEV_ENV_FLAG);
    }
  });

  it.each([DEV_ENV_FLAG, OSS_DEMO_ENV_FLAG])('builds when %s is 1', async (flag) => {
    const fakes = createServerFakes();
    const built = await buildDevContainer(
      await loadTestConfig(temp.home),
      { [flag]: '1' },
      fakes.overrides,
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      await built.value.close();
    }
  });

  describe('with a registered workspace', () => {
    let container: Container;

    beforeEach(async () => {
      const fakes = createServerFakes();
      await registerTestWorkspaces(fakes.files, temp.home, ['acme-core']);
      const built = await buildDevContainer(
        await loadTestConfig(temp.home),
        { [DEV_ENV_FLAG]: '1' },
        fakes.overrides,
      );
      if (!built.ok) {
        throw new Error(`the dev container did not build: ${built.error.message}`);
      }
      container = built.value;
    });

    afterEach(async () => {
      await container.close();
    });

    it('binds the deterministic adapters and leaves the real approval service in place', async () => {
      const workspace = await container.forWorkspace('acme-core');
      if (!workspace.ok) {
        throw new Error('the workspace should open');
      }
      const { adapters, gate, approvals } = workspace.value.services;
      expect(adapters.tickets).toBeInstanceOf(FakeTicketProviders);
      expect(adapters.github).toBeInstanceOf(FakeGitHub);
      expect(adapters.slack).toBeInstanceOf(FakeSlack);
      expect([...adapters.harnesses.keys()].sort()).toEqual(
        ['claude-code', 'codex', 'cursor', 'gemini', 'opencode'].sort(),
      );
      expect(approvals).toBeInstanceOf(ApprovalService);
      expect(gate).toBe(approvals);
    });

    it('reports every adapter capability as wired', async () => {
      const workspace = await container.forWorkspace('acme-core');
      if (!workspace.ok) {
        throw new Error('the workspace should open');
      }
      const { capabilities } = workspace.value.services;
      expect(capabilities['slack']).toEqual({ state: 'wired' });
      expect(capabilities['harnesses']).toEqual({ state: 'wired' });
    });
  });
});

describe('refuseNetwork', () => {
  it('rejects every request', async () => {
    await expect(refuseNetwork('https://example.com/')).rejects.toThrow(
      'Network access is disabled',
    );
  });
});

describe('createDevAdapters', () => {
  it('lets explicit overrides win over the generated adapters', async () => {
    const temp = await createTempHome();
    const config = await loadTestConfig(temp.home);
    const sleeper = (): Promise<void> => Promise.resolve();
    const adapters = createDevAdapters(config, { AMBROSIO_DEV: '1' }, { sleep: sleeper });
    expect(adapters.overrides.sleep).toBe(sleeper);
    expect(adapters.overrides.fetch).toBe(refuseNetwork);
    await temp.remove();
  });

  it('reads database credentials from the environment instead of the keychain', async () => {
    const temp = await createTempHome();
    const config = await loadTestConfig(temp.home);
    const adapters = createDevAdapters(config, {
      AMBROSIO_DEV: '1',
      AMBROSIO_SECRET_WS_ACME_CORE__DB_ROLE_APP: 'dev-only-password',
    });
    const store = adapters.overrides.secretStore?.('acme-core', {
      platform: 'plan9',
      cwd: temp.home,
    });
    const secret = await store?.get('db.role.app');
    expect(secret?.ok && secret.value?.reveal()).toBe('dev-only-password');
    await temp.remove();
  });
});

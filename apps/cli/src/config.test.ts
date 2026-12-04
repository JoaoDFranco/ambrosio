// SPDX-License-Identifier: Apache-2.0
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { HOME_CONFIG_DEFAULTS } from '@ambrosio/schemas';

import {
  DEFAULT_SERVER_URL,
  loadConfig,
  readSessionToken,
  resolveServerUrl,
  resolveWorkspace,
  validateWorkspaceSlug,
} from './config.js';

describe('resolveServerUrl', () => {
  const baseConfig = structuredClone(HOME_CONFIG_DEFAULTS);
  baseConfig.server.port = 4001;

  it('prefers the flag over env, config file-derived URL and default', () => {
    const r = resolveServerUrl({
      flag: 'http://127.0.0.1:5000',
      env: { AMBROSIO_SERVER_URL: 'http://127.0.0.1:6000' },
      config: baseConfig,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe('http://127.0.0.1:5000');
    }
  });

  it('prefers env over config when the flag is absent', () => {
    const r = resolveServerUrl({
      flag: undefined,
      env: { AMBROSIO_SERVER_URL: 'http://localhost:6001' },
      config: baseConfig,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe('http://localhost:6001');
    }
  });

  it('falls back to config-derived URL then default', () => {
    const r = resolveServerUrl({
      flag: undefined,
      env: {},
      config: baseConfig,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe('http://127.0.0.1:4001');
    }

    const minimal = structuredClone(HOME_CONFIG_DEFAULTS);
    const r2 = resolveServerUrl({
      flag: undefined,
      env: {},
      config: minimal,
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.value).toBe(DEFAULT_SERVER_URL);
    }
  });

  it('rejects a non-loopback host with forbidden', () => {
    const r = resolveServerUrl({
      flag: 'http://10.0.0.1:3000',
      env: {},
      config: HOME_CONFIG_DEFAULTS,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('forbidden');
    }
  });

  it('rejects IPv6 loopback because the local API is reachable only on 127.0.0.1 or localhost', () => {
    const r = resolveServerUrl({
      flag: 'http://[::1]:3000',
      env: {},
      config: HOME_CONFIG_DEFAULTS,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('forbidden');
    }
  });

  it('rejects https with validation_failed', () => {
    const r = resolveServerUrl({
      flag: 'https://127.0.0.1:3000',
      env: {},
      config: HOME_CONFIG_DEFAULTS,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
  });

  it('preserves explicit port 80 for localhost so normalisation does not substitute the default port', () => {
    const r = resolveServerUrl({
      flag: 'http://localhost:80',
      env: {},
      config: HOME_CONFIG_DEFAULTS,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe('http://localhost:80');
    }
  });

  it('uses the default port when the URL omits a port', () => {
    const r = resolveServerUrl({
      flag: 'http://127.0.0.1',
      env: {},
      config: HOME_CONFIG_DEFAULTS,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe(DEFAULT_SERVER_URL);
    }
  });
});

async function workspaceHome(
  slug = 'ws-oss',
): Promise<{ readonly home: string; readonly dir: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'amb-cli-'));
  const dir = path.join(home, 'workspaces', slug);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return { home, dir };
}

describe('readSessionToken', () => {
  it('returns unavailable with an ambrosio up hint when the token file is missing', async () => {
    const { home } = await workspaceHome();
    const r = await readSessionToken(home, 'ws-oss');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('unavailable');
      expect(r.error.details?.['hint']).toContain('ambrosio up');
    }
  });

  it('returns forbidden when the token file is readable by group or other', async () => {
    const { home, dir } = await workspaceHome();
    await writeFile(path.join(dir, 'session-token'), 'token-value', { mode: 0o644 });
    const r = await readSessionToken(home, 'ws-oss');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('forbidden');
    }
  });

  it('returns forbidden when the token path is a symbolic link', async () => {
    const { home, dir } = await workspaceHome();
    const target = path.join(home, 'real-token');
    await writeFile(target, 'token-value', { mode: 0o600 });
    await symlink(target, path.join(dir, 'session-token'));
    const r = await readSessionToken(home, 'ws-oss');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('forbidden');
    }
  });

  it('returns forbidden when the token path is a directory', async () => {
    const { home, dir } = await workspaceHome();
    await mkdir(path.join(dir, 'session-token'), { mode: 0o700 });
    const r = await readSessionToken(home, 'ws-oss');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('forbidden');
    }
  });

  it('reads a strictly private token file without echoing the secret in errors', async () => {
    const { home, dir } = await workspaceHome();
    const tokenPath = path.join(dir, 'session-token');
    await writeFile(tokenPath, 'my-secret-token\n', { mode: 0o600 });
    await chmod(tokenPath, 0o600);
    const r = await readSessionToken(home, 'ws-oss');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe('my-secret-token');
    }
  });

  it('reads the token of the requested workspace and not the token of another one', async () => {
    const first = await workspaceHome('ws-one');
    await writeFile(path.join(first.dir, 'session-token'), 'token-one\n', { mode: 0o600 });
    const secondDir = path.join(first.home, 'workspaces', 'ws-two');
    await mkdir(secondDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(secondDir, 'session-token'), 'token-two\n', { mode: 0o600 });
    const one = await readSessionToken(first.home, 'ws-one');
    const two = await readSessionToken(first.home, 'ws-two');
    expect(one.ok && one.value).toBe('token-one');
    expect(two.ok && two.value).toBe('token-two');
  });

  it('ignores a session token kept directly in the home directory', async () => {
    const { home } = await workspaceHome();
    await writeFile(path.join(home, 'session-token'), 'home-level-token\n', { mode: 0o600 });
    const r = await readSessionToken(home, 'ws-oss');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('unavailable');
    }
  });

  it('refuses a slug that would leave the workspaces directory before touching the file system', async () => {
    const { home } = await workspaceHome();
    await writeFile(path.join(home, 'session-token'), 'home-level-token\n', { mode: 0o600 });
    const r = await readSessionToken(home, '../..');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
  });
});

describe('validateWorkspaceSlug', () => {
  it.each(['ab', 'lab', 'team-a', 'a1-b2', 'default', `a${'b'.repeat(30)}`])(
    'accepts %s',
    (slug) => {
      const r = validateWorkspaceSlug(slug);
      expect(r).toEqual({ ok: true, value: slug });
    },
  );

  it.each(['', 'a', '-lab', 'Lab', 'lab_one', '../evil', 'a/b', 'lab ', `a${'b'.repeat(31)}`])(
    'refuses %j with validation_failed',
    (slug) => {
      const r = validateWorkspaceSlug(slug);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('validation_failed');
      }
    },
  );
});

describe('resolveWorkspace', () => {
  const homeConfig = { ...structuredClone(HOME_CONFIG_DEFAULTS), workspace: 'from-config' };

  it('prefers the flag over the environment and the home config', () => {
    const r = resolveWorkspace({
      flag: 'from-flag',
      env: { AMBROSIO_WORKSPACE: 'from-env' },
      homeConfig,
    });
    expect(r).toEqual({ ok: true, value: 'from-flag' });
  });

  it('prefers the environment over the home config when the flag is absent', () => {
    const r = resolveWorkspace({ env: { AMBROSIO_WORKSPACE: 'from-env' }, homeConfig });
    expect(r).toEqual({ ok: true, value: 'from-env' });
  });

  it('falls back to the workspace named in the home config', () => {
    const r = resolveWorkspace({ flag: undefined, env: {}, homeConfig });
    expect(r).toEqual({ ok: true, value: 'from-config' });
  });

  it('falls back to the default workspace key of the schema defaults', () => {
    const r = resolveWorkspace({
      env: {},
      homeConfig: structuredClone(HOME_CONFIG_DEFAULTS),
    });
    expect(r).toEqual({ ok: true, value: 'default' });
  });

  it('treats an empty flag and an empty environment value as absent', () => {
    const r = resolveWorkspace({ flag: '  ', env: { AMBROSIO_WORKSPACE: '' }, homeConfig });
    expect(r).toEqual({ ok: true, value: 'from-config' });
  });

  it('refuses an invalid flag instead of falling through to a valid lower source', () => {
    const r = resolveWorkspace({
      flag: '../evil',
      env: { AMBROSIO_WORKSPACE: 'from-env' },
      homeConfig,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
  });

  it('refuses an invalid environment value and an invalid home config value', () => {
    const fromEnv = resolveWorkspace({ env: { AMBROSIO_WORKSPACE: 'Bad Slug' }, homeConfig });
    expect(fromEnv.ok).toBe(false);
    const fromConfig = resolveWorkspace({
      env: {},
      homeConfig: { ...homeConfig, workspace: 'x' },
    });
    expect(fromConfig.ok).toBe(false);
  });
});

describe('loadConfig', () => {
  it('returns validation_failed for invalid YAML', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'amb-cli-'));
    await writeFile(path.join(tmp, 'config.yaml'), '[', 'utf8');
    const r = await loadConfig(tmp);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
  });
});

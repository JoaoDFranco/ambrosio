// SPDX-License-Identifier: Apache-2.0
import * as os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { HOME_CONFIG_DEFAULTS } from '@ambrosio/schemas';

import { ENV_OVERRIDES, loadConfig } from './config.js';

describe('loadConfig', () => {
  it('applies defaults when config.yaml is absent and AMBROSIO_HOME overrides the home directory', async () => {
    const home = path.join(os.tmpdir(), 'ambrosio-config-home');
    const loaded = await loadConfig({
      env: { AMBROSIO_HOME: home },
      readFile: () => Promise.resolve(err(appError('not_found', 'missing'))),
      homeDirOverride: '/tmp/user',
    });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.home).toBe(home);
      expect(loaded.value.config).toEqual(HOME_CONFIG_DEFAULTS);
      expect(loaded.value.sources['server.port']).toBe('default');
    }
  });

  it('environment overrides win over config.yaml and sources records env', async () => {
    const home = path.join(os.tmpdir(), 'ambrosio-config-merge');
    const yaml = `
server:
  port: 4000
database:
  host: db.example
logging:
  level: warn
`;
    const loaded = await loadConfig({
      env: {
        AMBROSIO_HOME: home,
        AMBROSIO_PORT: '5000',
        AMBROSIO_LOG_LEVEL: 'error',
      },
      readFile: (target) => {
        if (target.endsWith('config.yaml')) {
          return Promise.resolve(ok(yaml));
        }
        return Promise.resolve(err(appError('not_found', 'missing')));
      },
      homeDirOverride: '/tmp/user',
    });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.config.server.port).toBe(5000);
      expect(loaded.value.config.logging.level).toBe('error');
      expect(loaded.value.config.database.host).toBe('db.example');
      expect(loaded.value.sources['server.port']).toBe('env');
      expect(loaded.value.sources['logging.level']).toBe('env');
      expect(loaded.value.sources['database.host']).toBe('file');
    }
  });

  it('rejects server.host other than 127.0.0.1 and port outside 1024-65535 with validation_failed', async () => {
    const home = path.join(os.tmpdir(), 'ambrosio-config-invalid');
    const badHost = await loadConfig({
      env: { AMBROSIO_HOME: home },
      readFile: () =>
        Promise.resolve(
          ok(`
server:
  host: 0.0.0.0
  port: 3000
`),
        ),
      homeDirOverride: '/tmp/user',
    });
    expect(badHost.ok).toBe(false);
    if (!badHost.ok) {
      expect(badHost.error.code).toBe('validation_failed');
      expect(badHost.error.details?.['path']).toBeDefined();
    }

    const badPort = await loadConfig({
      env: { AMBROSIO_HOME: home, AMBROSIO_PORT: '80' },
      readFile: () => Promise.resolve(err(appError('not_found', 'missing'))),
      homeDirOverride: '/tmp/user',
    });
    expect(badPort.ok).toBe(false);
    if (!badPort.ok) {
      expect(badPort.error.code).toBe('validation_failed');
      expect(badPort.error.details?.['path']).toBe('server.port');
    }
  });

  it('rejects a password or apiKey key in config.yaml', async () => {
    const home = path.join(os.tmpdir(), 'ambrosio-config-secrets');
    for (const yaml of ['database:\n  password: secret\n', 'runner:\n  apiKey: secret\n']) {
      const loaded = await loadConfig({
        env: { AMBROSIO_HOME: home },
        readFile: () => Promise.resolve(ok(yaml)),
        homeDirOverride: '/tmp/user',
      });
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        expect(loaded.error.code).toBe('validation_failed');
        expect(loaded.error.details?.['path']).toBeDefined();
      }
    }
  });

  it('reports only the key path for an unknown config.yaml key and never its value', async () => {
    const home = path.join(os.tmpdir(), 'ambrosio-config-unknown');
    const loaded = await loadConfig({
      env: { AMBROSIO_HOME: home },
      readFile: () => Promise.resolve(ok('server:\n  port: 3000\nextra: hunter2\n')),
      homeDirOverride: '/tmp/user',
    });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe('validation_failed');
      expect(loaded.error.details?.['path']).toBe('extra');
      expect(JSON.stringify(loaded.error)).not.toContain('hunter2');
    }
  });

  it('ignores environment variables outside the supported override list', async () => {
    const home = path.join(os.tmpdir(), 'ambrosio-config-ignored-env');
    const loaded = await loadConfig({
      env: { AMBROSIO_HOME: home, AMBROSIO_DB_PASSWORD: 'hunter2' },
      readFile: () => Promise.resolve(err(appError('not_found', 'missing'))),
      homeDirOverride: '/tmp/user',
    });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.config).toEqual(HOME_CONFIG_DEFAULTS);
      expect(JSON.stringify(loaded.value)).not.toContain('hunter2');
    }
  });

  it('lists the supported environment override keys', () => {
    expect(ENV_OVERRIDES).toEqual([
      'AMBROSIO_HOME',
      'AMBROSIO_PORT',
      'AMBROSIO_DB_HOST',
      'AMBROSIO_DB_PORT',
      'AMBROSIO_DB_NAME',
      'AMBROSIO_DB_USER',
      'AMBROSIO_LOG_LEVEL',
    ]);
  });
});

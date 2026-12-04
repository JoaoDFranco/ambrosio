// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { DEFAULT_SERVER_PORT } from '../common';
import {
  AMBROSIO_HOME_DEFAULT,
  HOME_CONFIG_DEFAULTS,
  HOME_DIR_MODE,
  HOME_DIRS,
  HOME_FILE_MODE,
  HOME_FILES,
  HomeConfig,
  SHELL_EXPORTS_DIR,
  SUPERVISOR_REGISTRY_RELATIVE_PATH,
  WORKSPACE_DIRS,
  WORKSPACE_FILES,
  WORKSPACES_DIR,
} from './home-config';

describe('home-config', () => {
  it('exports the home directory layout constants', () => {
    expect(AMBROSIO_HOME_DEFAULT).toBe('~/.ambrosio');
    expect(HOME_DIR_MODE).toBe(0o700);
    expect(HOME_FILE_MODE).toBe(0o600);
    expect(HOME_FILES).toEqual(['config.yaml', 'session-token']);
    expect(HOME_DIRS).toHaveLength(12);
  });

  it('HOME_CONFIG_DEFAULTS uses DEFAULT_SERVER_PORT and cursor-cli runner', () => {
    expect(HOME_CONFIG_DEFAULTS.server.host).toBe('127.0.0.1');
    expect(HOME_CONFIG_DEFAULTS.server.port).toBe(DEFAULT_SERVER_PORT);
    expect(HOME_CONFIG_DEFAULTS.runner.kind).toBe('cursor-cli');
    expect(Value.Check(HomeConfig, HOME_CONFIG_DEFAULTS)).toBe(true);
  });

  it('rejects secrets and non-localhost bind', () => {
    expect(
      Value.Check(HomeConfig, {
        ...HOME_CONFIG_DEFAULTS,
        apiKey: 'secret',
      }),
    ).toBe(false);
    expect(
      Value.Check(HomeConfig, {
        ...HOME_CONFIG_DEFAULTS,
        server: { host: '127.0.0.1', port: 1023 },
      }),
    ).toBe(false);
  });

  it('accepts custom packs paths and logging level', () => {
    expect(
      Value.Check(HomeConfig, {
        ...HOME_CONFIG_DEFAULTS,
        packs: { paths: ['~/packs/local'] },
        logging: { level: 'debug' },
      }),
    ).toBe(true);
  });

  it('exports the supervisor registry path and per-workspace layout constants', () => {
    expect(SUPERVISOR_REGISTRY_RELATIVE_PATH).toBe('supervisor/workspaces.json');
    expect(WORKSPACES_DIR).toBe('workspaces');
    expect(SHELL_EXPORTS_DIR).toBe('exports/shell');
    expect(WORKSPACE_FILES).toEqual(['config.yaml']);
    expect(WORKSPACE_DIRS).toEqual([
      'sources',
      'okf-mirror',
      'repos',
      'projects',
      'sidecars',
      'runs',
      'backups',
      'archive',
      'signals',
      'migrations',
    ]);
  });
});

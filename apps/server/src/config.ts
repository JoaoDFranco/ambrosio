// SPDX-License-Identifier: Apache-2.0
import * as os from 'node:os';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  AMBROSIO_HOME_DEFAULT,
  HOME_CONFIG_DEFAULTS,
  HomeConfig,
  LOG_LEVELS,
  type HomeConfig as HomeConfigType,
  type LogLevel,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { parse as parseYaml } from 'yaml';

export const ENV_OVERRIDES = [
  'AMBROSIO_HOME',
  'AMBROSIO_PORT',
  'AMBROSIO_DB_HOST',
  'AMBROSIO_DB_PORT',
  'AMBROSIO_DB_NAME',
  'AMBROSIO_DB_USER',
  'AMBROSIO_LOG_LEVEL',
] as const;

export type ConfigSource = 'default' | 'file' | 'env';

export type LoadedConfig = {
  readonly home: string;
  readonly config: HomeConfigType;
  readonly sources: Readonly<Record<string, ConfigSource>>;
};

export type LoadConfigInput = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (path: string) => Promise<Result<string>>;
  readonly homeDirOverride?: string;
};

function expandTilde(input: string, homedir: string): string {
  if (input === '~') {
    return homedir;
  }
  if (input.startsWith('~/')) {
    return path.join(homedir, input.slice(2));
  }
  return input;
}

function resolveHomeDir(
  env: Readonly<Record<string, string | undefined>>,
  homedir: string,
): Result<string> {
  const raw = env['AMBROSIO_HOME'];
  if (raw !== undefined && raw.trim() !== '') {
    return ok(expandTilde(raw.trim(), homedir));
  }
  return ok(expandTilde(AMBROSIO_HOME_DEFAULT, homedir));
}

function normalizeConfigKey(key: string): string {
  return key.replace(/[-_]/g, '').toLowerCase();
}

function isForbiddenConfigKey(key: string): boolean {
  const normalized = normalizeConfigKey(key);
  if (normalized === 'password' || normalized === 'secret' || normalized === 'apikey') {
    return true;
  }
  return normalized.endsWith('token');
}

function findForbiddenKeyPath(value: unknown, prefix = ''): string | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const childPath = findForbiddenKeyPath(value[index], `${prefix}/${index}`);
      if (childPath !== null) {
        return childPath;
      }
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isForbiddenConfigKey(key)) {
      return prefix === '' ? `/${key}` : `${prefix}/${key}`;
    }
    const childPath = findForbiddenKeyPath(child, prefix === '' ? `/${key}` : `${prefix}/${key}`);
    if (childPath !== null) {
      return childPath;
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function configPathToDotted(configPath: string): string {
  return configPath.replace(/^\//, '').replace(/\//g, '.');
}

function deepMergeRecords(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const existing = merged[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      merged[key] = deepMergeRecords(existing, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function flattenSources(
  value: unknown,
  source: ConfigSource,
  prefix = '',
  out: Record<string, ConfigSource> = {},
): Record<string, ConfigSource> {
  if (value === null || typeof value !== 'object') {
    if (prefix !== '') {
      out[prefix] = source;
    }
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const pathKey = prefix === '' ? String(index) : `${prefix}.${index}`;
      flattenSources(item, source, pathKey, out);
    });
    return out;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const pathKey = prefix === '' ? key : `${prefix}.${key}`;
    if (isPlainObject(child) || Array.isArray(child)) {
      flattenSources(child, source, pathKey, out);
    } else {
      out[pathKey] = source;
    }
  }
  return out;
}

function markFileSources(
  sources: Record<string, ConfigSource>,
  fileValue: Record<string, unknown>,
  prefix = '',
): void {
  for (const [key, child] of Object.entries(fileValue)) {
    const pathKey = prefix === '' ? key : `${prefix}.${key}`;
    if (isPlainObject(child)) {
      markFileSources(sources, child, pathKey);
    } else {
      sources[pathKey] = 'file';
    }
  }
}

function validateHomeConfig(value: unknown): Result<HomeConfigType> {
  const forbiddenPath = findForbiddenKeyPath(value);
  if (forbiddenPath !== null) {
    return err(
      appError('validation_failed', 'Home configuration contains a forbidden secret key', {
        path: configPathToDotted(forbiddenPath),
      }),
    );
  }
  if (!Value.Check(HomeConfig, value)) {
    const errors = [...Value.Errors(HomeConfig, value)];
    const failingPath = configPathToDotted(errors[0]?.path ?? '/');
    return err(
      appError('validation_failed', 'Home configuration is invalid', { path: failingPath }),
    );
  }
  return ok(Value.Decode(HomeConfig, value));
}

function parsePositiveInt(raw: string, pathKey: string): Result<number> {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return err(
      appError('validation_failed', 'Environment override must not be empty', { path: pathKey }),
    );
  }
  if (!/^\d+$/.test(trimmed)) {
    return err(
      appError('validation_failed', 'Environment override must be an integer', { path: pathKey }),
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  return ok(parsed);
}

function applyEnvOverrides(
  config: HomeConfigType,
  sources: Record<string, ConfigSource>,
  env: Readonly<Record<string, string | undefined>>,
): Result<HomeConfigType> {
  let next = config;

  const portRaw = env['AMBROSIO_PORT'];
  if (portRaw !== undefined) {
    const port = parsePositiveInt(portRaw, 'server.port');
    if (!port.ok) {
      return port;
    }
    next = { ...next, server: { ...next.server, port: port.value } };
    sources['server.port'] = 'env';
  }

  const dbHost = env['AMBROSIO_DB_HOST'];
  if (dbHost !== undefined && dbHost.trim() !== '') {
    next = { ...next, database: { ...next.database, host: dbHost.trim() } };
    sources['database.host'] = 'env';
  }

  const dbPortRaw = env['AMBROSIO_DB_PORT'];
  if (dbPortRaw !== undefined) {
    const dbPort = parsePositiveInt(dbPortRaw, 'database.port');
    if (!dbPort.ok) {
      return dbPort;
    }
    next = { ...next, database: { ...next.database, port: dbPort.value } };
    sources['database.port'] = 'env';
  }

  const dbName = env['AMBROSIO_DB_NAME'];
  if (dbName !== undefined && dbName.trim() !== '') {
    next = { ...next, database: { ...next.database, name: dbName.trim() } };
    sources['database.name'] = 'env';
  }

  const dbUser = env['AMBROSIO_DB_USER'];
  if (dbUser !== undefined && dbUser.trim() !== '') {
    next = { ...next, database: { ...next.database, user: dbUser.trim() } };
    sources['database.user'] = 'env';
  }

  const logRaw = env['AMBROSIO_LOG_LEVEL'];
  if (logRaw !== undefined && logRaw.trim() !== '') {
    const candidate = logRaw.trim().toLowerCase();
    if (!LOG_LEVELS.includes(candidate as LogLevel)) {
      return err(
        appError('validation_failed', 'Unknown log level override', { path: 'logging.level' }),
      );
    }
    next = { ...next, logging: { level: candidate as LogLevel } };
    sources['logging.level'] = 'env';
  }

  return validateHomeConfig(next);
}

/** Loads and validates ~/.ambrosio configuration from defaults, config.yaml and safe env overrides. */
export async function loadConfig(input: LoadConfigInput): Promise<Result<LoadedConfig>> {
  const homedir = input.homeDirOverride ?? os.homedir();
  const homeResult = resolveHomeDir(input.env, homedir);
  if (!homeResult.ok) {
    return homeResult;
  }
  const home = homeResult.value;

  const sources = flattenSources(HOME_CONFIG_DEFAULTS, 'default');
  let merged: unknown = structuredClone(HOME_CONFIG_DEFAULTS);

  const configPath = path.join(home, 'config.yaml');
  const fileResult = await input.readFile(configPath);
  if (fileResult.ok) {
    let parsed: unknown;
    try {
      parsed = parseYaml(fileResult.value);
    } catch {
      return err(
        appError('validation_failed', 'config.yaml is not valid YAML', { path: 'config.yaml' }),
      );
    }
    if (parsed === null || parsed === undefined) {
      parsed = {};
    }
    if (!isPlainObject(parsed)) {
      return err(
        appError('validation_failed', 'config.yaml must be a mapping', { path: 'config.yaml' }),
      );
    }
    const forbiddenPath = findForbiddenKeyPath(parsed);
    if (forbiddenPath !== null) {
      return err(
        appError('validation_failed', 'Home configuration contains a forbidden secret key', {
          path: configPathToDotted(forbiddenPath),
        }),
      );
    }
    merged = deepMergeRecords(merged as Record<string, unknown>, parsed);
    markFileSources(sources, parsed);
  } else if (fileResult.error.code !== 'not_found') {
    return err(
      appError('unavailable', 'Could not read config.yaml', { path: configPath }, fileResult.error),
    );
  }

  const validated = validateHomeConfig(merged);
  if (!validated.ok) {
    return validated;
  }

  const sourceMap: Record<string, ConfigSource> = { ...sources };
  const withEnv = applyEnvOverrides(validated.value, sourceMap, input.env);
  if (!withEnv.ok) {
    return withEnv;
  }

  return ok({
    home,
    config: withEnv.value,
    sources: sourceMap,
  });
}

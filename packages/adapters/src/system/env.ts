// SPDX-License-Identifier: Apache-2.0
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { AMBROSIO_HOME_DEFAULT, LOG_LEVELS, type LogLevel } from '@ambrosio/schemas';

/** Default chosen: minimal POSIX-style keys copied into child process environments. */
export const BASE_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'TMPDIR'] as const;

export const DENIED_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'AZURE_OPENAI_API_KEY',
] as const;

const NODE_ENV_VALUES = ['development', 'production', 'test'] as const;
export type NodeEnv = (typeof NODE_ENV_VALUES)[number];

export type AmbrosioEnv = {
  readonly ambrosioHome: string;
  readonly ambrosioDev: boolean;
  readonly testDatabaseUrl: string | undefined;
  readonly logLevel: LogLevel;
  readonly nodeEnv: NodeEnv;
};

function isDeniedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return DENIED_ENV_KEYS.some((denied) => denied.toUpperCase() === upper);
}

function parseBooleanEnv(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return undefined;
}

/** Copies only {@link BASE_ENV_ALLOWLIST} from the parent environment, then merges safe extras. */
export function buildMinimalEnv(
  extra?: Readonly<Record<string, string>>,
): Result<Record<string, string>> {
  if (extra !== undefined) {
    for (const key of Object.keys(extra)) {
      if (isDeniedEnvKey(key)) {
        return err(
          appError('forbidden', 'Child process environment must not include LLM provider API keys'),
        );
      }
    }
  }

  const env: Record<string, string> = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }

  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value;
    }
  }

  for (const key of Object.keys(env)) {
    if (isDeniedEnvKey(key)) {
      return err(
        appError('forbidden', 'Child process environment must not include LLM provider API keys'),
      );
    }
  }

  return ok(env);
}

/** Reads and validates known Ambrosio environment variables from `process.env`. */
export function readAmbrosioEnv(): Result<AmbrosioEnv> {
  const homeRaw = process.env['AMBROSIO_HOME'];
  const ambrosioHome =
    homeRaw === undefined || homeRaw.trim() === '' ? AMBROSIO_HOME_DEFAULT : homeRaw.trim();
  if (ambrosioHome.length === 0) {
    return err(appError('validation_failed', 'AMBROSIO_HOME must not be empty when set'));
  }

  const devRaw = process.env['AMBROSIO_DEV'];
  let ambrosioDev = false;
  if (devRaw !== undefined && devRaw.trim() !== '') {
    const parsed = parseBooleanEnv(devRaw);
    if (parsed === undefined) {
      return err(appError('validation_failed', 'AMBROSIO_DEV must be a boolean flag'));
    }
    ambrosioDev = parsed;
  }

  const testDbRaw = process.env['AMBROSIO_TEST_DATABASE_URL'];
  let testDatabaseUrl: string | undefined;
  if (testDbRaw !== undefined) {
    const trimmed = testDbRaw.trim();
    if (trimmed === '') {
      return err(
        appError('validation_failed', 'AMBROSIO_TEST_DATABASE_URL must not be empty when set'),
      );
    }
    testDatabaseUrl = trimmed;
  }

  const logRaw = process.env['LOG_LEVEL'];
  let logLevel: LogLevel = 'info';
  if (logRaw !== undefined && logRaw.trim() !== '') {
    const candidate = logRaw.trim().toLowerCase();
    if (!LOG_LEVELS.includes(candidate as LogLevel)) {
      return err(appError('validation_failed', 'LOG_LEVEL must be a known log level'));
    }
    logLevel = candidate as LogLevel;
  }

  const nodeEnvRaw = process.env['NODE_ENV'];
  let nodeEnv: NodeEnv = 'development';
  if (nodeEnvRaw !== undefined && nodeEnvRaw.trim() !== '') {
    const candidate = nodeEnvRaw.trim();
    if (!NODE_ENV_VALUES.includes(candidate as NodeEnv)) {
      return err(
        appError('validation_failed', 'NODE_ENV must be development, production, or test'),
      );
    }
    nodeEnv = candidate as NodeEnv;
  }

  return ok({
    ambrosioHome,
    ambrosioDev,
    testDatabaseUrl,
    logLevel,
    nodeEnv,
  });
}

// SPDX-License-Identifier: Apache-2.0
// OS keychain access for Ambrosio credentials; values never appear in argv or child environments.

import { inspect } from 'node:util';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_PROCESS_TIMEOUT_MS,
  runProcess,
  type ProcessSpec,
} from '../system/process.js';

/** Placeholder used whenever a secret must not appear in strings or structured output. */
export const REDACTED_PLACEHOLDER = '[REDACTED]' as const;

export type SecretRedactor = {
  remember(value: SecretValue): void;
  redact(text: string): string;
};

/** Default chosen: generic-password service name for all Ambrosio entries. */
export const KEYCHAIN_SERVICE = 'ambrosio' as const;

/** Default chosen: dotted lower-case segments such as tracker.token or backup.key. */
export const SECRET_NAME_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;

/** Prefix for dev-only env fallback variables (name segment uppercased, dots to underscores). */
export const DEV_SECRET_ENV_PREFIX = 'AMBROSIO_SECRET_' as const;

/** Injected env keys forwarded to Linux secret-tool alongside the minimal child environment. */
export const LINUX_SECRET_TOOL_ENV_KEYS = ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'] as const;

const MACOS_ITEM_NOT_FOUND_EXIT = 44;

export type SecretStore = {
  get(name: string): Promise<Result<SecretValue | null>>;
  has(name: string): Promise<Result<boolean>>;
  set(name: string, value: string): Promise<Result<void>>;
  delete(name: string): Promise<Result<void>>;
};

type SecretStoreOptionsBase = {
  readonly platform: string;
  readonly cwd: string;
  readonly redactor?: SecretRedactor;
  /** Keychain service that holds one secret; omitted, every secret uses {@link KEYCHAIN_SERVICE}. */
  readonly serviceForName?: (name: string) => string;
};

export type SecretStoreOptions =
  | (SecretStoreOptionsBase & {
      readonly devEnvFallback?: false;
      readonly readEnv?: (key: string) => string | undefined;
      readonly onDevEnvFallback?: (secretName: string) => void;
    })
  | (SecretStoreOptionsBase & {
      readonly devEnvFallback: true;
      readonly readEnv: (key: string) => string | undefined;
      readonly onDevEnvFallback: (secretName: string) => void;
    });

/** Opaque secret wrapper; string conversion and JSON never expose the raw value. */
export class SecretValue {
  readonly #value: string;

  constructor(raw: string) {
    this.#value = trimSingleTrailingNewline(raw);
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED_PLACEHOLDER;
  }

  toJSON(): string {
    return REDACTED_PLACEHOLDER;
  }

  [inspect.custom](): string {
    return REDACTED_PLACEHOLDER;
  }
}

/** Builds a platform backend; unsupported platforms fail every call with err('unsupported'). */
export function createSecretStore(options: SecretStoreOptions): SecretStore {
  if (options.platform === 'darwin') {
    return createDarwinStore(options);
  }
  if (options.platform === 'linux') {
    return createLinuxStore(options);
  }
  return createUnsupportedStore(options);
}

function trimSingleTrailingNewline(raw: string): string {
  if (raw.endsWith('\n')) {
    return raw.slice(0, -1);
  }
  return raw;
}

function validateSecretName(name: string): Result<void> {
  if (!SECRET_NAME_PATTERN.test(name)) {
    return err(appError('validation_failed', 'Secret name has an invalid shape'));
  }
  return ok(undefined);
}

function validateSecretValueForSecurityScript(value: string): Result<void> {
  if (value.trim() === '') {
    return err(appError('validation_failed', 'Secret value must not be empty'));
  }
  if (value.includes('\0') || /[\n\r]/.test(value)) {
    return err(
      appError('validation_failed', 'Secret value contains disallowed control characters'),
    );
  }
  return ok(undefined);
}

function linuxSecretToolProcessEnv(
  options: SecretStoreOptions,
): Readonly<Record<string, string>> | undefined {
  if (options.readEnv === undefined) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const key of LINUX_SECRET_TOOL_ENV_KEYS) {
    const value = options.readEnv(key);
    if (value !== undefined && value !== '') {
      env[key] = value;
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function scrubStderrExcerpt(
  options: SecretStoreOptions,
  stderr: string,
  attemptedValue: string,
): string {
  const excerpt = stderr.slice(0, 4096);
  const redacted = options.redactor?.redact(excerpt) ?? excerpt;
  if (attemptedValue.length < 8) {
    return redacted;
  }
  return redacted.split(attemptedValue).join(REDACTED_PLACEHOLDER);
}

/** secret-tool signals missing entries with exit 1 and no stdout or stderr. */
function isLinuxSecretToolNotFound(exitCode: number, stdout: string, stderr: string): boolean {
  return exitCode === 1 && stdout.trim() === '' && stderr.trim() === '';
}

function devEnvKey(name: string): string {
  const suffix = name.toUpperCase().replace(/\./g, '_');
  return `${DEV_SECRET_ENV_PREFIX}${suffix}`;
}

function readDevSecret(options: SecretStoreOptions, name: string): SecretValue | null {
  if (options.devEnvFallback !== true || options.readEnv === undefined) {
    return null;
  }
  const value = options.readEnv(devEnvKey(name));
  if (value === undefined || value.trim() === '') {
    return null;
  }
  options.onDevEnvFallback(name);
  return new SecretValue(value);
}

function registerWithRedactor(
  options: SecretStoreOptions,
  value: SecretValue | null,
): SecretValue | null {
  if (value !== null) {
    options.redactor?.remember(value);
  }
  return value;
}

async function runKeychainProcess(
  spec: Omit<ProcessSpec, 'timeoutMs' | 'maxOutputBytes'>,
): Promise<Result<{ exitCode: number; stdout: string; stderr: string }>> {
  const result = await runProcess({
    ...spec,
    timeoutMs: DEFAULT_PROCESS_TIMEOUT_MS,
    maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
  });
  if (result.ok) {
    return ok({
      exitCode: result.value.exitCode,
      stdout: result.value.stdout,
      stderr: result.value.stderr,
    });
  }
  const error = result.error;
  if (error.code === 'timeout' || error.code === 'unavailable') {
    return err(
      appError('unavailable', error.message, {
        stderrExcerpt: redactedStderr(error.details),
      }),
    );
  }
  if (error.code === 'external_failed') {
    const exitCode =
      typeof error.details?.['exitCode'] === 'number' ? error.details['exitCode'] : -1;
    return ok({
      exitCode,
      stdout: '',
      stderr:
        typeof error.details?.['stderrExcerpt'] === 'string' ? error.details['stderrExcerpt'] : '',
    });
  }
  return err(
    appError('unavailable', error.message, {
      stderrExcerpt: redactedStderr(error.details),
    }),
  );
}

function redactedStderr(details: Readonly<Record<string, unknown>> | undefined): string {
  const excerpt = details?.['stderrExcerpt'];
  return typeof excerpt === 'string' ? excerpt : '';
}

function escapeSecurityScriptString(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function resolveService(options: SecretStoreOptions, name: string): Result<string> {
  const service =
    options.serviceForName === undefined ? KEYCHAIN_SERVICE : options.serviceForName(name);
  if (service.length === 0 || hasControlCharacter(service)) {
    return err(appError('validation_failed', 'Keychain service name is invalid'));
  }
  return ok(service);
}

const SECURITY_SCRIPT_SAFE_TOKEN = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

function securityScriptToken(value: string): string {
  return SECURITY_SCRIPT_SAFE_TOKEN.test(value) ? value : escapeSecurityScriptString(value);
}

function createUnsupportedStore(options: SecretStoreOptions): SecretStore {
  return {
    get(name: string): Promise<Result<SecretValue | null>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return Promise.resolve(err(valid.error));
      }
      const fromEnv = readDevSecret(options, name);
      if (fromEnv !== null) {
        return Promise.resolve(ok(registerWithRedactor(options, fromEnv)));
      }
      return Promise.resolve(
        err(appError('unsupported', 'Secret store is not available on this platform')),
      );
    },
    has(name: string): Promise<Result<boolean>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return Promise.resolve(err(valid.error));
      }
      if (options.devEnvFallback === true && options.readEnv !== undefined) {
        return Promise.resolve(ok(readDevSecret(options, name) !== null));
      }
      return Promise.resolve(
        err(appError('unsupported', 'Secret store is not available on this platform')),
      );
    },
    set(name: string): Promise<Result<void>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return Promise.resolve(err(valid.error));
      }
      return Promise.resolve(
        err(appError('unsupported', 'Secret store is not available on this platform')),
      );
    },
    delete(name: string): Promise<Result<void>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return Promise.resolve(err(valid.error));
      }
      return Promise.resolve(
        err(appError('unsupported', 'Secret store is not available on this platform')),
      );
    },
  };
}

function createDarwinStore(options: SecretStoreOptions): SecretStore {
  const base = { cwd: options.cwd };

  return {
    async get(name: string): Promise<Result<SecretValue | null>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return err(valid.error);
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'security',
        args: ['find-generic-password', '-s', service.value, '-a', name, '-w'],
      });
      if (!run.ok) {
        return err(run.error);
      }
      if (run.value.exitCode === 0) {
        const trimmed = trimSingleTrailingNewline(run.value.stdout);
        if (trimmed.length === 0) {
          return err(appError('unavailable', 'Keychain returned an empty secret value'));
        }
        const secret = registerWithRedactor(options, new SecretValue(run.value.stdout));
        return ok(secret);
      }
      if (run.value.exitCode === MACOS_ITEM_NOT_FOUND_EXIT) {
        const fromEnv = readDevSecret(options, name);
        if (fromEnv !== null) {
          return ok(registerWithRedactor(options, fromEnv));
        }
        return ok(null);
      }
      return err(
        appError('unavailable', 'Keychain lookup failed', {
          stderrExcerpt: run.value.stderr.slice(0, 4096),
          exitCode: run.value.exitCode,
        }),
      );
    },

    async has(name: string): Promise<Result<boolean>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return err(valid.error);
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'security',
        args: ['find-generic-password', '-s', service.value, '-a', name],
      });
      if (!run.ok) {
        return err(run.error);
      }
      if (run.value.exitCode === 0) {
        return ok(true);
      }
      if (run.value.exitCode === MACOS_ITEM_NOT_FOUND_EXIT) {
        if (options.devEnvFallback === true && options.readEnv !== undefined) {
          const fromEnv = readDevSecret(options, name);
          return ok(fromEnv !== null);
        }
        return ok(false);
      }
      return err(
        appError('unavailable', 'Keychain presence check failed', {
          stderrExcerpt: run.value.stderr.slice(0, 4096),
          exitCode: run.value.exitCode,
        }),
      );
    },

    async set(name: string, value: string): Promise<Result<void>> {
      if (options.devEnvFallback === true) {
        return err(
          appError('unsupported', 'Dev env fallback cannot write secrets to the keychain'),
        );
      }
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return valid;
      }
      const valueValid = validateSecretValueForSecurityScript(value);
      if (!valueValid.ok) {
        return valueValid;
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const script = `add-generic-password -s ${securityScriptToken(service.value)} -a ${name} -w ${escapeSecurityScriptString(value)} -U\n`;
      const run = await runKeychainProcess({
        ...base,
        command: 'security',
        args: ['-i'],
        stdin: script,
      });
      if (!run.ok) {
        return run;
      }
      if (run.value.exitCode === 0) {
        return ok(undefined);
      }
      return err(
        appError('unavailable', 'Keychain store failed', {
          stderrExcerpt: scrubStderrExcerpt(options, run.value.stderr, value),
          exitCode: run.value.exitCode,
        }),
      );
    },

    async delete(name: string): Promise<Result<void>> {
      if (options.devEnvFallback === true) {
        return err(appError('unsupported', 'Dev env fallback cannot delete keychain entries'));
      }
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return valid;
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'security',
        args: ['delete-generic-password', '-s', service.value, '-a', name],
      });
      if (!run.ok) {
        return run;
      }
      if (run.value.exitCode === 0 || run.value.exitCode === MACOS_ITEM_NOT_FOUND_EXIT) {
        return ok(undefined);
      }
      return err(
        appError('unavailable', 'Keychain delete failed', {
          stderrExcerpt: run.value.stderr.slice(0, 4096),
          exitCode: run.value.exitCode,
        }),
      );
    },
  };
}

function createLinuxStore(options: SecretStoreOptions): SecretStore {
  const processEnv = linuxSecretToolProcessEnv(options);
  const base =
    processEnv === undefined ? { cwd: options.cwd } : { cwd: options.cwd, env: processEnv };

  return {
    async get(name: string): Promise<Result<SecretValue | null>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return err(valid.error);
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'secret-tool',
        args: ['lookup', 'service', service.value, 'account', name],
      });
      if (!run.ok) {
        return err(run.error);
      }
      if (run.value.exitCode === 0) {
        const trimmed = trimSingleTrailingNewline(run.value.stdout);
        if (trimmed.length === 0) {
          return err(appError('unavailable', 'Secret service returned an empty value'));
        }
        return ok(registerWithRedactor(options, new SecretValue(run.value.stdout)));
      }
      if (isLinuxSecretToolNotFound(run.value.exitCode, run.value.stdout, run.value.stderr)) {
        const fromEnv = readDevSecret(options, name);
        if (fromEnv !== null) {
          return ok(registerWithRedactor(options, fromEnv));
        }
        return ok(null);
      }
      return err(
        appError('unavailable', 'Secret service lookup failed', {
          stderrExcerpt: run.value.stderr.slice(0, 4096),
          exitCode: run.value.exitCode,
        }),
      );
    },

    async has(name: string): Promise<Result<boolean>> {
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return err(valid.error);
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'secret-tool',
        args: ['lookup', 'service', service.value, 'account', name],
      });
      if (!run.ok) {
        return err(run.error);
      }
      if (run.value.exitCode === 0 && run.value.stdout.length > 0) {
        return ok(true);
      }
      if (isLinuxSecretToolNotFound(run.value.exitCode, run.value.stdout, run.value.stderr)) {
        if (options.devEnvFallback === true && options.readEnv !== undefined) {
          return ok(readDevSecret(options, name) !== null);
        }
        return ok(false);
      }
      if (run.value.exitCode === 0) {
        return err(appError('unavailable', 'Secret service presence check returned empty output'));
      }
      return err(
        appError('unavailable', 'Secret service presence check failed', {
          stderrExcerpt: run.value.stderr.slice(0, 4096),
          exitCode: run.value.exitCode,
        }),
      );
    },

    async set(name: string, value: string): Promise<Result<void>> {
      if (options.devEnvFallback === true) {
        return err(
          appError('unsupported', 'Dev env fallback cannot write secrets to the keychain'),
        );
      }
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return valid;
      }
      const valueValid = validateSecretValueForSecurityScript(value);
      if (!valueValid.ok) {
        return valueValid;
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'secret-tool',
        args: ['store', '--label', name, 'service', service.value, 'account', name],
        stdin: value,
      });
      if (!run.ok) {
        return run;
      }
      if (run.value.exitCode === 0) {
        return ok(undefined);
      }
      return err(
        appError('unavailable', 'Secret service store failed', {
          stderrExcerpt: scrubStderrExcerpt(options, run.value.stderr, value),
          exitCode: run.value.exitCode,
        }),
      );
    },

    async delete(name: string): Promise<Result<void>> {
      if (options.devEnvFallback === true) {
        return err(appError('unsupported', 'Dev env fallback cannot delete keychain entries'));
      }
      const valid = validateSecretName(name);
      if (!valid.ok) {
        return valid;
      }
      const service = resolveService(options, name);
      if (!service.ok) {
        return err(service.error);
      }
      const run = await runKeychainProcess({
        ...base,
        command: 'secret-tool',
        args: ['clear', 'service', service.value, 'account', name],
      });
      if (!run.ok) {
        return run;
      }
      if (run.value.exitCode === 0) {
        return ok(undefined);
      }
      if (isLinuxSecretToolNotFound(run.value.exitCode, run.value.stdout, run.value.stderr)) {
        return ok(undefined);
      }
      return err(
        appError('unavailable', 'Secret service clear failed', {
          stderrExcerpt: run.value.stderr.slice(0, 4096),
          exitCode: run.value.exitCode,
        }),
      );
    },
  };
}

// SPDX-License-Identifier: Apache-2.0
import pino, { type Logger as PinoLogger } from 'pino';

import type { Logger } from '@ambrosio/app-kit';
import { SECRET_PATTERNS as KERNEL_SECRET_PATTERNS, type SecretPattern } from '@ambrosio/kernel';
import { LOG_LEVELS, type LogLevel } from '@ambrosio/schemas';

/** Credential-like substrings for log and error scrubbing; shared with export redaction. */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  ...KERNEL_SECRET_PATTERNS,
  { kind: 'secret', label: 'llm_api_key', regex: /sk-[A-Za-z0-9_-]{16,}/g },
  { kind: 'secret', label: 'cli_token_argument', regex: /--token=[^\s'"]+/g },
];

const REDACTED = '[REDACTED]' as const;

const SENSITIVE_KEY_FRAGMENTS: readonly string[] = [
  'apikey',
  'authorization',
  'cookie',
  'password',
  'secret',
];

function isSensitiveKey(key: string): boolean {
  const normalised = key.toLowerCase().replace(/[-_]/g, '');
  if (normalised.endsWith('token')) {
    return true;
  }
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalised.includes(fragment));
}

/** Replaces known secret shapes in free text with {@link REDACTED}. */
export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern.regex, REDACTED);
  }
  return result;
}

/** Redacts secret shapes in strings and replaces the value of every credential-named key. */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const redacted: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(record)) {
      if (isSensitiveKey(key)) {
        redacted[key] = REDACTED;
      } else {
        redacted[key] = redactValue(nested);
      }
    }
    return redacted;
  }
  return value;
}

const PINO_REDACT_PATHS: readonly string[] = [
  'token',
  'Token',
  'TOKEN',
  'authorization',
  'Authorization',
  'AUTHORIZATION',
  'cookie',
  'Cookie',
  'COOKIE',
  'password',
  'Password',
  'PASSWORD',
  'secret',
  'Secret',
  'SECRET',
  'apiKey',
  'apikey',
  'ApiKey',
  'APIKEY',
  'approvalToken',
  'ApprovalToken',
  'APPROVALTOKEN',
  '*.token',
  '*.Token',
  '*.TOKEN',
  '*.authorization',
  '*.Authorization',
  '*.cookie',
  '*.Cookie',
  '*.password',
  '*.Password',
  '*.secret',
  '*.Secret',
  '*.apiKey',
  '*.apikey',
  '*.approvalToken',
  '*.ApprovalToken',
];

export type CreateLoggerOptions = {
  readonly level: LogLevel;
  readonly destination?: pino.DestinationStream;
  readonly base?: Record<string, unknown>;
};

class PinoLoggerAdapter implements Logger {
  private readonly logger: PinoLogger;

  constructor(logger: PinoLogger) {
    this.logger = logger;
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.log('debug', message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.log('info', message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.log('warn', message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.log('error', message, fields);
  }

  child(fields: Record<string, unknown>): Logger {
    return new PinoLoggerAdapter(this.logger.child(redactValue(fields) as Record<string, unknown>));
  }

  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    fields?: Record<string, unknown>,
  ): void {
    const safeMessage = redactSecrets(message);
    if (fields === undefined) {
      this.logger[level](safeMessage);
      return;
    }
    this.logger[level](redactValue(fields) as Record<string, unknown>, safeMessage);
  }
}

/** Structured logger with secret redaction; never reads `process.env`. */
export function createLogger(options: CreateLoggerOptions): Logger {
  if (!LOG_LEVELS.includes(options.level)) {
    throw new Error('log level must be a known level');
  }
  const base =
    options.base === undefined ? undefined : (redactValue(options.base) as Record<string, unknown>);
  const logger = pino(
    {
      level: options.level,
      redact: {
        paths: [...PINO_REDACT_PATHS],
        censor: REDACTED,
      },
      base,
    },
    options.destination,
  );
  return new PinoLoggerAdapter(logger);
}

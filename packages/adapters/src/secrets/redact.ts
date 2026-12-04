// SPDX-License-Identifier: Apache-2.0
// Secret scrubbing for logs, errors and API output; complements export redaction in domain-platform.

import { appError, type AppError } from '@ambrosio/kernel';

import { DENIED_ENV_KEYS } from '../system/env.js';
import { SECRET_PATTERNS as ADAPTER_SECRET_PATTERNS } from '../system/logger.js';

import { REDACTED_PLACEHOLDER, type SecretRedactor, type SecretValue } from './keychain.js';

export { REDACTED_PLACEHOLDER };
export type { SecretRedactor };

/** Default chosen: credential-like env var names beyond the static deny list. */
export const SECRET_ENV_DENYLIST_PATTERN =
  /^(?:AMBROSIO_SECRET_[A-Z0-9_]+|(?:[A-Z0-9_]*_)?(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD)(?:_[A-Z0-9_]*)?)$/i;

/**
 * Default chosen: object keys whose values are replaced before string scrubbing. Matched against
 * the key lowercased with `-` and `_` removed, so `api_key`, `X-Api-Key` and `apiKey` all match.
 */
export const SENSITIVE_KEY_PATTERN = /(?:token$|secret|passw(?:or)?d|apikey|authorization|cookie)/;

/**
 * Extends adapter log patterns with Basic auth and GitHub user-to-server tokens. The Basic
 * pattern needs a padded-length base64 credential containing an uppercase letter after the first
 * character, a digit or a base64 symbol, so prose such as "Basic authentication" is kept.
 */
export const TOKEN_PATTERNS: readonly RegExp[] = [
  ...ADAPTER_SECRET_PATTERNS.map((entry) => entry.regex),
  /\bBasic\s+(?=[A-Za-z0-9+/][A-Za-z0-9+/=]*[A-Z0-9+/=])(?:[A-Za-z0-9+/]{4}){2,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![A-Za-z0-9+/=])/g,
  /ghu_[A-Za-z0-9_]+/g,
  /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]\s*['"]?[^\s'"]{8,}/gi,
] as const;

/** Returns a redactor that remembers exact secret strings for later log and error scrubbing. */
export function createSecretRedactor(): SecretRedactor {
  const known = new Set<string>();
  return {
    remember(value: SecretValue): void {
      const raw = value.reveal();
      if (raw.length >= 8) {
        known.add(raw);
      }
    },
    redact(text: string): string {
      return redactText(text, [...known]);
    },
  };
}

function isSensitiveObjectKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key.toLowerCase().replace(/[-_]/g, ''));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces token-like substrings and optional exact known values in free text. */
export function redactText(text: string, known: readonly string[] = []): string {
  let result = text;
  const sortedKnown = [...known]
    .filter((value) => value.length >= 8)
    .sort((a, b) => b.length - a.length);
  for (const value of sortedKnown) {
    result = result.replace(new RegExp(escapeRegExp(value), 'g'), REDACTED_PLACEHOLDER);
  }
  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED_PLACEHOLDER);
  }
  return result;
}

/** Deep-copies a value while scrubbing sensitive keys and string leaves; handles cycles. */
export function redactDeep(value: unknown, known: readonly string[] = []): unknown {
  const seen = new WeakMap<object, unknown>();

  const visit = (current: unknown): unknown => {
    if (typeof current === 'string') {
      return redactText(current, known);
    }
    if (current === null || typeof current !== 'object') {
      return current;
    }
    if (seen.has(current)) {
      return seen.get(current);
    }
    if (Array.isArray(current)) {
      const copy: unknown[] = [];
      seen.set(current, copy);
      for (const entry of current) {
        copy.push(visit(entry));
      }
      return copy;
    }
    const record = current as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    seen.set(current, copy);
    for (const [key, nested] of Object.entries(record)) {
      if (isSensitiveObjectKey(key)) {
        copy[key] = REDACTED_PLACEHOLDER;
      } else {
        copy[key] = visit(nested);
      }
    }
    return copy;
  };

  return visit(value);
}

function stringifyCause(cause: unknown, known: readonly string[]): string | undefined {
  if (cause === undefined) {
    return undefined;
  }
  if (cause instanceof Error) {
    return cause.message;
  }
  if (typeof cause === 'string') {
    return cause;
  }
  try {
    return JSON.stringify(redactDeep(cause, known));
  } catch {
    return '[unstringifiable cause]';
  }
}

/** Returns a copy of an expected failure with scrubbed message, details and cause text. */
export function redactError(error: AppError, known: readonly string[] = []): AppError {
  const safeMessage = redactText(error.message, known);
  const safeDetails =
    error.details === undefined
      ? undefined
      : (redactDeep(error.details, known) as Readonly<Record<string, unknown>>);
  const causeText = stringifyCause(error.cause, known);
  const safeCause = causeText === undefined ? undefined : redactText(causeText, known);
  return appError(error.code, safeMessage, safeDetails, safeCause);
}

/** True when an env var name must not be forwarded to child processes. */
export function isDeniedSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (DENIED_ENV_KEYS.some((denied) => denied.toUpperCase() === upper)) {
    return true;
  }
  return SECRET_ENV_DENYLIST_PATTERN.test(key);
}

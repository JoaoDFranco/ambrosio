// SPDX-License-Identifier: Apache-2.0
/** Small input and output helpers shared by the platform command modules. */

import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appError, type AppError } from '@ambrosio/kernel';
import { BrainScopeSchema, UuidSchema, validate } from '@ambrosio/schemas';
import yaml from 'yaml';

import { CliExecutionError } from '../program.js';

import { errnoCode } from './infra-shared.js';

const FILE_MODE = 0o600;

export function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

export function failWith(error: AppError): never {
  throw new CliExecutionError(error);
}

/** Returns the allowed value that equals the input, or refuses with the list of choices. */
export function pickChoice<const T extends readonly string[]>(
  values: T,
  raw: string | undefined,
  flag: string,
): T[number] {
  const chosen = values.find((value) => value === raw);
  if (chosen === undefined) {
    return invalid(`${flag} must be one of ${values.join(', ')}`, { value: raw });
  }
  return chosen;
}

export function parseWholeNumber(raw: string, flag: string, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    return invalid(`${flag} must be a whole number from ${min} to ${max}`, { value: raw });
  }
  return value;
}

export function requireUuid(raw: string, what: string): string {
  const trimmed = raw.trim();
  if (!validate(UuidSchema, trimmed).ok) {
    return invalid(`${what} must be given as an id`, { value: raw });
  }
  return trimmed;
}

export function requireBrainScope(raw: string, flag: string): string {
  const trimmed = raw.trim();
  if (!validate(BrainScopeSchema, trimmed).ok) {
    return invalid(
      `${flag} must be personal, team:<name> or company:<name> with a lower-case name of letters, digits and dashes`,
      { value: raw },
    );
  }
  return trimmed;
}

export function requireText(raw: string | undefined, flag: string): string {
  const trimmed = raw?.trim() ?? '';
  if (trimmed.length === 0) {
    return invalid(`${flag} is required`);
  }
  return trimmed;
}

export async function readInputFile(file: string, what: string): Promise<string> {
  try {
    return await readFile(path.resolve(file), 'utf8');
  } catch (cause) {
    const code = errnoCode(cause);
    return failWith(
      appError(
        code === 'ENOENT' ? 'not_found' : 'external_failed',
        `Cannot read ${what} at ${file}`,
        { path: file },
      ),
    );
  }
}

export async function readInputBytes(file: string, what: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(path.resolve(file)));
  } catch (cause) {
    const code = errnoCode(cause);
    return failWith(
      appError(
        code === 'ENOENT' ? 'not_found' : 'external_failed',
        `Cannot read ${what} at ${file}`,
        { path: file },
      ),
    );
  }
}

/** Writes an output file readable by its owner only, whatever the umask is. */
export async function writeOwnerOnlyFile(file: string, data: string | Uint8Array): Promise<string> {
  const target = path.resolve(file);
  try {
    await writeFile(target, data, { mode: FILE_MODE });
    await chmod(target, FILE_MODE);
  } catch (cause) {
    return failWith(
      appError('external_failed', cause instanceof Error ? cause.message : `Cannot write ${file}`, {
        path: file,
      }),
    );
  }
  return target;
}

/** One `key: value` line per field; nested values are written as compact JSON. */
export function describeRecord(record: object): string {
  return Object.entries(record)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('\n');
}

export function nextPageHint(nextCursor: string | null | undefined): string {
  return nextCursor === null || nextCursor === undefined
    ? ''
    : `\nnext page: --cursor ${nextCursor}`;
}

/** Parses a YAML file into plain data; a syntax error is a validation failure. */
export async function readYamlFile(file: string, what: string): Promise<unknown> {
  const raw = await readInputFile(file, what);
  try {
    return yaml.parse(raw) as unknown;
  } catch (cause) {
    return invalid(`${what} is not valid YAML`, {
      file,
      reason: cause instanceof Error ? cause.message : 'parse error',
    });
  }
}

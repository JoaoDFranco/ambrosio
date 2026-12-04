// SPDX-License-Identifier: Apache-2.0
// List pagination helpers and opaque cursors for REST list endpoints.

import { canonicalJson } from './canonical-json';
import { appError } from './errors';
import type { Result } from './result';
import { err, ok } from './result';

/** Paginated list slice with an opaque continuation cursor. */
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

/** Default chosen: an undefined limit uses {@link DEFAULT_PAGE_LIMIT}. */
export function clampLimit(limit?: number): number {
  if (limit === undefined) {
    return DEFAULT_PAGE_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) {
    return 1;
  }
  if (floored > MAX_PAGE_LIMIT) {
    return MAX_PAGE_LIMIT;
  }
  return floored;
}

export type CursorPosition = Readonly<Record<string, string | number | boolean | null>>;

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/** Encodes a flat cursor position as unpadded base64url of canonical JSON (RFC 4648 base64url alphabet). */
export function encodeCursor(position: CursorPosition): string {
  const json = canonicalJson(position);
  const bytes = textEncoder.encode(json);
  return bytesToBase64Url(bytes);
}

/** Decodes {@link encodeCursor} output; fails closed with {@code validation_failed}. */
export function decodeCursor(cursor: string): Result<CursorPosition> {
  if (cursor.length === 0) {
    return err(appError('validation_failed', 'empty cursor'));
  }
  if (cursor.includes('=')) {
    return err(appError('validation_failed', 'cursor must not contain padding'));
  }
  if (!BASE64URL_PATTERN.test(cursor)) {
    return err(appError('validation_failed', 'invalid base64url cursor'));
  }

  const bytes = base64UrlToBytes(cursor);
  if (bytes === null) {
    return err(appError('validation_failed', 'invalid base64url cursor'));
  }

  let json: string;
  try {
    json = textDecoder.decode(bytes);
  } catch {
    return err(appError('validation_failed', 'invalid UTF-8 in cursor'));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return err(appError('validation_failed', 'cursor is not JSON'));
  }

  const position = parseCursorPosition(parsed);
  if (position === null) {
    return err(appError('validation_failed', 'cursor JSON must be a flat object'));
  }
  return ok(position);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    const triplet = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    output += BASE64URL_ALPHABET[(triplet >> 18) & 63];
    output += BASE64URL_ALPHABET[(triplet >> 12) & 63];
    if (b1 !== undefined) {
      output += BASE64URL_ALPHABET[(triplet >> 6) & 63];
    }
    if (b2 !== undefined) {
      output += BASE64URL_ALPHABET[triplet & 63];
    }
  }
  return output;
}

function base64UrlToBytes(cursor: string): Uint8Array | null {
  const length = cursor.length;
  if (length === 0) {
    return new Uint8Array(0);
  }
  if (length % 4 === 1) {
    return null;
  }

  const outputLength = Math.floor((length * 3) / 4);
  const bytes = new Uint8Array(outputLength);
  let byteIndex = 0;

  for (let index = 0; index < length; index += 4) {
    const chunk = cursor.slice(index, index + 4);
    let triplet = 0;
    let chunkLength = chunk.length;
    for (let charIndex = 0; charIndex < chunk.length; charIndex += 1) {
      const value = base64UrlValue(chunk[charIndex] ?? '');
      if (value === null) {
        return null;
      }
      triplet = (triplet << 6) | value;
    }
    while (chunkLength < 4) {
      triplet <<= 6;
      chunkLength += 1;
    }

    if (byteIndex < outputLength) {
      bytes[byteIndex] = (triplet >> 16) & 0xff;
      byteIndex += 1;
    }
    if (byteIndex < outputLength && chunk.length > 2) {
      bytes[byteIndex] = (triplet >> 8) & 0xff;
      byteIndex += 1;
    }
    if (byteIndex < outputLength && chunk.length > 3) {
      bytes[byteIndex] = triplet & 0xff;
      byteIndex += 1;
    }
  }

  return bytes;
}

function base64UrlValue(character: string): number | null {
  const index = BASE64URL_ALPHABET.indexOf(character);
  return index === -1 ? null : index;
}

function parseCursorPosition(value: unknown): CursorPosition | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const position: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(record)) {
    const entry = record[key];
    if (
      entry === null ||
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      typeof entry === 'number'
    ) {
      if (typeof entry === 'number' && !Number.isFinite(entry)) {
        return null;
      }
      position[key] = entry;
      continue;
    }
    return null;
  }
  return Object.freeze(position);
}

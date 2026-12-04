// SPDX-License-Identifier: Apache-2.0
// Pure text helpers for tokens and display-safe strings.

import { invariant } from './assert';

const COMBINING_MARK = /[\u0300-\u036f]/g;
const NON_SLUG = /[^a-z0-9]+/g;

/** Approximate token estimate: ceil(character count / 4). */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/** Lowercase ASCII slug; diacritics removed, separators collapsed to single hyphens. */
export function slugify(text: string): string {
  const ascii = text.toLowerCase().normalize('NFKD').replace(COMBINING_MARK, '');
  const collapsed = ascii.replace(NON_SLUG, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return collapsed;
}

/** Shortens {@code text} to at most {@code max} code units, preserving a trailing {@code ellipsis}. */
export function truncate(text: string, max: number, ellipsis = '…'): string {
  invariant(max >= ellipsis.length, 'max must fit ellipsis');
  if (text.length <= max) {
    return text;
  }
  let end = max - ellipsis.length;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}${ellipsis}`;
}

/** Collapses Unicode whitespace runs to a single space and trims both ends. */
export function normaliseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

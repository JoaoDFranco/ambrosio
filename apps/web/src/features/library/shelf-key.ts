// SPDX-License-Identifier: Apache-2.0
/** Stable ids for library shelf names. */

import type { BookShelf } from '@ambrosio/schemas';

/** Stable id for a shelf name, used in test ids and tab values. */
export function shelfKey(shelf: BookShelf): string {
  return shelf
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// SPDX-License-Identifier: Apache-2.0
/** Converts a one-based inclusive line range of a document into the byte range the explainer reads. */

import type { HoverExplainRequest } from '@ambrosio/schemas';

const encoder = new TextEncoder();

export function byteRange(
  content: string,
  startLine: number,
  endLine: number,
): HoverExplainRequest['astNodeRange'] {
  const lines = content.split('\n');
  const before = lines.slice(0, Math.max(0, startLine - 1)).join('\n');
  const through = lines.slice(0, Math.max(0, endLine)).join('\n');
  const startByte = startLine <= 1 ? 0 : encoder.encode(before).length + 1;
  return { startByte, endByte: Math.max(startByte, encoder.encode(through).length) };
}

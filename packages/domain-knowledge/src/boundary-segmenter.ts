// SPDX-License-Identifier: Apache-2.0
// Splits a document into segments of at most a token budget along structural boundaries.

import { PAYLOAD_HASH_PREFIX, estimateTokens, sha256Hex } from '@ambrosio/kernel';

import type { Segment } from './segment';

export type SegmentV2 = Segment & {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly tokens: number;
};

export type BoundaryDocument = {
  readonly text: string;
  readonly kind: 'prose' | 'code';
  readonly codeBlocks?: readonly { readonly start: number; readonly end: number }[];
};

export const DEFAULT_SEGMENT_MAX_TOKENS = 1200;

const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*$/;
const TURN_LINE =
  /^(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s|(?:\*\*)?[A-Za-z][A-Za-z0-9 _.'-]{0,40}(?:\*\*)?:(?:\*\*)?\s+\S)/;
const FENCE = /^ {0,3}(?:`{3,}|~{3,})/;

type Line = { readonly offset: number; readonly text: string };

function scanLines(text: string): readonly Line[] {
  const lines: Line[] = [];
  let offset = 0;
  for (const part of text.split('\n')) {
    lines.push({ offset, text: part });
    offset += part.length + 1;
  }
  return lines;
}

function structuralOffsets(text: string): { headings: number[]; turns: number[] } {
  const headings: number[] = [];
  const turns: number[] = [];
  let inFence = false;
  for (const line of scanLines(text)) {
    if (FENCE.test(line.text)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    if (HEADING.test(line.text)) {
      headings.push(line.offset);
    } else if (TURN_LINE.test(line.text)) {
      turns.push(line.offset);
    }
  }
  return { headings, turns };
}

function blankLineOffsets(text: string): number[] {
  const offsets: number[] = [];
  const pattern = /\n[ \t]*\n\s*/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    offsets.push(m.index + m[0].length);
  }
  return offsets;
}

function sentenceOffsets(text: string): number[] {
  const offsets: number[] = [];
  const pattern = /[.!?]["')\]]?\s+/g;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    offsets.push(m.index + m[0].length);
  }
  return offsets;
}

type Splitter = { readonly candidates: readonly (readonly number[])[]; readonly hardCut: boolean };

function cutPoint(
  text: string,
  start: number,
  end: number,
  max: number,
  splitter: Splitter,
): number | null {
  for (const level of splitter.candidates) {
    const inside = level.filter((o) => o > start && o < end);
    if (inside.length === 0) {
      continue;
    }
    const fitting = inside.filter((o) => estimateTokens(text.slice(start, o)) <= max);
    const fit = fitting[fitting.length - 1];
    if (fit !== undefined) {
      return fit;
    }
    if (!splitter.hardCut) {
      return inside[0] ?? null;
    }
  }
  if (!splitter.hardCut) {
    return null;
  }
  let cut = Math.min(end - 1, start + max * 4);
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return cut > start ? cut : null;
}

function splitRange(
  text: string,
  start: number,
  end: number,
  max: number,
  splitter: Splitter,
  out: [number, number][],
): void {
  let from = start;
  while (estimateTokens(text.slice(from, end)) > max) {
    const cut = cutPoint(text, from, end, max, splitter);
    if (cut === null) {
      break;
    }
    out.push([from, cut]);
    from = cut;
  }
  out.push([from, end]);
}

function toSegment(text: string, start: number, end: number): SegmentV2 {
  const slice = text.slice(start, end);
  const startLine = 1 + (text.slice(0, start).match(/\n/g)?.length ?? 0);
  const trimmed = slice.replace(/\n+$/, '');
  const endLine = startLine + (trimmed.match(/\n/g)?.length ?? 0);
  const path: { level: number; title: string }[] = [];
  let inFence = false;
  for (const line of scanLines(text)) {
    if (line.offset > start) {
      break;
    }
    if (FENCE.test(line.text)) {
      inFence = !inFence;
      continue;
    }
    const heading = inFence ? null : HEADING.exec(line.text);
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      const level = heading[1].length;
      while ((path[path.length - 1]?.level ?? 0) >= level) {
        path.pop();
      }
      path.push({ level, title: heading[2] });
    }
  }
  return {
    headingPath: path.map((p) => p.title),
    level: path[path.length - 1]?.level ?? 0,
    startLine,
    endLine,
    text: slice,
    hash: `${PAYLOAD_HASH_PREFIX}${sha256Hex(slice)}`,
    startOffset: start,
    endOffset: end,
    tokens: estimateTokens(slice),
  };
}

/**
 * Prose is first cut at every heading, speaker and time-code line; any piece over budget is then
 * cut at the last fitting blank line, else sentence end, else a hard cut. Code is cut only at the supplied top-level symbol starts, so a
 * symbol is never split even when it alone exceeds the budget. Offsets always refer to the input.
 */
export function segmentBoundaries(
  doc: BoundaryDocument,
  opts: { readonly maxTokens?: number } = {},
): readonly SegmentV2[] {
  const max = opts.maxTokens ?? DEFAULT_SEGMENT_MAX_TOKENS;
  const { text } = doc;
  if (text.trim().length === 0) {
    return [];
  }
  const ranges: [number, number][] = [];
  if (doc.kind === 'code') {
    const starts = [...new Set((doc.codeBlocks ?? []).map((b) => b.start))].sort((a, b) => a - b);
    splitRange(text, 0, text.length, max, { candidates: [starts], hardCut: false }, ranges);
  } else {
    const { headings, turns } = structuralOffsets(text);
    const structural = [...new Set([...headings, ...turns])]
      .filter((o) => o > 0 && o < text.length)
      .sort((a, b) => a - b);
    const bounds = [0, ...structural, text.length];
    const splitter: Splitter = {
      candidates: [blankLineOffsets(text), sentenceOffsets(text)],
      hardCut: true,
    };
    for (let i = 0; i + 1 < bounds.length; i += 1) {
      splitRange(text, bounds[i] ?? 0, bounds[i + 1] ?? text.length, max, splitter, ranges);
    }
  }
  return ranges.map(([start, end]) => toSegment(text, start, end));
}

// SPDX-License-Identifier: Apache-2.0
// Deterministic Markdown segmentation without external parsers.

import { assertNever, PAYLOAD_HASH_PREFIX, sha256Hex } from '@ambrosio/kernel';

export const SEGMENT_STRATEGIES = ['headings', 'speakers', 'time'] as const;
export type SegmentStrategy = (typeof SEGMENT_STRATEGIES)[number];

/** Default chosen: transcript time-window length in seconds. */
export const TIME_WINDOW_SECONDS = 300 as const;

export type Segment = {
  readonly headingPath: readonly string[];
  readonly level: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly hash: string;
};

export type SegmentFrontMatter = {
  readonly raw: string;
  readonly body: string;
};

export type SegmentDiff = {
  readonly added: readonly Segment[];
  readonly changed: readonly Segment[];
  readonly removed: readonly Segment[];
};

function segmentHash(text: string): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex(text)}`;
}

type SplitFrontMatter = SegmentFrontMatter & {
  /** Number of source lines consumed by the front matter, including both delimiters. */
  readonly lineOffset: number;
};

function normalizeLineEndings(markdown: string): string {
  return markdown.replace(/\r\n?/g, '\n');
}

function splitFrontMatter(markdown: string): SplitFrontMatter {
  const lines = normalizeLineEndings(markdown).split('\n');
  if (lines[0]?.trimEnd() !== '---') {
    return { raw: '', body: lines.join('\n'), lineOffset: 0 };
  }
  const closing = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (closing === -1) {
    return { raw: '', body: lines.join('\n'), lineOffset: 0 };
  }
  return {
    raw: lines.slice(1, closing).join('\n'),
    body: lines.slice(closing + 1).join('\n'),
    lineOffset: closing + 1,
  };
}

type FenceState = {
  readonly inFence: boolean;
  readonly fenceMarker: string | null;
};

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function fenceToggle(line: string, state: FenceState): FenceState {
  const match = line.match(FENCE_LINE);
  if (!match) {
    return state;
  }
  const marker = match[1] ?? '';
  const rest = match[2] ?? '';
  if (!state.inFence) {
    if (marker.startsWith('`') && rest.includes('`')) {
      return state;
    }
    return { inFence: true, fenceMarker: marker };
  }
  const opener = state.fenceMarker;
  if (
    opener !== null &&
    marker[0] === opener[0] &&
    marker.length >= opener.length &&
    rest.trim().length === 0
  ) {
    return { inFence: false, fenceMarker: null };
  }
  return state;
}

function parseHeading(line: string): { level: number; title: string } | null {
  const match = line.match(/^(#{1,6})\s+(.+?)\s*$/);
  if (!match) {
    return null;
  }
  return { level: match[1]?.length ?? 0, title: (match[2] ?? '').trim() };
}

function segmentByHeadings(body: string): readonly Segment[] {
  const lines = body.split('\n');
  const segments: Segment[] = [];
  let fence: FenceState = { inFence: false, fenceMarker: null };
  const headingStack: { level: number; title: string }[] = [];
  let currentStart = 1;
  let currentLines: string[] = [];
  let currentPath: readonly string[] = [];
  let currentLevel = 0;
  let hasHeading = false;

  function flush(endLine: number): void {
    const text = currentLines.join('\n').trimEnd();
    if (text.length === 0 && !hasHeading) {
      return;
    }
    if (text.length === 0) {
      return;
    }
    segments.push({
      headingPath: currentPath,
      level: currentLevel,
      startLine: currentStart,
      endLine: endLine,
      text,
      hash: segmentHash(text),
    });
  }

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index] ?? '';
    fence = fenceToggle(line, fence);
    if (!fence.inFence) {
      const heading = parseHeading(line);
      if (heading !== null) {
        flush(lineNumber - 1);
        while (headingStack.length > 0) {
          const top = headingStack[headingStack.length - 1];
          if (top !== undefined && top.level >= heading.level) {
            headingStack.pop();
          } else {
            break;
          }
        }
        headingStack.push(heading);
        currentPath = headingStack.map((entry) => entry.title);
        currentLevel = heading.level;
        currentStart = lineNumber;
        currentLines = [line];
        hasHeading = true;
        continue;
      }
    }
    if (currentLines.length === 0 && segments.length === 0 && !hasHeading) {
      currentStart = lineNumber;
    }
    currentLines.push(line);
  }

  flush(lines.length);
  if (!hasHeading && segments.length === 0 && body.trim().length > 0) {
    const text = body.trimEnd();
    segments.push({
      headingPath: [],
      level: 0,
      startLine: 1,
      endLine: lines.length,
      text,
      hash: segmentHash(text),
    });
  }
  return segments;
}

const SPEAKER_LINE =
  /^(?:\[(?:\d{2}:){2}\d{2}\]\s*)?(?:\*\*(.+?):\*\*\s*|\*\*(.+?)\*\*:\s*|([A-Za-z][A-Za-z0-9 _-]{0,40}):\s)/;

function speakerFromMatch(match: RegExpMatchArray): string {
  return (match[1] ?? match[2] ?? match[3] ?? 'unknown').trim();
}

function segmentBySpeakers(body: string): readonly Segment[] {
  const lines = body.split('\n');
  const segments: Segment[] = [];
  let startLine = 0;
  let buffer: string[] = [];
  let speaker = 'unknown';

  function flush(endLine: number): void {
    const text = buffer.join('\n').trim();
    if (text.length === 0) {
      return;
    }
    segments.push({
      headingPath: [speaker],
      level: 1,
      startLine: startLine === 0 ? 1 : startLine,
      endLine: endLine,
      text,
      hash: segmentHash(text),
    });
    buffer = [];
  }

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index] ?? '';
    const match = line.match(SPEAKER_LINE);
    if (match !== null && buffer.length > 0) {
      flush(lineNumber - 1);
      startLine = lineNumber;
      speaker = speakerFromMatch(match);
      buffer = [line];
      continue;
    }
    if (match !== null && buffer.length === 0) {
      startLine = lineNumber;
      speaker = speakerFromMatch(match);
      buffer = [line];
      continue;
    }
    if (buffer.length === 0) {
      startLine = lineNumber;
    }
    buffer.push(line);
  }
  flush(lines.length);
  return segments;
}

const TIME_STAMP = /^(?:\[(\d{2}:\d{2}:\d{2})\]|(\d{2}:\d{2}:\d{2}))(?=\s|$)/;

function parseTimestampSeconds(value: string): number {
  const parts = value.split(':').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 3 || parts.some((part) => Number.isNaN(part))) {
    return 0;
  }
  const hours = parts[0] ?? 0;
  const minutes = parts[1] ?? 0;
  const seconds = parts[2] ?? 0;
  return hours * 3600 + minutes * 60 + seconds;
}

function segmentByTime(body: string, windowSeconds: number): readonly Segment[] {
  const lines = body.split('\n');
  const segments: Segment[] = [];
  let windowIndex = 0;
  let startLine = 1;
  let buffer: string[] = [];

  function flush(endLine: number, index: number): void {
    const text = buffer.join('\n').trim();
    if (text.length === 0) {
      return;
    }
    segments.push({
      headingPath: [`window-${index}`],
      level: 1,
      startLine,
      endLine: endLine,
      text,
      hash: segmentHash(text),
    });
    buffer = [];
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineNumber = lineIndex + 1;
    const line = lines[lineIndex] ?? '';
    const match = line.match(TIME_STAMP);
    let seconds = windowIndex * windowSeconds;
    if (match !== null) {
      const stamp = match[1] ?? match[2] ?? '00:00:00';
      seconds = parseTimestampSeconds(stamp);
    }
    const nextWindow = Math.floor(seconds / windowSeconds);
    if (buffer.length > 0 && nextWindow !== windowIndex) {
      flush(lineNumber - 1, windowIndex);
      windowIndex = nextWindow;
      startLine = lineNumber;
    }
    if (buffer.length === 0) {
      startLine = lineNumber;
      windowIndex = nextWindow;
    }
    buffer.push(line);
  }
  flush(lines.length, windowIndex);
  return segments;
}

export function extractFrontMatter(markdown: string): SegmentFrontMatter {
  const { raw, body } = splitFrontMatter(markdown);
  return { raw, body };
}

function shiftLines(segments: readonly Segment[], offset: number): readonly Segment[] {
  if (offset === 0) {
    return segments;
  }
  return segments.map((segment) => ({
    ...segment,
    startLine: segment.startLine + offset,
    endLine: segment.endLine + offset,
  }));
}

function segmentBody(
  body: string,
  strategy: SegmentStrategy,
  options?: { readonly windowSeconds?: number },
): readonly Segment[] {
  switch (strategy) {
    case 'headings':
      return segmentByHeadings(body);
    case 'speakers':
      return segmentBySpeakers(body);
    case 'time':
      return segmentByTime(body, options?.windowSeconds ?? TIME_WINDOW_SECONDS);
    default:
      return assertNever(strategy);
  }
}

/**
 * Segments Markdown using headings, speaker turns, or fixed time windows. Line numbers count
 * from the first line of the source, front matter included.
 */
export function segmentMarkdown(
  markdown: string,
  strategy: SegmentStrategy = 'headings',
  options?: { readonly windowSeconds?: number },
): readonly Segment[] {
  if (markdown.trim().length === 0) {
    return [];
  }
  const { body, lineOffset } = splitFrontMatter(markdown);
  if (body.trim().length === 0) {
    return [];
  }
  return shiftLines(segmentBody(body, strategy, options), lineOffset);
}

function segmentKey(segment: Segment): string {
  return segment.headingPath.join('\u0000');
}

function segmentsGroupedByPath(segments: readonly Segment[]): Map<string, Segment[]> {
  const grouped = new Map<string, Segment[]>();
  for (const segment of segments) {
    const key = segmentKey(segment);
    const list = grouped.get(key);
    if (list === undefined) {
      grouped.set(key, [segment]);
    } else {
      list.push(segment);
    }
  }
  return grouped;
}

/** Reports added, changed, and removed segments between two segmentation runs. */
export function diffSegments(previous: readonly Segment[], next: readonly Segment[]): SegmentDiff {
  const previousByPath = segmentsGroupedByPath(previous);
  const nextByPath = segmentsGroupedByPath(next);

  const pathKeys = new Set<string>([...previousByPath.keys(), ...nextByPath.keys()]);

  const added: Segment[] = [];
  const changed: Segment[] = [];
  const removed: Segment[] = [];

  for (const path of pathKeys) {
    const priorList = previousByPath.get(path) ?? [];
    const nextList = nextByPath.get(path) ?? [];
    const pairCount = Math.max(priorList.length, nextList.length);
    for (let index = 0; index < pairCount; index += 1) {
      const prior = priorList[index];
      const segment = nextList[index];
      if (prior === undefined) {
        if (segment !== undefined) {
          added.push(segment);
        }
        continue;
      }
      if (segment === undefined) {
        removed.push(prior);
        continue;
      }
      if (prior.hash !== segment.hash) {
        changed.push(segment);
      }
    }
  }

  return { added, changed, removed };
}

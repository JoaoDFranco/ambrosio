// SPDX-License-Identifier: Apache-2.0
// Fail-closed check that converting a source to Markdown did not drop its structure.

import { appError, err, normaliseWhitespace, ok, type Result } from '@ambrosio/kernel';

export type StructureCounts = {
  readonly headings: number;
  readonly speakers: number;
  readonly timecodes: number;
  readonly normalizedLength: number;
};

export const MAX_STRUCTURE_LOSS = 0.1;
export const MAX_LENGTH_LOSS = 0.2;

const MARKDOWN_HEADING = /^ {0,3}#{1,6}\s+\S/;
const HTML_HEADING = /<h[1-6][\s>]/gi;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-{3,})\s*$/;
const SPEAKER =
  /^\s*(?:\[[^\]]*\]\s*)?(?:\*\*)?[A-Za-z][A-Za-z0-9 _.'-]{0,40}(?:\*\*)?:(?:\*\*)?\s+\S/;
const VOICE_TAG = /<v[ .][^>]+>/gi;
const TIMECODE = /\b\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?\b/g;

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function stripFrontMatter(text: string): string {
  const match = /^---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  return match === null ? text : text.slice(match[0].length);
}

/** Counts headings, speaker turns and time codes, plus the whitespace-normalised text length. */
export function structureCounts(text: string, kind: 'raw' | 'markdown'): StructureCounts {
  const lines = stripFrontMatter(text.replace(/\r\n?/g, '\n')).split('\n');
  let headings = 0;
  let speakers = 0;
  lines.forEach((line, index) => {
    if (MARKDOWN_HEADING.test(line)) {
      headings += 1;
    } else if (
      SETEXT_UNDERLINE.test(line) &&
      index > 0 &&
      (lines[index - 1] ?? '').trim().length > 0 &&
      !MARKDOWN_HEADING.test(lines[index - 1] ?? '')
    ) {
      headings += 1;
    }
    if (SPEAKER.test(line) && !MARKDOWN_HEADING.test(line)) {
      speakers += 1;
    }
  });
  if (kind === 'raw') {
    headings += countMatches(text, HTML_HEADING);
    speakers += countMatches(text, VOICE_TAG);
  }
  const plain = (kind === 'raw' ? text.replace(/<[^>]+>/g, ' ') : text)
    .replace(/^ {0,3}#{1,6}\s+/gm, '')
    .replace(/[*_`|>]/g, '');
  return {
    headings,
    speakers,
    timecodes: countMatches(text, TIMECODE),
    normalizedLength: normaliseWhitespace(plain).length,
  };
}

function lostShare(raw: number, converted: number): number {
  return raw > 0 && converted < raw ? (raw - converted) / raw : 0;
}

/**
 * Fails with `source.conversion_failed` when more than 10% of the headings, speaker turns or time
 * codes, or more than 20% of the text length, disappeared. Counts of zero in the raw text are not
 * checked.
 */
export function checkConversion(raw: string, converted: string): Result<void> {
  const before = structureCounts(raw, 'raw');
  const after = structureCounts(converted, 'markdown');
  const lost = {
    headings: lostShare(before.headings, after.headings),
    speakers: lostShare(before.speakers, after.speakers),
    timecodes: lostShare(before.timecodes, after.timecodes),
    length: lostShare(before.normalizedLength, after.normalizedLength),
  };
  if (
    lost.headings > MAX_STRUCTURE_LOSS ||
    lost.speakers > MAX_STRUCTURE_LOSS ||
    lost.timecodes > MAX_STRUCTURE_LOSS ||
    lost.length > MAX_LENGTH_LOSS
  ) {
    return err(
      appError('precondition_failed', 'conversion lost too much of the source structure', {
        code: 'source.conversion_failed',
        lost,
      }),
    );
  }
  return ok(undefined);
}

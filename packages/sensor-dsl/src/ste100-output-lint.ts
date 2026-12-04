// SPDX-License-Identifier: Apache-2.0
// Terse-output lint for ASD-STE100 style: sentence caps, filler preambles and factual-claim citations.

export type Ste100SentenceKind = 'procedural' | 'descriptive';
export type Ste100OutputKind = 'agent_turn' | 'debate_turn' | 'spec_section' | 'notification';

export const STE100_LIMITS = {
  proceduralWords: 22,
  descriptiveWords: 28,
  debateTurnWords: 90,
} as const;

/** Case-insensitive openers that add no information; each is anchored at the start of a paragraph. */
export const FILLER_PREAMBLES: readonly RegExp[] = Object.freeze([
  /^certainly(?![a-z])/i,
  /^of course(?![a-z])/i,
  /^great question(?![a-z])/i,
  /^here is an overview(?![a-z])/i,
  /^i['\u2019]d be happy to(?![a-z])/i,
  /^absolutely(?![a-z])/i,
  /^sure,/i,
  /^as an ai(?![a-z])/i,
]);

export const IMPERATIVE_VERBS: ReadonlySet<string> = new Set([
  'run',
  'add',
  'open',
  'set',
  'check',
  'remove',
  'use',
  'create',
  'update',
  'verify',
  'stop',
  'start',
  'select',
  'copy',
  'move',
  'review',
]);

export type Ste100Violation =
  | { readonly kind: 'filler_preamble'; readonly match: string }
  | {
      readonly kind: 'sentence_too_long';
      readonly sentenceIndex: number;
      readonly words: number;
      readonly limit: number;
      readonly sentenceKind: Ste100SentenceKind;
    }
  | { readonly kind: 'turn_too_long'; readonly words: number; readonly limit: number }
  | { readonly kind: 'missing_citation'; readonly sentenceIndex: number }
  | { readonly kind: 'passive_voice'; readonly sentenceIndex: number };

export interface Ste100LintInput {
  readonly text: string;
  readonly outputKind: Ste100OutputKind;
  readonly personaSkin?: { readonly id: string };
}

export interface Ste100LintResult {
  readonly passed: boolean;
  readonly violations: readonly Ste100Violation[];
  readonly wordCount: number;
}

const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;
const REF_MARKER = /\[REF_\d+\]/g;
const CITE_MARKER = /\[cite:[^\]]*\]/g;
const UNIT_REF = /(?<![\w@])[a-z0-9][a-z0-9._-]*@r[1-9][0-9]*(?![\w@])/g;
const PATH_LINE = /(?<![\w/.-])[\w./-]+\.[A-Za-z0-9]+:\d+(?![\w])/g;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

const HAS_DIGIT = /\d/;
const HAS_PATH = /(?<![A-Za-z])(?!and\/or\b|either\/or\b)[\w.~-]+\/[\w./-]+|\.tsx?\b/;
const HAS_QUOTED_IDENTIFIER = /"[^"\s][^"]*"|(?<![A-Za-z])'[A-Za-z_][\w.-]*'/;
const PAST_TENSE_CLAIM = /\b(?:was|were)\s+(?:\w+(?:ed|en)|built|run|made|sent|found|set|shown|put)\b/i;
const PASSIVE_VOICE = /\b(?:is|are|was|were|been)\s+\w+(?:ed|en)\b/i;

function removeCode(text: string): string {
  return text.replace(FENCED_CODE, '\n').replace(INLINE_CODE, ' ');
}

function removeCitationMarkers(text: string): string {
  return text
    .replace(REF_MARKER, ' ')
    .replace(CITE_MARKER, ' ')
    .replace(PATH_LINE, ' ')
    .replace(UNIT_REF, ' ');
}

function hasCitation(sentence: string): boolean {
  return (
    new RegExp(REF_MARKER.source).test(sentence) ||
    new RegExp(CITE_MARKER.source).test(sentence) ||
    new RegExp(UNIT_REF.source).test(sentence) ||
    new RegExp(PATH_LINE.source).test(sentence)
  );
}

function stripListMarker(sentence: string): string {
  return sentence.replace(LIST_MARKER, '');
}

function countWordsIn(text: string): number {
  let count = 0;
  for (const token of text.split(/\s+/)) {
    if (token.length > 0 && ALPHANUMERIC.test(token)) {
      count += 1;
    }
  }
  return count;
}

/** Splits prose into sentences on terminal punctuation and line breaks; list markers stay attached. */
export function splitSentences(text: string): readonly string[] {
  const sentences: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const markerMatch = LIST_MARKER.exec(rawLine);
    const marker = markerMatch === null ? '' : markerMatch[0].trimStart();
    const body = (markerMatch === null ? rawLine : rawLine.slice(markerMatch[0].length)).trim();
    if (body.length === 0) {
      continue;
    }
    const pieces = body.split(/(?<=[.!?])\s+/).filter((piece) => piece.trim().length > 0);
    pieces.forEach((piece, index) => {
      sentences.push(index === 0 ? `${marker}${piece.trim()}` : piece.trim());
    });
  }
  return Object.freeze(sentences);
}

/** A sentence that opens with a base-form imperative verb, optionally after a list marker, is procedural. */
export function classifySentence(sentence: string): Ste100SentenceKind {
  const body = stripListMarker(sentence).trimStart();
  const firstWord = /^[A-Za-z]+/.exec(body)?.[0]?.toLowerCase();
  if (firstWord !== undefined && IMPERATIVE_VERBS.has(firstWord)) {
    return 'procedural';
  }
  return 'descriptive';
}

function isFactualClaim(sentence: string): boolean {
  const body = removeCitationMarkers(stripListMarker(sentence));
  return (
    HAS_DIGIT.test(body) ||
    HAS_PATH.test(body) ||
    HAS_QUOTED_IDENTIFIER.test(body) ||
    PAST_TENSE_CLAIM.test(body)
  );
}

function findFillerPreambles(prose: string): readonly Ste100Violation[] {
  const found: Ste100Violation[] = [];
  for (const paragraph of prose.split(/\n\s*\n/)) {
    const start = paragraph.trimStart();
    for (const pattern of FILLER_PREAMBLES) {
      const match = pattern.exec(start);
      if (match !== null) {
        found.push({ kind: 'filler_preamble', match: match[0] });
        break;
      }
    }
  }
  return found;
}

/**
 * Lints an agent output. The result depends on the text and output kind only, so a persona skin
 * never changes a limit. Passive voice is advisory and never fails a turn.
 */
export function ste100OutputLint(input: Ste100LintInput): Ste100LintResult {
  const prose = removeCode(input.text);
  const violations: Ste100Violation[] = [...findFillerPreambles(prose)];
  const sentences = splitSentences(prose);
  let wordCount = 0;

  sentences.forEach((sentence, sentenceIndex) => {
    const words = countWordsIn(stripListMarker(removeCitationMarkers(sentence)));
    wordCount += words;
    const sentenceKind = classifySentence(sentence);
    const limit =
      sentenceKind === 'procedural'
        ? STE100_LIMITS.proceduralWords
        : STE100_LIMITS.descriptiveWords;
    if (words > limit) {
      violations.push({ kind: 'sentence_too_long', sentenceIndex, words, limit, sentenceKind });
    }
    if (isFactualClaim(sentence) && !hasCitation(sentence)) {
      violations.push({ kind: 'missing_citation', sentenceIndex });
    }
    if (PASSIVE_VOICE.test(stripListMarker(sentence))) {
      violations.push({ kind: 'passive_voice', sentenceIndex });
    }
  });

  if (input.outputKind === 'debate_turn' && wordCount > STE100_LIMITS.debateTurnWords) {
    violations.push({
      kind: 'turn_too_long',
      words: wordCount,
      limit: STE100_LIMITS.debateTurnWords,
    });
  }

  const passed = violations.every((violation) => violation.kind === 'passive_voice');
  return Object.freeze({
    passed,
    violations: Object.freeze(violations),
    wordCount,
  });
}

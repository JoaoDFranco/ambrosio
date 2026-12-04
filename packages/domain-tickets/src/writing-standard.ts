// SPDX-License-Identifier: Apache-2.0
// Ticket writing-standard lint: headings, placeholders and sentence length.

import type { TicketSpec } from '@ambrosio/schemas';

import type { ResolvedFlavour } from './extend';
import { sectionKey } from './flavour';

export const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\bTBD\b/i,
  /\bTODO\b/i,
  /\blorem\b/i,
  /\.\.\./,
  /<placeholder>/i,
  /\?\?\?/,
];

/** Default chosen: maximum words per sentence before a style warning. */
export const MAX_SENTENCE_WORDS = 40;

export type WritingStandardIssue = {
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly path: string;
};

export type WritingStandardReport = {
  readonly results: readonly WritingStandardIssue[];
  readonly passed: boolean;
};

/** Deterministic writing-standard checks for preview-time lint. */
export function checkWritingStandard(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
): WritingStandardReport {
  const results: WritingStandardIssue[] = [];
  results.push(...checkSectionHeadingsAndOrder(spec, resolvedFlavour));
  results.push(...checkEmptyOptionalSections(spec, resolvedFlavour));
  results.push(...checkPlaceholdersInSections(spec));
  results.push(...checkSentenceLength(spec));
  const passed = results.every((issue) => issue.severity !== 'error');
  return { results, passed };
}

function checkSectionHeadingsAndOrder(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
): WritingStandardIssue[] {
  const issues: WritingStandardIssue[] = [];
  const flavourOrder = resolvedFlavour.spec.sections.map((section) => sectionKey(section));
  const flavourOrderForSequence = flavourOrder.filter((key) => key !== 'featureFlagPlan');
  const presentKeys = Object.keys(spec.sections);
  for (const key of presentKeys) {
    if (!flavourOrder.includes(key)) {
      issues.push({
        severity: 'error',
        message: `section ${key} is not declared in the flavour`,
        path: `sections.${key}`,
      });
    }
  }
  const expectedOrder = flavourOrderForSequence.filter((key) => key in spec.sections);
  const actualOrder = presentKeys.filter((key) => flavourOrderForSequence.includes(key));
  if (actualOrder.join('|') !== expectedOrder.join('|')) {
    for (const key of actualOrder) {
      issues.push({
        severity: 'error',
        message: `section ${key} is out of flavour order`,
        path: `sections.${key}`,
      });
    }
  }
  for (const section of resolvedFlavour.spec.sections) {
    if (!('key' in section)) {
      continue;
    }
    const key = section.key;
    if (!(key in spec.sections)) {
      continue;
    }
    const value = readSectionValue(spec, key);
    if (value !== undefined && hasSectionHeadingMismatch(value, section.heading)) {
      issues.push({
        severity: 'error',
        message: `section ${key} must use heading ${section.heading}`,
        path: `sections.${key}`,
      });
    }
  }
  return issues;
}

function checkEmptyOptionalSections(
  spec: TicketSpec,
  resolvedFlavour: ResolvedFlavour,
): WritingStandardIssue[] {
  const issues: WritingStandardIssue[] = [];
  for (const section of resolvedFlavour.spec.sections) {
    if (!('key' in section)) {
      continue;
    }
    if ('required' in section && section.required) {
      continue;
    }
    if (!('required' in section)) {
      continue;
    }
    const key = section.key;
    if (!(key in spec.sections)) {
      continue;
    }
    const value = readSectionValue(spec, key);
    if (isEmptyValue(value)) {
      issues.push({
        severity: 'error',
        message: `optional section ${key} must be omitted when empty`,
        path: `sections.${key}`,
      });
    }
  }
  return issues;
}

function checkPlaceholdersInSections(spec: TicketSpec): WritingStandardIssue[] {
  const issues: WritingStandardIssue[] = [];
  for (const [key, raw] of Object.entries(spec.sections)) {
    const texts = sectionTextLines(readRawSectionValue(raw));
    for (const text of texts) {
      for (const pattern of PLACEHOLDER_PATTERNS) {
        if (pattern.test(text)) {
          issues.push({
            severity: 'error',
            message: `section ${key} contains placeholder text`,
            path: `sections.${key}`,
          });
          break;
        }
      }
    }
  }
  return issues;
}

function checkSentenceLength(spec: TicketSpec): WritingStandardIssue[] {
  const issues: WritingStandardIssue[] = [];
  for (const [key, raw] of Object.entries(spec.sections)) {
    const texts = sectionTextLines(readRawSectionValue(raw));
    for (const text of texts) {
      const sentences = splitSentences(text);
      for (const sentence of sentences) {
        const words = sentence
          .trim()
          .split(/\s+/)
          .filter((part) => part.length > 0);
        if (words.length > MAX_SENTENCE_WORDS) {
          issues.push({
            severity: 'warning',
            message: `section ${key} has a sentence longer than ${String(MAX_SENTENCE_WORDS)} words`,
            path: `sections.${key}`,
          });
        }
      }
    }
  }
  return issues;
}

function readSectionValue(spec: TicketSpec, key: string): unknown {
  return readRawSectionValue(spec.sections[key]);
}

function readRawSectionValue(raw: unknown): unknown {
  if (hasImportedSectionValue(raw)) {
    return raw.value;
  }
  return raw;
}

function hasImportedSectionValue(raw: unknown): raw is { value: unknown } {
  return typeof raw === 'object' && raw !== null && 'value' in raw;
}

function sectionTextLines(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        lines.push(item);
      } else if (typeof item === 'object' && item !== null && 'text' in item) {
        const text = (item as { text: unknown }).text;
        if (typeof text === 'string') {
          lines.push(text);
        }
      }
    }
    return lines;
  }
  if (typeof value === 'object') {
    return [JSON.stringify(value)];
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return [String(value)];
  }
  return [];
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().length === 0;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return false;
}

function hasSectionHeadingMismatch(value: unknown, heading: string): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const firstLine = value.split('\n')[0]?.trim() ?? '';
  if (firstLine.length === 0) {
    return false;
  }
  const headingLine = firstLine.replace(/^#+\s*/, '').trim();
  return headingLine !== heading && firstLine.startsWith('#');
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

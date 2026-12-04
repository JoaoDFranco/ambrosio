// SPDX-License-Identifier: Apache-2.0
// Keyed knowledge-bag reference blocks for step prompts.

import { appError, assertNever, estimateTokens, err, ok, type Result } from '@ambrosio/kernel';
import type { KnowledgeReference, ReferencePointer } from '@ambrosio/schemas';

/** The rendered reference section with keys in input order and an estimated token count. */
export type ReferenceBlock = {
  readonly text: string;
  readonly keys: readonly string[];
  readonly tokens: number;
};

const LINE_BREAK_PATTERN = /[\r\n\u0085\u2028\u2029]/;

const BODY_LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;

const HEADER_LIKE_LINE = /^(\s*)\[(?=\s*(?:KU|REF)\b)/i;

function formatPointer(pointer: ReferencePointer): string {
  switch (pointer.kind) {
    case 'pr': {
      const merged = pointer.mergedSha !== undefined ? ` (merged ${pointer.mergedSha})` : '';
      return `pr ${pointer.ref}${merged}`;
    }
    case 'code': {
      const symbol = pointer.symbol !== undefined ? ` symbol=${pointer.symbol}` : '';
      return `code ${pointer.repo}:${pointer.path} @ ${pointer.sha}${symbol}`;
    }
    case 'ku':
      return `ku ${pointer.ref}`;
    case 'thread':
      return `thread ${pointer.ref}`;
    default:
      return assertNever(pointer);
  }
}

function referenceHeaderLine(ref: KnowledgeReference): string {
  if (ref.status === 'candidate') {
    return `[REF ${ref.key} | ${ref.kind} | ${ref.layer} | unconfirmed]`;
  }
  return `[REF ${ref.key} | ${ref.kind} | ${ref.layer}]`;
}

function neutraliseBody(body: string): string {
  return body
    .replace(BODY_LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => line.replace(HEADER_LIKE_LINE, '$1\\['))
    .join('\n');
}

/**
 * Renders the advisory reference section in input order. Candidate references are marked
 * unconfirmed, and body lines that look like `[KU` or `[REF` headers are escaped so they cannot
 * pose as extra blocks. Returns `validation_failed` for duplicate keys, stale or retired
 * references, and pointers whose text spans more than one line.
 */
export function renderReferenceBlock(refs: readonly KnowledgeReference[]): Result<ReferenceBlock> {
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref.key)) {
      return err(appError('validation_failed', 'duplicate reference keys'));
    }
    seen.add(ref.key);
    if (ref.status === 'stale' || ref.status === 'retired') {
      return err(appError('validation_failed', 'reference status cannot be rendered'));
    }
    if (ref.pointers.some((pointer) => LINE_BREAK_PATTERN.test(formatPointer(pointer)))) {
      return err(appError('validation_failed', 'reference pointers must be single lines'));
    }
  }

  const sections: string[] = ['References', 'These references are advisory, not rules.'];

  for (const ref of refs) {
    sections.push('');
    sections.push(referenceHeaderLine(ref));
    sections.push(neutraliseBody(ref.body));
    if (ref.pointers.length > 0) {
      sections.push('Pointers:');
      for (const pointer of ref.pointers) {
        sections.push(`- ${formatPointer(pointer)}`);
      }
    }
  }

  const text = sections.join('\n');
  const keys = refs.map((ref) => ref.key);
  return ok({ text, keys, tokens: estimateTokens(text) });
}

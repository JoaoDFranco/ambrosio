// SPDX-License-Identifier: Apache-2.0
// Typed JSON blocks extracted from agent final answers before any UI rendering.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import {
  EXPLAINER_SUBJECT_KINDS,
  Proposal,
  compileValidator,
  type Proposal as ProposalMessage,
} from '@ambrosio/schemas';

export type ExplainerSubjectKind = (typeof EXPLAINER_SUBJECT_KINDS)[number];

export type ExplainerSubject = {
  readonly kind: ExplainerSubjectKind;
  readonly ref: string;
};

export type AnswerFinalBlock = {
  readonly kind: 'answer';
  readonly markdown: string;
};

export type CitationsFinalBlock = {
  readonly kind: 'citations';
  readonly refs: readonly string[];
};

export type ExplainerRequestFinalBlock = {
  readonly kind: 'explainer_request';
  readonly subject: ExplainerSubject;
  readonly question: string;
};

export type ProposalsFinalBlock = {
  readonly kind: 'proposals';
  readonly items: readonly ProposalMessage[];
};

export type FinalBlock =
  AnswerFinalBlock | CitationsFinalBlock | ExplainerRequestFinalBlock | ProposalsFinalBlock;

export type { ProposalMessage as Proposal };

export const FINAL_BLOCK_FENCE = 'ambrosio-final-block' as const;

export const FINAL_BLOCK_MAX_BYTES = 256_000 as const;

export const FINAL_BLOCKS_MAX_COUNT = 32 as const;

const validateProposal = compileValidator(Proposal);

const HTML_TAG_PATTERN = /<\s*\/?\s*[a-zA-Z][^>]*>/;
const FORBIDDEN_TAG_PATTERN = /<\s*\/?\s*(script|iframe|style)\b/i;
const EVENT_HANDLER_PATTERN = /\son[a-zA-Z]+\s*=/;

export type FinalBlockValidationContext = {
  readonly manifestRefs: ReadonlySet<string>;
  readonly toolCallIds: ReadonlySet<string>;
};

function escapedFenceTag(): string {
  return FINAL_BLOCK_FENCE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fencePattern(): RegExp {
  const tag = escapedFenceTag();
  return new RegExp(`\`\`\`${tag}\\s*\\n([\\s\\S]*?)\\n\`\`\``, 'g');
}

function countOpeningFences(text: string): number {
  const tag = escapedFenceTag();
  const pattern = new RegExp(`\`\`\`${tag}\\s*\\n`, 'g');
  let count = 0;
  while (pattern.exec(text) !== null) {
    count += 1;
  }
  return count;
}

function schemaMismatch(message: string): Result<never> {
  return err(appError('schema_mismatch', message));
}

function validationFailed(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Result<never> {
  return err(appError('validation_failed', message, details));
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(record).every((key) => allowed.has(key));
}

function parseExplainerSubject(value: unknown): Result<ExplainerSubject> {
  if (!isRecord(value) || !hasOnlyKeys(value, ['kind', 'ref'])) {
    return schemaMismatch('Explainer subject is malformed.');
  }
  const kind = value['kind'];
  const ref = value['ref'];
  if (typeof ref !== 'string' || ref.length === 0) {
    return schemaMismatch('Explainer subject ref is required.');
  }
  if (typeof kind !== 'string' || !(EXPLAINER_SUBJECT_KINDS as readonly string[]).includes(kind)) {
    return schemaMismatch('Explainer subject kind is invalid.');
  }
  return ok({ kind: kind as ExplainerSubjectKind, ref });
}

function parseFinalBlock(value: unknown): Result<FinalBlock> {
  if (!isRecord(value)) {
    return schemaMismatch('Final block must be a JSON object.');
  }
  const kind = value['kind'];
  if (typeof kind !== 'string') {
    return schemaMismatch('Final block kind is required.');
  }

  switch (kind) {
    case 'answer': {
      if (!hasOnlyKeys(value, ['kind', 'markdown'])) {
        return schemaMismatch('Answer block has unexpected fields.');
      }
      const markdown = value['markdown'];
      if (typeof markdown !== 'string') {
        return schemaMismatch('Answer block markdown is required.');
      }
      return ok({ kind: 'answer', markdown });
    }
    case 'citations': {
      if (!hasOnlyKeys(value, ['kind', 'refs'])) {
        return schemaMismatch('Citations block has unexpected fields.');
      }
      const refs = value['refs'];
      if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== 'string')) {
        return schemaMismatch('Citations block refs must be string arrays.');
      }
      return ok({ kind: 'citations', refs });
    }
    case 'explainer_request': {
      if (!hasOnlyKeys(value, ['kind', 'subject', 'question'])) {
        return schemaMismatch('Explainer request block has unexpected fields.');
      }
      const subject = parseExplainerSubject(value['subject']);
      if (!subject.ok) {
        return subject;
      }
      const question = value['question'];
      if (typeof question !== 'string' || question.length === 0) {
        return schemaMismatch('Explainer request question is required.');
      }
      return ok({ kind: 'explainer_request', subject: subject.value, question });
    }
    case 'proposals': {
      if (!hasOnlyKeys(value, ['kind', 'items'])) {
        return schemaMismatch('Proposals block has unexpected fields.');
      }
      const items = value['items'];
      if (!Array.isArray(items) || items.length === 0) {
        return schemaMismatch('Proposals block requires at least one proposal.');
      }
      const parsedItems: ProposalMessage[] = [];
      for (const item of items) {
        const validated = validateProposal.validate(item);
        if (!validated.ok) {
          return schemaMismatch('Proposal item does not match the proposal schema.');
        }
        parsedItems.push(validated.value);
      }
      return ok({ kind: 'proposals', items: parsedItems });
    }
    default:
      return schemaMismatch('Final block kind is unknown.');
  }
}

function parseBlockJson(raw: string): Result<unknown> {
  try {
    return ok(JSON.parse(raw) as unknown);
  } catch {
    return schemaMismatch('Final block JSON is invalid.');
  }
}

function rejectUnsafeMarkdown(markdown: string): Result<void> {
  if (FORBIDDEN_TAG_PATTERN.test(markdown)) {
    return validationFailed('Answer markdown must not contain script, iframe or style elements.');
  }
  if (EVENT_HANDLER_PATTERN.test(markdown)) {
    return validationFailed('Answer markdown must not contain inline event handler attributes.');
  }
  if (HTML_TAG_PATTERN.test(markdown)) {
    return validationFailed('Answer markdown must not contain raw HTML elements.');
  }
  return ok(undefined);
}

function refIsKnown(ref: string, ctx: FinalBlockValidationContext): boolean {
  return ctx.manifestRefs.has(ref) || ctx.toolCallIds.has(ref);
}

/** Parses fenced final-block JSON from agent text; invalid or partial blocks never pass. */
export function parseFinalBlocks(text: string): Result<FinalBlock[]> {
  if (byteLength(text) > FINAL_BLOCK_MAX_BYTES) {
    return validationFailed('Final answer exceeds the maximum allowed size.');
  }

  const pattern = fencePattern();
  const blocks: FinalBlock[] = [];
  let answerCount = 0;
  let match: RegExpExecArray | null;

  pattern.lastIndex = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (blocks.length >= FINAL_BLOCKS_MAX_COUNT) {
      return validationFailed('Final answer contains too many typed blocks.');
    }

    const parsed = parseBlockJson(match[1] ?? '');
    if (!parsed.ok) {
      return parsed;
    }

    const validated = parseFinalBlock(parsed.value);
    if (!validated.ok) {
      return validated;
    }

    if (validated.value.kind === 'answer') {
      answerCount += 1;
      if (answerCount > 1) {
        return schemaMismatch('Final answer must contain at most one answer block.');
      }
    }

    blocks.push(validated.value);
  }

  if (countOpeningFences(text) !== blocks.length) {
    return schemaMismatch('Final answer contains an incomplete typed block fence.');
  }

  if (blocks.length === 0) {
    return schemaMismatch('Final answer must contain at least one typed block.');
  }

  return ok(blocks);
}

/** Ensures citations cover answers and proposals and every cited ref resolves in run context. */
export function validateFinalBlocks(
  blocks: readonly FinalBlock[],
  ctx: FinalBlockValidationContext,
): Result<readonly FinalBlock[]> {
  if (blocks.length > FINAL_BLOCKS_MAX_COUNT) {
    return validationFailed('Final answer contains too many typed blocks.');
  }

  let totalBytes = 0;
  let hasAnswer = false;
  let hasProposals = false;
  let hasCitations = false;
  const citedRefs: string[] = [];

  for (const block of blocks) {
    totalBytes += byteLength(JSON.stringify(block));
    switch (block.kind) {
      case 'answer': {
        hasAnswer = true;
        const safe = rejectUnsafeMarkdown(block.markdown);
        if (!safe.ok) {
          return safe;
        }
        break;
      }
      case 'citations':
        if (block.refs.length > 0) {
          hasCitations = true;
        }
        citedRefs.push(...block.refs);
        break;
      case 'explainer_request':
        break;
      case 'proposals':
        hasProposals = true;
        break;
      default:
        return assertNever(block);
    }
  }

  if (totalBytes > FINAL_BLOCK_MAX_BYTES) {
    return validationFailed('Final blocks exceed the maximum allowed size.');
  }

  if ((hasAnswer || hasProposals) && !hasCitations) {
    return validationFailed(
      'Answers and proposals require at least one citations block with refs.',
    );
  }

  const unknownRefs = citedRefs.filter((ref) => !refIsKnown(ref, ctx));
  if (unknownRefs.length > 0) {
    return validationFailed('One or more citation refs are not in the run manifest or tool log.', {
      unknownRefs,
    });
  }

  return ok(blocks);
}

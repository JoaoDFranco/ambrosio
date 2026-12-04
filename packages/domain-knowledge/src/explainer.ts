// SPDX-License-Identifier: Apache-2.0
// Typed explainer document validation and render routing (trusted blocks vs sandboxed free-form).

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  EXPLAINER_BLOCK_TYPES,
  ExplainerDocument,
  compileValidator,
  type ExplainerBlock,
  type ExplainerBlockType,
  type ExplainerDocument as ExplainerDocumentMessage,
} from '@ambrosio/schemas';

export { EXPLAINER_BLOCK_TYPES };
export type { ExplainerBlockType };

/** Default chosen: short paragraph limit for explainer bodies. */
export const MAX_PARAGRAPH_CHARS = 480 as const;

export type ExplainerCitationField = 'none' | 'cites' | 'answerCites' | 'self';

/**
 * Citation requirements aligned with the explainer document schema block shapes. Block types
 * mapped to 'none' have no citation field in the schema, so they cannot carry citations yet.
 */
export const EXPLAINER_CITATION_FIELDS: Readonly<
  Record<ExplainerBlockType, ExplainerCitationField>
> = {
  heading: 'none',
  paragraph: 'none',
  summary: 'cites',
  callout: 'none',
  list: 'none',
  table: 'none',
  code: 'self',
  diagram: 'cites',
  'data-flow': 'none',
  timeline: 'none',
  comparison: 'none',
  check: 'answerCites',
};

export type ExplainerRenderPlan =
  | { readonly renderer: 'trusted-blocks' }
  | { readonly renderer: 'sandboxed-frame'; readonly trust: 'less-trusted' };

export type ValidateExplainerOptions = {
  readonly knownRefs: ReadonlySet<string>;
  readonly freeformEnabled: boolean;
};

const validateExplainerSchema = compileValidator(ExplainerDocument);

const BLOCK_TYPE_SET: ReadonlySet<string> = new Set(EXPLAINER_BLOCK_TYPES);

const FORBIDDEN_BLOCK_MARKUP_KEYS = ['html', 'rawMarkup', 'raw-markup'] as const;

const HEX_SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

const MISSING_CITATION_MESSAGE = 'Explainer blocks require resolvable citations or source anchors.';

function schemaMismatch(message: string): Result<never, AppError> {
  return err(appError('schema_mismatch', message));
}

function validationFailed(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Result<never, AppError> {
  return err(appError('validation_failed', message, details));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExplainerBlockType(value: string): value is ExplainerBlockType {
  return BLOCK_TYPE_SET.has(value);
}

function rawBlockLacksCitationList(
  block: Readonly<Record<string, unknown>>,
  rule: ExplainerCitationField,
): boolean {
  if (rule !== 'cites' && rule !== 'answerCites') {
    return false;
  }
  const citations = block[rule];
  return !Array.isArray(citations) || citations.length === 0;
}

function validationFailedForRawBlocks(doc: unknown): Result<never, AppError> | null {
  if (!isRecord(doc) || !Array.isArray(doc.blocks)) {
    return null;
  }
  const unknownTypeIndices: number[] = [];
  const markupIndices: number[] = [];
  const missingCitationIndices: number[] = [];
  for (let index = 0; index < doc.blocks.length; index += 1) {
    const block: unknown = doc.blocks[index];
    if (!isRecord(block)) {
      continue;
    }
    const type = block.type;
    if (typeof type !== 'string' || !isExplainerBlockType(type)) {
      unknownTypeIndices.push(index);
    } else if (FORBIDDEN_BLOCK_MARKUP_KEYS.some((key) => key in block)) {
      markupIndices.push(index);
    } else if (rawBlockLacksCitationList(block, EXPLAINER_CITATION_FIELDS[type])) {
      missingCitationIndices.push(index);
    }
  }
  if (unknownTypeIndices.length > 0) {
    return validationFailed('Explainer block type is not supported.', {
      blockIndices: unknownTypeIndices,
    });
  }
  if (markupIndices.length > 0) {
    return validationFailed('Explainer blocks must not carry raw HTML or markup fields.', {
      blockIndices: markupIndices,
    });
  }
  if (missingCitationIndices.length > 0) {
    return validationFailed(MISSING_CITATION_MESSAGE, {
      blockIndices: missingCitationIndices,
    });
  }
  return null;
}

function citationStrings(block: ExplainerBlock): readonly string[] {
  switch (block.type) {
    case 'summary':
    case 'diagram':
      return block.cites;
    case 'check':
      return block.answerCites;
    case 'heading':
    case 'paragraph':
    case 'callout':
    case 'list':
    case 'table':
    case 'code':
    case 'data-flow':
    case 'timeline':
    case 'comparison':
      return [];
    default:
      return assertNever(block);
  }
}

function blockFailsCitationRules(block: ExplainerBlock): boolean {
  const rule = EXPLAINER_CITATION_FIELDS[block.type];
  switch (rule) {
    case 'none':
      return false;
    case 'cites':
      return citationStrings(block).length === 0;
    case 'answerCites':
      return block.type === 'check' ? block.answerCites.length === 0 : true;
    case 'self':
      if (block.type !== 'code') {
        return true;
      }
      if (block.path.length === 0 || !HEX_SHA_PATTERN.test(block.sha)) {
        return true;
      }
      return block.lines[1] < block.lines[0];
    default:
      return assertNever(rule);
  }
}

function validateBlocks(
  blocks: readonly ExplainerBlock[],
  knownRefs: ReadonlySet<string>,
): Result<readonly ExplainerBlock[], AppError> {
  const missingCitationIndices: number[] = [];
  const paragraphLengthIndices: number[] = [];

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block === undefined) {
      continue;
    }
    if (block.type === 'paragraph' && block.text.length > MAX_PARAGRAPH_CHARS) {
      paragraphLengthIndices.push(index);
    }
    if (blockFailsCitationRules(block)) {
      missingCitationIndices.push(index);
    }
  }

  if (paragraphLengthIndices.length > 0) {
    return validationFailed('Explainer paragraph exceeds the maximum length.', {
      blockIndices: paragraphLengthIndices,
    });
  }
  if (missingCitationIndices.length > 0) {
    return validationFailed(MISSING_CITATION_MESSAGE, {
      blockIndices: missingCitationIndices,
    });
  }

  const unresolvedRefs: string[] = [];
  for (const block of blocks) {
    for (const ref of citationStrings(block)) {
      if (!knownRefs.has(ref)) {
        unresolvedRefs.push(ref);
      }
    }
  }
  if (unresolvedRefs.length > 0) {
    return validationFailed('Explainer citations do not resolve to known references.', {
      unresolvedRefs,
    });
  }

  return ok(blocks);
}

/** Validates schema, citations, paragraph limits and free-form toggle before rendering. */
export function validateExplainer(
  doc: unknown,
  options: ValidateExplainerOptions,
): Result<ExplainerDocumentMessage, AppError> {
  const parsed = validateExplainerSchema.validate(doc);
  if (!parsed.ok) {
    const blockFailure = validationFailedForRawBlocks(doc);
    if (blockFailure !== null) {
      return blockFailure;
    }
    return schemaMismatch('Explainer document does not match the explainer schema.');
  }

  const document = parsed.value;

  if (document.freeform && !options.freeformEnabled) {
    return err(appError('toggle_off', 'Free-form explainers are disabled.'));
  }

  const blocksOk = validateBlocks(document.blocks, options.knownRefs);
  if (!blocksOk.ok) {
    return blocksOk;
  }

  return ok(document);
}

/** Chooses trusted block rendering or a sandboxed frame for accepted free-form HTML. */
export function resolveRenderPlan(doc: ExplainerDocumentMessage): ExplainerRenderPlan {
  if (doc.freeform) {
    return { renderer: 'sandboxed-frame', trust: 'less-trusted' };
  }
  return { renderer: 'trusted-blocks' };
}

/** Explainers become Book pages only after a recorded human review decision. */
export function canPromoteToBookPage(
  _explainer: ExplainerDocumentMessage,
  humanReviewRecorded: boolean,
): boolean {
  return humanReviewRecorded;
}

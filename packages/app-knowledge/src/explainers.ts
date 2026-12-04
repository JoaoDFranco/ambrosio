// SPDX-License-Identifier: Apache-2.0
// Explainer service: agent-drafted explainers stored as books, exported as one self-contained file.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  compileBookToMarkdown,
  type Block,
  type BookAst,
  type Chapter,
  type Inline,
} from '@ambrosio/book-compiler';
import {
  canPromoteToBookPage,
  resolveRenderPlan,
  validateExplainer,
  type ExplainerRenderPlan,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  assertNever,
  err,
  hashPayload,
  ok,
  sha256Hex,
  type Result,
} from '@ambrosio/kernel';
import type {
  Classification,
  ExplainerBlock,
  ExplainerDocument,
  ProposalV2,
} from '@ambrosio/schemas';

import { citedUnitKeys, type LibraryService } from './library';
import type { ExplainerPorts, ExplainerRequest } from './ports/claims';
import type { ProposalCandidate } from './validated-proposal-pipeline';

export const EXPLAINER_TAG = 'explainer:document';
export const EXPLAINER_FREEFORM_TAG = 'explainer:freeform';
const EXPLAINER_SLUG_PREFIX = 'explainer-';
const NETWORK_REFERENCE = /\/\//;

export type ExplainerServicePorts = ExplainerPorts & {
  readonly library: Pick<LibraryService, 'save' | 'get' | 'citedClassification'>;
};

function text(value: string): readonly Inline[] {
  return [{ kind: 'text', value }];
}

function paragraph(value: string): Block {
  return { kind: 'paragraph', children: text(value) };
}

function citationLine(cites: readonly string[]): Block {
  const children: Inline[] = [{ kind: 'text', value: 'Sources: ' }];
  cites.forEach((unitKey, index) => {
    if (index > 0) {
      children.push({ kind: 'text', value: ', ' });
    }
    children.push({ kind: 'cite', unitKey, revision: 0 });
  });
  return { kind: 'paragraph', children };
}

function toBlocks(block: ExplainerBlock): readonly Block[] {
  switch (block.type) {
    case 'heading':
      return [
        {
          kind: 'heading',
          depth: Math.min(6, block.level + 1) as 2 | 3 | 4 | 5 | 6,
          children: text(block.text),
        },
      ];
    case 'paragraph':
      return [paragraph(block.text)];
    case 'summary':
      return [
        { kind: 'callout', tone: 'note', title: 'Summary', children: [paragraph(block.text)] },
        citationLine(block.cites),
      ];
    case 'callout':
      return [{ kind: 'callout', tone: 'note', title: 'Note', children: [paragraph(block.text)] }];
    case 'list':
      return [{ kind: 'list', ordered: block.ordered, items: block.items.map(text) }];
    case 'table':
      return [
        {
          kind: 'table',
          header: block.headers.map(text),
          rows: block.rows.map((row) => row.map(text)),
        },
      ];
    case 'code':
      return [
        {
          kind: 'code_block',
          lang: null,
          value: `${block.repo}:${block.path}@${block.sha} lines ${block.lines[0]}-${block.lines[1]}`,
        },
      ];
    case 'diagram':
      return [
        { kind: 'code_block', lang: block.format, value: block.source },
        citationLine(block.cites),
      ];
    case 'data-flow':
      return [
        {
          kind: 'list',
          ordered: true,
          items: block.steps.map((step) => text(`${step.label}: ${step.detail}`)),
        },
      ];
    case 'timeline':
      return [
        {
          kind: 'list',
          ordered: false,
          items: block.events.map((event) => text(`${event.when}: ${event.label}`)),
        },
      ];
    case 'comparison':
      return [
        {
          kind: 'table',
          header: block.columns.map(text),
          rows: block.rows.map((row) => row.map(text)),
        },
      ];
    case 'check':
      return [
        {
          kind: 'quiz_card',
          prompt: block.question,
          answer: `Answer is supported by: ${block.answerCites.join(', ')}`,
          cardRef: null,
        },
      ];
    default:
      return assertNever(block);
  }
}

function toBook(document: ExplainerDocument, slug: string): BookAst {
  const chapters: Chapter[] = [
    {
      kind: 'chapter',
      title: document.subject.ref,
      children: document.blocks.flatMap(toBlocks),
    },
  ];
  if (document.freeform) {
    chapters.push({
      kind: 'chapter',
      title: 'Free-form document',
      children: [{ kind: 'code_block', lang: 'html', value: document.html }],
    });
  }
  return {
    kind: 'book',
    frontmatter: {
      slug,
      title: `Explainer: ${document.subject.ref}`,
      shelf: 'Architecture & Systems',
      collections: [],
      tags: document.freeform ? [EXPLAINER_TAG, EXPLAINER_FREEFORM_TAG] : [EXPLAINER_TAG],
      book_kind: 'explainer',
      current_rev: 0,
    },
    children: chapters,
  };
}

/** The routing decision only depends on whether the document is free-form. */
function routingDocument(id: string, freeform: boolean): ExplainerDocument {
  const subject = { kind: 'chat', ref: id } as const;
  return freeform
    ? { explainerId: id, subject, blocks: [], freeform: true, html: '' }
    : { explainerId: id, subject, blocks: [], freeform: false };
}

export class ExplainerService {
  private readonly deps: AppDeps;
  private readonly ports: ExplainerServicePorts;

  constructor(deps: AppDeps, ports: ExplainerServicePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async create(
    ctx: UseCaseContext,
    request: ExplainerRequest,
  ): Promise<Result<{ id: string; slug: string }>> {
    const freeformEnabled = this.deps.toggles.isOn('explainers.freeform');
    if (request.freeform && !freeformEnabled) {
      return err(appError('toggle_off', 'free-form explainers are off'));
    }
    const drafted = await this.ports.agent.draft(request);
    if (!drafted.ok) {
      return drafted;
    }
    const validated = validateExplainer(drafted.value, {
      knownRefs: new Set(request.knownRefs),
      freeformEnabled,
    });
    if (!validated.ok) {
      return validated.error.code === 'schema_mismatch'
        ? err(appError('validation_failed', validated.error.message, validated.error.details))
        : validated;
    }
    if (validated.value.freeform && !request.freeform) {
      return err(appError('validation_failed', 'the agent returned a free-form document unasked'));
    }
    const id = this.deps.ids.next();
    const slug = `${EXPLAINER_SLUG_PREFIX}${id}`;
    const saved = await this.ports.library.save(ctx, {
      slug,
      shelf: 'Architecture & Systems',
      collections: [],
      tags: validated.value.freeform ? [EXPLAINER_TAG, EXPLAINER_FREEFORM_TAG] : [EXPLAINER_TAG],
      bookKind: 'explainer',
      ast: toBook(validated.value, slug),
      expectedRev: 0,
    });
    if (!saved.ok) {
      return saved;
    }
    return ok({ id, slug });
  }

  async get(
    ctx: UseCaseContext,
    id: string,
  ): Promise<Result<{ ast: BookAst; renderPlan: ExplainerRenderPlan; freeform: boolean }>> {
    const book = await this.ports.library.get(ctx, `${EXPLAINER_SLUG_PREFIX}${id}`);
    if (!book.ok) {
      return book;
    }
    if (book.value.bookKind !== 'explainer' || !book.value.tags.includes(EXPLAINER_TAG)) {
      return err(appError('not_found', 'explainer not found'));
    }
    const freeform = book.value.tags.includes(EXPLAINER_FREEFORM_TAG);
    return ok({
      ast: book.value.ast,
      renderPlan: resolveRenderPlan(routingDocument(id, freeform)),
      freeform,
    });
  }

  async exportHtml(
    ctx: UseCaseContext,
    id: string,
  ): Promise<Result<{ html: string; sha256: string }>> {
    const explainer = await this.get(ctx, id);
    if (!explainer.ok) {
      return explainer;
    }
    const rendered = this.ports.renderer.render(explainer.value.ast, { csp: 'explainer' });
    if (!rendered.ok) {
      return rendered;
    }
    if (NETWORK_REFERENCE.test(rendered.value)) {
      return err(appError('invariant_violated', 'the exported explainer references the network'));
    }
    return ok({ html: rendered.value, sha256: sha256Hex(rendered.value) });
  }

  async promoteToBookPage(
    ctx: UseCaseContext,
    id: string,
  ): Promise<Result<{ proposalId: string }>> {
    const explainer = await this.get(ctx, id);
    if (!explainer.ok) {
      return explainer;
    }
    const reviewed = await this.deps.uow.read((tx) =>
      this.ports.reviews.humanReviewRecorded(tx, ctx.workspaceId, id),
    );
    if (!reviewed.ok) {
      return reviewed;
    }
    if (!canPromoteToBookPage(routingDocument(id, explainer.value.freeform), reviewed.value)) {
      return err(
        appError(
          'precondition_failed',
          'an explainer needs a recorded human review to be promoted',
        ),
      );
    }
    const classification = await this.ports.library.citedClassification(
      ctx,
      citedUnitKeys(explainer.value.ast),
    );
    if (!classification.ok) {
      return classification;
    }
    if (classification.value === 'restricted') {
      return err(
        appError(
          'precondition_failed',
          'an explainer that cites restricted knowledge cannot be promoted',
        ),
      );
    }
    const candidate = this.promotionCandidate(ctx, id, explainer.value.ast, classification.value);
    const submitted = await this.ports.pipeline.submit(ctx, candidate);
    if (!submitted.ok) {
      return submitted;
    }
    switch (submitted.value.status) {
      case 'staged':
        return ok({ proposalId: submitted.value.proposalId });
      case 'discarded':
        return err(
          appError('validation_failed', 'the promotion proposal failed its checks', {
            reasons: submitted.value.reasons,
          }),
        );
      case 'noop':
        return err(appError('conflict', 'this explainer is already promoted'));
      default:
        return assertNever(submitted.value);
    }
  }

  private promotionCandidate(
    ctx: UseCaseContext,
    id: string,
    ast: BookAst,
    classification: Classification,
  ): ProposalCandidate {
    const originKey = `explainer:${id}`;
    const markdown = compileBookToMarkdown(ast);
    const payload = {
      origin: 'machine',
      schemaId: 'ambrosio.ku/concept@1',
      body: { title: ast.frontmatter.title, markdown },
      statement: markdown,
      humanStatement: null,
      machineStatement: markdown,
      dok: 2,
      classification,
      halfLife: 'medium',
      confidence: 'inferred',
      scope: { domains: [], concepts: [], repos: [] },
      flavour: 'concept',
      rationale: 'Promoted from a reviewed explainer.',
    };
    const proposal: ProposalV2 = {
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      kind: 'ku_create',
      op: 'ADD',
      target: { unitId: null, unitKey: `explainers/${id}` },
      baseRev: 0,
      payload,
      payloadHash: hashPayload(payload),
      authorityClass: 'synthetic',
      validation: {
        schemaOk: true,
        citationSpansOk: true,
        classificationOk: true,
        scopeOk: true,
        flags: ['promoted_explainer'],
      },
      riskClass: 'B',
      adaptationLocus: 'external-state',
      version: 1,
      supersedesProposalId: null,
      flags: ['promoted_explainer'],
      originKeys: [originKey],
    };
    return { origin: { key: originKey }, proposal };
  }
}

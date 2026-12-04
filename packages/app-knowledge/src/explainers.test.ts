// SPDX-License-Identifier: Apache-2.0
import type { Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { ExplainerRequest } from './ports/claims';
import { buildLibraryHarness, seedClaimUnit, testUuid, type LibraryHarness } from './testing';

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function code(result: Result<unknown>): string | null {
  return result.ok ? null : result.error.code;
}

const REQUEST: ExplainerRequest = {
  subject: { kind: 'unit', ref: 'refund-rule' },
  prompt: 'Explain how refunds are limited.',
  knownRefs: ['refund-rule'],
  freeform: false,
};

const SOURCE_SHA = 'c'.repeat(40);

function typedDocument(blocks: readonly unknown[]): unknown {
  return {
    explainerId: 'draft-1',
    subject: { kind: 'unit', ref: 'refund-rule' },
    freeform: false,
    blocks,
  };
}

function validBlocks(): readonly unknown[] {
  return [
    { type: 'heading', level: 1, text: 'Refund limits' },
    { type: 'summary', text: 'Large refunds need review.', cites: ['refund-rule'] },
    { type: 'paragraph', text: 'Refunds above the cap are held.' },
    {
      type: 'code',
      repo: 'example/service',
      path: 'src/billing.ts',
      sha: SOURCE_SHA,
      lines: [10, 20],
    },
  ];
}

async function created(h: LibraryHarness): Promise<string> {
  h.agent.output = typedDocument(validBlocks());
  return value(await h.explainers.create(h.ctx(), REQUEST)).id;
}

describe('explainer creation', () => {
  it('stores a valid explainer as a library book', async () => {
    const h = buildLibraryHarness();
    h.agent.output = typedDocument(validBlocks());

    const result = value(await h.explainers.create(h.ctx(), REQUEST));
    const stored = value(await h.explainers.get(h.ctx(), result.id));

    expect(result.slug).toBe(`explainer-${result.id}`);
    expect(h.books.upserts).toBe(1);
    expect(stored.freeform).toBe(false);
    expect(stored.renderPlan).toEqual({ renderer: 'trusted-blocks' });
    expect(stored.ast.frontmatter.tags).toContain('explainer:document');
  });

  it('refuses a block without a citation and saves nothing', async () => {
    const h = buildLibraryHarness();
    h.agent.output = typedDocument([{ type: 'summary', text: 'Unsupported claim.', cites: [] }]);

    const result = await h.explainers.create(h.ctx(), REQUEST);

    expect(code(result)).toBe('validation_failed');
    expect(h.books.upserts).toBe(0);
  });

  it('refuses a citation that does not resolve to a known reference', async () => {
    const h = buildLibraryHarness();
    h.agent.output = typedDocument([{ type: 'summary', text: 'Claim.', cites: ['unknown-unit'] }]);

    const result = await h.explainers.create(h.ctx(), REQUEST);

    expect(code(result)).toBe('validation_failed');
    expect(h.books.upserts).toBe(0);
  });

  it('refuses a block that carries raw HTML and saves nothing', async () => {
    const h = buildLibraryHarness();
    h.agent.output = typedDocument([
      { type: 'paragraph', text: 'Fine.', html: '<script>alert(1)</script>' },
    ]);

    const result = await h.explainers.create(h.ctx(), REQUEST);

    expect(code(result)).toBe('validation_failed');
    expect(h.books.upserts).toBe(0);
  });

  it('refuses a document that does not match the explainer shape', async () => {
    const h = buildLibraryHarness();
    h.agent.output = { blocks: 'none' };

    const result = await h.explainers.create(h.ctx(), REQUEST);

    expect(code(result)).toBe('validation_failed');
    expect(h.books.upserts).toBe(0);
  });
});

describe('free-form explainers', () => {
  const freeformRequest: ExplainerRequest = { ...REQUEST, freeform: true };
  const freeformDocument = {
    explainerId: 'draft-2',
    subject: { kind: 'unit', ref: 'refund-rule' },
    freeform: true,
    blocks: [],
    html: '<div onclick="steal()">custom</div>',
  };

  it('is refused while the free-form toggle is off, before the agent is asked', async () => {
    const h = buildLibraryHarness();
    h.agent.output = freeformDocument;

    const result = await h.explainers.create(h.ctx(), freeformRequest);

    expect(code(result)).toBe('toggle_off');
    expect(h.agent.requests).toHaveLength(0);
    expect(h.books.upserts).toBe(0);
  });

  it('is stored and always served sandboxed while the toggle is on', async () => {
    const h = buildLibraryHarness({ 'explainers.freeform': 'on' });
    h.agent.output = freeformDocument;

    const { id } = value(await h.explainers.create(h.ctx(), freeformRequest));
    const stored = value(await h.explainers.get(h.ctx(), id));

    expect(stored.freeform).toBe(true);
    expect(stored.renderPlan).toEqual({ renderer: 'sandboxed-frame', trust: 'less-trusted' });
    expect(stored.ast.frontmatter.tags).toContain('explainer:freeform');
  });

  it('refuses a free-form document the request did not ask for', async () => {
    const h = buildLibraryHarness({ 'explainers.freeform': 'on' });
    h.agent.output = freeformDocument;

    const result = await h.explainers.create(h.ctx(), REQUEST);

    expect(code(result)).toBe('validation_failed');
    expect(h.books.upserts).toBe(0);
  });
});

describe('explainer export', () => {
  it('exports one file under the explainer policy with no network reference', async () => {
    const h = buildLibraryHarness();
    const id = await created(h);

    const exported = value(await h.explainers.exportHtml(h.ctx(), id));

    expect(h.renderer.styles).toEqual(['explainer']);
    expect(exported.html).not.toMatch(/https?:\/\//);
    expect(exported.html).not.toContain('//');
    expect(exported.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses an export that references the network', async () => {
    const h = buildLibraryHarness();
    const id = await created(h);
    h.renderer.trailer = '<img src="https://tracker.example/pixel.png">';

    const result = await h.explainers.exportHtml(h.ctx(), id);

    expect(code(result)).toBe('invariant_violated');
  });

  it('treats a book that is not an explainer as not found', async () => {
    const h = buildLibraryHarness();

    expect(code(await h.explainers.exportHtml(h.ctx(), 'missing'))).toBe('not_found');
  });
});

describe('explainer promotion', () => {
  it('is refused without a recorded human review', async () => {
    const h = buildLibraryHarness();
    const id = await created(h);

    const result = await h.explainers.promoteToBookPage(h.ctx(), id);

    expect(code(result)).toBe('precondition_failed');
    expect(h.pipeline.submitted).toHaveLength(0);
  });

  it('refuses to promote an explainer that cites a unit with restricted evidence', async () => {
    const h = buildLibraryHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'refund-rule' });
    h.topics.setEvidence(testUuid(1), [{ classification: 'restricted', withdrawn: false }]);
    const id = await created(h);
    h.reviews.reviewed.add(id);

    const result = await h.explainers.promoteToBookPage(h.ctx(), id);

    expect(code(result)).toBe('precondition_failed');
    expect(h.pipeline.submitted).toHaveLength(0);
  });

  it('promotes at the most restrictive classification of the cited units', async () => {
    const h = buildLibraryHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'refund-rule' });
    h.topics.setEvidence(testUuid(1), [{ classification: 'confidential', withdrawn: false }]);
    const id = await created(h);
    h.reviews.reviewed.add(id);

    value(await h.explainers.promoteToBookPage(h.ctx(), id));

    expect(h.pipeline.submitted[0]?.proposal.payload).toMatchObject({
      classification: 'confidential',
    });
  });

  it('serves only books stored with the explainer kind', async () => {
    const h = buildLibraryHarness();
    const id = await created(h);
    const stored = value(await h.library.get(h.ctx(), `explainer-${id}`));

    expect(stored.bookKind).toBe('explainer');
  });

  it('creates an open proposal and writes no unit after a human review', async () => {
    const h = buildLibraryHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'refund-rule' });
    const id = await created(h);
    h.reviews.reviewed.add(id);

    const result = value(await h.explainers.promoteToBookPage(h.ctx(), id));

    expect(h.pipeline.submitted).toHaveLength(1);
    const proposal = h.pipeline.submitted[0]?.proposal;
    expect(proposal).toMatchObject({ id: result.proposalId, kind: 'ku_create', op: 'ADD' });
    expect(h.state.units.size).toBe(1);
  });
});

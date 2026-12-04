// SPDX-License-Identifier: Apache-2.0
// Golden-file tests for renderer output. Regenerate committed fixtures with
// UPDATE_GOLDEN=1 (e.g. `UPDATE_GOLDEN=1 pnpm test -- packages/renderers/src/golden/golden.test.ts`);
// review the diff carefully before committing. Without UPDATE_GOLDEN, this file never writes disk.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';
import type { ExplainerDocument, TicketFlavour, TicketSpec } from '@ambrosio/schemas';
import { validateById } from '@ambrosio/schemas';

import { renderTicketMarkdown } from '../markdown/ticket-markdown';
import { renderUnitBlock } from '../prompt/unit-block';
import type { UnitBlockInput } from '../prompt/unit-block';
import {
  EXPLAINER_EXPORT_CSP,
  EXPLAINER_EXPORT_SCRIPT,
  renderExplainerHtml,
} from '../reports/explainer-html';

const updateGolden = process.env['UPDATE_GOLDEN'] === '1';

/** Spike section order and headings for the core pack spike flavour sample. */
const spikeFlavourFixture: TicketFlavour = {
  apiVersion: 'ambrosio/v1',
  kind: 'TicketFlavour',
  metadata: { key: 'spike', version: '1.0.0' },
  spec: {
    target: { kind: 'Spike' },
    title: { style: 'imperative', prefix: '[Spike] ' },
    sections: [
      { key: 'goal', heading: 'Goal', required: true, format: 'paragraph' },
      { key: 'background', heading: 'Background', required: true, format: 'paragraph' },
      {
        key: 'investigation_areas',
        heading: 'Investigation areas',
        required: true,
        format: 'bullets',
      },
      { key: 'deliverables', heading: 'Deliverables', required: true, format: 'bullets' },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist',
      },
      { key: 'timebox', heading: 'Timebox', required: true, format: 'short' },
      { key: 'references', heading: 'References', required: false, format: 'links' },
    ],
    rules: [],
    writer: { blueprint: 'ticket-writer' },
    workflow: null,
  },
};

const contextBlockUnit: UnitBlockInput = {
  key: 'example/analytics/email/missing-pixel-outcome-uses-legacy-open-rate',
  rev: 3,
  flavour: 'business-rule',
  humanConfirmed: true,
  classification: 'internal',
  status: 'accepted',
  statement:
    'When an emailSend event has no pixelInjectionOutcome, use the legacy open-rate calculation. Never treat a missing outcome as Omit.',
  why: 'legacy and pre-enablement events omit the field, and there is no backfill.',
  evidence: 'PROJ-123, Background.',
  verifiedAt: '2026-10-27',
};

const explainerDocument: ExplainerDocument = {
  explainerId: 'ex_golden',
  subject: { kind: 'pr', ref: 'example/platform#42' },
  blocks: [
    {
      type: 'summary',
      text: 'The change gates the new metric path behind a feature flag.',
      cites: ['example/analytics/email/missing-pixel-outcome-uses-legacy-open-rate@r3'],
    },
    {
      type: 'diagram',
      format: 'mermaid',
      source: 'flowchart LR; FlagOff-->Legacy; FlagOn-->NewPath',
      cites: ['anchor_flag_gate'],
    },
    {
      type: 'code',
      repo: 'example/platform',
      path: 'services/metrics/RateCalculator.ts',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      lines: [10, 30],
    },
    {
      type: 'check',
      question: 'What happens when the flag is off?',
      answerCites: ['example/analytics/email/missing-pixel-outcome-uses-legacy-open-rate@r3'],
    },
  ],
  freeform: false,
};

const explainerExportOptions = {
  freeformEnabled: false,
  exportedAt: '2026-03-28T12:00:00Z',
} as const;

function fixtureUrl(name: string): URL {
  return new URL(`./${name}`, import.meta.url);
}

function readGolden(name: string): string {
  const path = fixtureUrl(name);
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new Error(`golden fixture missing: ${path.pathname}`);
  }
}

function writeGolden(name: string, content: string): void {
  writeFileSync(fixtureUrl(name), content, 'utf8');
}

function compareGolden(name: string, actual: string): void {
  if (updateGolden) {
    writeGolden(name, actual);
    return;
  }
  expect(actual).toBe(readGolden(name));
}

function loadSpikeSpec(): TicketSpec {
  const raw = readGolden('spike-ticket.spec.json');
  const parsed = JSON.parse(raw) as unknown;
  const validated = validateById('ambrosio.ticket-spec@1', parsed);
  if (isErr(validated)) {
    throw new Error(`spike-ticket.spec.json failed schema validation: ${validated.error.code}`);
  }
  return parsed as TicketSpec;
}

function scriptHashFromCsp(csp: string): string | undefined {
  const match = /script-src 'sha256-([^']+)'/.exec(csp);
  return match?.[1];
}

describe('renderer golden files', () => {
  it('spike ticket spec renders to Markdown identical to spike-ticket.md', () => {
    const spec = loadSpikeSpec();
    const first = renderTicketMarkdown(spec, spikeFlavourFixture);
    expect(isOk(first)).toBe(true);
    if (!isOk(first)) {
      return;
    }
    const second = renderTicketMarkdown(spec, spikeFlavourFixture);
    expect(isOk(second)).toBe(true);
    if (!isOk(second)) {
      return;
    }
    expect(second.value).toBe(first.value);
    compareGolden('spike-ticket.md', first.value);
  });

  it('unit block for the business-rule example matches context-block.txt', () => {
    const first = renderUnitBlock(contextBlockUnit);
    expect(isOk(first)).toBe(true);
    if (!isOk(first)) {
      return;
    }
    const second = renderUnitBlock(contextBlockUnit);
    expect(isOk(second)).toBe(true);
    if (!isOk(second)) {
      return;
    }
    const text = `${first.value.text}\n`;
    const textAgain = `${second.value.text}\n`;
    expect(textAgain).toBe(text);
    compareGolden('context-block.txt', text);
  });

  it('explainer export matches explainer.html with CSP meta and only the trusted script', () => {
    const first = renderExplainerHtml(explainerDocument, explainerExportOptions);
    expect(isOk(first)).toBe(true);
    if (!isOk(first)) {
      return;
    }
    const second = renderExplainerHtml(explainerDocument, explainerExportOptions);
    expect(isOk(second)).toBe(true);
    if (!isOk(second)) {
      return;
    }
    expect(second.value).toBe(first.value);
    const html = first.value;
    expect(html).toContain(`content="${EXPLAINER_EXPORT_CSP}"`);
    expect(html.match(/<script/g)?.length).toBe(1);
    expect(html).toContain(`<script>${EXPLAINER_EXPORT_SCRIPT}</script>`);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    const expectedHash = createHash('sha256')
      .update(EXPLAINER_EXPORT_SCRIPT, 'utf8')
      .digest('base64');
    expect(scriptHashFromCsp(EXPLAINER_EXPORT_CSP)).toBe(expectedHash);
    compareGolden('explainer.html', html);
  });
});

// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the explainer screen. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExplainerPage } from './explainer-page';

const ID = '11111111-1111-4111-8111-111111111111';

const hooks = vi.hoisted(() => ({
  useExplainer: vi.fn(),
  usePromoteExplainer: vi.fn(),
  useToggles: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => ({
  useExplainer: hooks.useExplainer,
  usePromoteExplainer: hooks.usePromoteExplainer,
}));
vi.mock('../../api/hooks/platform', () => ({ useToggles: hooks.useToggles }));

const promote = vi.fn();

function renderExplainer(document: Record<string, unknown>, freeformMode = 'on'): void {
  hooks.useExplainer.mockReturnValue({
    data: { id: ID, document, createdAt: '2026-01-01T00:00:00Z' },
    isLoading: false,
    isError: false,
  });
  hooks.useToggles.mockReturnValue({
    data: { items: [{ key: 'explainers.freeform', mode: freeformMode }] },
  });
  render(
    <MemoryRouter initialEntries={[`/ws/demo/explainers/${ID}`]}>
      <Routes>
        <Route path="/ws/:slug/explainers/:id" element={<ExplainerPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const subject = { kind: 'unit', ref: 'team/retries' };

beforeEach(() => {
  promote.mockResolvedValue({});
  hooks.usePromoteExplainer.mockReturnValue({ mutateAsync: promote, isPending: false });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('ExplainerPage', () => {
  it('renders every typed block kind', () => {
    const sha = 'a'.repeat(40);
    renderExplainer({
      explainerId: 'e1',
      subject,
      freeform: false,
      blocks: [
        { type: 'heading', level: 2, text: 'Heading text' },
        { type: 'paragraph', text: 'Paragraph text' },
        { type: 'summary', text: 'Summary text', cites: ['cite-1'] },
        { type: 'callout', text: 'Callout text' },
        { type: 'list', ordered: true, items: ['one', 'two'] },
        { type: 'table', headers: ['H'], rows: [['cell']] },
        { type: 'code', repo: 'ambrosio', path: 'src/a.ts', sha, lines: [1, 4] },
        { type: 'diagram', format: 'mermaid', source: 'graph TD', cites: ['cite-2'] },
        { type: 'data-flow', steps: [{ label: 'Step', detail: 'does a thing' }] },
        { type: 'timeline', events: [{ when: 'Monday', label: 'Kickoff' }] },
        { type: 'comparison', columns: ['Left', 'Right'], rows: [['l1', 'r1']] },
        { type: 'check', question: 'Why?', answerCites: ['answer-cite'] },
      ],
    });
    for (let index = 0; index < 12; index += 1) {
      expect(screen.getByTestId(`explainer-block-${index}`)).toBeInTheDocument();
    }
    expect(screen.getByText('Heading text')).toBeInTheDocument();
    expect(screen.getByText('Kickoff')).toBeInTheDocument();
    expect(screen.queryByText('answer-cite')).toBeNull();
  });

  it('reveals the answer citations of a check block on demand', async () => {
    const user = userEvent.setup();
    renderExplainer({
      explainerId: 'e1',
      subject,
      freeform: false,
      blocks: [{ type: 'check', question: 'Why?', answerCites: ['answer-cite'] }],
    });
    await user.click(screen.getByRole('button', { name: 'Reveal answer' }));
    expect(screen.getByText('answer-cite')).toBeInTheDocument();
  });

  it('renders free-form HTML only inside a sandboxed iframe without same-origin access', () => {
    renderExplainer({
      explainerId: 'e1',
      subject,
      freeform: true,
      blocks: [],
      html: '<p id="agent-html">agent output</p>',
    });
    const frame = document.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame?.getAttribute('srcdoc')).toContain('agent output');
    expect(document.getElementById('agent-html')).toBeNull();
    expect(screen.getByTestId('explainer-freeform-frame')).toBeInTheDocument();
  });

  it('does not render free-form HTML while the free-form toggle is off', () => {
    renderExplainer(
      { explainerId: 'e1', subject, freeform: true, blocks: [], html: '<p>agent output</p>' },
      'off',
    );
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('keeps Promote disabled until the explainer is marked reviewed with a note', async () => {
    const user = userEvent.setup();
    renderExplainer({ explainerId: 'e1', subject, freeform: false, blocks: [] });
    expect(screen.getByTestId('explainer-promote')).toBeDisabled();
    await user.type(screen.getByTestId('explainer-review-note'), 'checked against code');
    expect(screen.getByTestId('explainer-promote')).toBeDisabled();
    await user.click(screen.getByTestId('explainer-reviewed'));
    expect(screen.getByTestId('explainer-promote')).toBeEnabled();
    await user.click(screen.getByTestId('explainer-promote'));
    await waitFor(() => {
      expect(promote).toHaveBeenCalledWith({ id: ID, reviewNote: 'checked against code' });
    });
    expect(await screen.findByText(/created a proposal/)).toBeInTheDocument();
  });

  it('links the export to the server-rendered file', () => {
    renderExplainer({ explainerId: 'e1', subject, freeform: false, blocks: [] });
    expect(screen.getByTestId('explainer-export')).toHaveAttribute(
      'href',
      `/api/v2/ws/demo/explainers/${ID}/export.html`,
    );
  });
});

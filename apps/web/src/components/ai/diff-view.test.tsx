// SPDX-License-Identifier: Apache-2.0
import { isOk } from '@ambrosio/kernel';
import type { ReviewFinding } from '@ambrosio/schemas';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { DIFF_MAX_LINES_PER_FILE, DiffView } from './diff-view.js';
import { lineAnchorId, parseUnifiedDiff } from './unified-diff.js';

const headSha = 'a'.repeat(40);
const staleSha = 'b'.repeat(40);
const fingerprint = `sha256:${'c'.repeat(64)}`;

const diffSource = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' keep',
  '-old',
  '+new line',
  '+second',
  '',
].join('\n');

function makeFinding(
  overrides: Partial<ReviewFinding> & Pick<ReviewFinding, 'headSha' | 'location'>,
): ReviewFinding {
  return {
    fingerprint,
    round: 1,
    policyVersion: 'rubrics@1.0.0',
    dimension: 'correctness',
    severity: 'important',
    class: 'example',
    claim: 'Claim text',
    scenario: 'Scenario text',
    references: [{ kind: 'ku', ref: 'topic/example@r1' }],
    humanVerdict: null,
    status: 'open',
    ...overrides,
  } as ReviewFinding;
}

describe('DiffView', () => {
  it('renders add and del lines with glyphs and line numbers, and the finding marker sits at its anchor', () => {
    const parsed = parseUnifiedDiff(diffSource);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const finding = makeFinding({
      headSha,
      location: { path: 'src/a.ts', startLine: 2, endLine: 3 },
    });

    render(
      <DiffView
        diff={parsed.value}
        headSha={headSha}
        findings={[finding]}
        onSelectFinding={() => {}}
      />,
    );

    expect(screen.getByText('old')).toBeInTheDocument();
    expect(screen.getByText('new line')).toBeInTheDocument();
    const delLine = screen.getByText('old').closest('.diff-line');
    expect(delLine).toHaveAttribute('data-glyph', '−');
    expect(delLine?.querySelectorAll('.diff-gutter')[0]).toHaveTextContent('2');
    const addLine = screen.getByText('new line').closest('.diff-line');
    expect(addLine).toHaveAttribute('data-glyph', '+');
    expect(addLine?.querySelectorAll('.diff-gutter')[1]).toHaveTextContent('2');
    const anchorId = lineAnchorId('src/a.ts', 'new', 3);
    const anchor = document.getElementById(anchorId);
    expect(anchor).toBeInTheDocument();
    expect(anchor?.nextElementSibling?.querySelector('.diff-finding')).toHaveTextContent(
      'Claim text',
    );
    expect(screen.getByText('Claim text')).toBeInTheDocument();
  });

  it('collapse toggles aria-expanded and n/p focus findings', async () => {
    const user = userEvent.setup();
    const parsed = parseUnifiedDiff(diffSource);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const first = makeFinding({
      headSha,
      location: { path: 'src/a.ts', startLine: 2, endLine: 2 },
      claim: 'First finding',
    });
    const second = makeFinding({
      headSha,
      location: { path: 'src/a.ts', startLine: 3, endLine: 3 },
      claim: 'Second finding',
    });

    const { container } = render(
      <DiffView
        diff={parsed.value}
        headSha={headSha}
        findings={[first, second]}
        onSelectFinding={() => {}}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'src/a.ts' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(toggle);
    const region = container.querySelector('[tabindex="-1"]');
    expect(region).not.toBeNull();
    if (region instanceof HTMLElement) {
      region.focus();
    }
    await user.keyboard('n');
    expect(screen.getByRole('button', { name: 'Important: First finding' })).toHaveFocus();
    await user.keyboard('n');
    expect(screen.getByRole('button', { name: 'Important: Second finding' })).toHaveFocus();
    await user.keyboard('p');
    expect(screen.getByRole('button', { name: 'Important: First finding' })).toHaveFocus();
  });

  it('does not intercept n or p when a modifier key is held', async () => {
    const user = userEvent.setup();
    const parsed = parseUnifiedDiff(diffSource);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const finding = makeFinding({
      headSha,
      location: { path: 'src/a.ts', startLine: 2, endLine: 2 },
      claim: 'Only finding',
    });

    const { container } = render(
      <DiffView
        diff={parsed.value}
        headSha={headSha}
        findings={[finding]}
        onSelectFinding={() => {}}
      />,
    );

    const region = container.querySelector('[tabindex="-1"]');
    expect(region).not.toBeNull();
    if (region instanceof HTMLElement) {
      region.focus();
    }

    await user.keyboard('{Control>}p{/Control}');
    expect(screen.getByRole('button', { name: 'Important: Only finding' })).not.toHaveFocus();
  });

  it('shows Show full file diff when a file exceeds the line cap', () => {
    const lineCount = DIFF_MAX_LINES_PER_FILE + 1;
    const lines = ['diff --git a/big.ts b/big.ts', '--- a/big.ts', '+++ b/big.ts'];
    lines.push(`@@ -1,${lineCount} +1,${lineCount} @@`);
    for (let index = 0; index < lineCount; index += 1) {
      lines.push(` line-${index}`);
    }
    lines.push('');
    const parsed = parseUnifiedDiff(lines.join('\n'));
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    render(
      <DiffView diff={parsed.value} headSha={headSha} findings={[]} onSelectFinding={() => {}} />,
    );

    expect(screen.getByRole('button', { name: 'Show full file diff' })).toBeInTheDocument();
    expect(screen.queryByText('line-0')).not.toBeInTheDocument();
  });

  it('lists anchored findings while an oversized file diff stays collapsed', () => {
    const lineCount = DIFF_MAX_LINES_PER_FILE + 1;
    const lines = ['diff --git a/big.ts b/big.ts', '--- a/big.ts', '+++ b/big.ts'];
    lines.push(`@@ -1,${lineCount} +1,${lineCount} @@`);
    for (let index = 0; index < lineCount; index += 1) {
      lines.push(` line-${index}`);
    }
    lines.push('');
    const parsed = parseUnifiedDiff(lines.join('\n'));
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const finding = makeFinding({
      headSha,
      location: { path: 'big.ts', startLine: 1, endLine: 1 },
      claim: 'Finding near top',
    });

    render(
      <DiffView
        diff={parsed.value}
        headSha={headSha}
        findings={[finding]}
        onSelectFinding={() => {}}
      />,
    );

    expect(screen.getByRole('button', { name: 'Show full file diff' })).toBeInTheDocument();
    expect(screen.getByText('Finding near top')).toBeInTheDocument();
    expect(screen.queryByText('line-0')).not.toBeInTheDocument();
  });

  it('lists stale and outside-diff findings separately, not anchored', () => {
    const parsed = parseUnifiedDiff(diffSource);
    expect(isOk(parsed)).toBe(true);
    if (!isOk(parsed)) {
      return;
    }

    const stale = makeFinding({
      headSha: staleSha,
      location: { path: 'src/a.ts', startLine: 2, endLine: 2 },
      claim: 'Stale claim',
    });
    const outside = makeFinding({
      headSha,
      location: { path: 'src/other.ts', startLine: 1, endLine: 1 },
      claim: 'Outside claim',
    });

    render(
      <DiffView
        diff={parsed.value}
        headSha={headSha}
        findings={[stale, outside]}
        onSelectFinding={() => {}}
      />,
    );

    expect(screen.getByText(/Stale findings/i)).toBeInTheDocument();
    expect(screen.getByText(/Outside diff/i)).toBeInTheDocument();
    expect(screen.getByText('Stale claim')).toBeInTheDocument();
    expect(screen.getByText('Outside claim')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stale claim' })).not.toBeInTheDocument();
  });
});

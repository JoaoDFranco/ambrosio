// SPDX-License-Identifier: Apache-2.0
/** Reference chips for AI artifacts. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ReferenceChips, type ChipReference } from './reference-chips.js';

describe('ReferenceChips', () => {
  it('links a unit chip to its brain unit route with an accessible revision name', () => {
    render(
      <ReferenceChips
        references={[{ kind: 'unit', ref: 'topic/card@r2', resolved: true }]}
        onOpen={vi.fn()}
      />,
    );

    const chip = screen.getByTestId('reference-chip');
    expect(chip).toHaveAttribute('href', `/brain/units/${encodeURIComponent('topic/card')}`);
    expect(
      screen.getByRole('link', { name: 'Open unit topic/card revision 2' }),
    ).toBeInTheDocument();
  });

  it('keeps unresolved references visible and warns when the list is empty', () => {
    const { rerender } = render(<ReferenceChips references={[]} onOpen={vi.fn()} />);
    expect(screen.getByText('No references')).toBeInTheDocument();

    rerender(
      <ReferenceChips
        references={[{ kind: 'unit', ref: 'topic/card@r1', resolved: false }]}
        onOpen={vi.fn()}
      />,
    );

    const chip = screen.getByTestId('reference-chip');
    expect(chip).toHaveAttribute('data-state', 'unresolved');
    expect(screen.getByText('Unresolved: topic/card')).toBeInTheDocument();
  });

  it('calls onOpen with repo, path, sha and line range when a code chip is activated', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const reference: ChipReference = {
      kind: 'code',
      repo: 'acme/analytics',
      path: 'src/metrics/rate.ts',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      startLine: 10,
      endLine: 20,
      resolved: true,
    };

    render(<ReferenceChips references={[reference]} onOpen={onOpen} />);

    await user.click(screen.getByRole('button', { name: /open code/i }));

    expect(onOpen).toHaveBeenCalledWith(reference);
  });
});

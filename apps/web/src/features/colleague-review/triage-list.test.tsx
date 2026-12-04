// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the colleague triage list. */

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { TriageList, type TriageItem } from './triage-list';

const items: readonly TriageItem[] = [
  { id: 'a', path: 'src/a.ts', line: 10, body: 'First', included: true, alreadyRaised: true },
  { id: 'b', path: 'src/a.ts', line: 20, body: 'Second', included: false, alreadyRaised: false },
  { id: 'c', path: 'src/b.ts', line: 3, body: 'Third', included: true, alreadyRaised: false },
];

describe('TriageList', () => {
  it('groups suggested comments by file', () => {
    render(<TriageList items={items} onIncludedChange={vi.fn()} onBodyChange={vi.fn()} />);
    expect(
      within(screen.getByTestId('colleague-triage-file-src/a.ts')).getAllByRole('listitem'),
    ).toHaveLength(2);
    expect(
      within(screen.getByTestId('colleague-triage-file-src/b.ts')).getAllByRole('listitem'),
    ).toHaveLength(1);
  });

  it('shows the already raised badge only on comments that repeat an existing PR comment', () => {
    render(<TriageList items={items} onIncludedChange={vi.fn()} onBodyChange={vi.fn()} />);
    expect(screen.getByTestId('colleague-triage-raised-a')).toHaveTextContent('already raised');
    expect(screen.queryByTestId('colleague-triage-raised-b')).toBeNull();
  });

  it('reports include changes and edited text', async () => {
    const user = userEvent.setup();
    const onIncludedChange = vi.fn();
    const onBodyChange = vi.fn();
    render(
      <TriageList items={items} onIncludedChange={onIncludedChange} onBodyChange={onBodyChange} />,
    );
    await user.click(screen.getByRole('checkbox', { name: 'Include comment on line 20' }));
    expect(onIncludedChange).toHaveBeenCalledWith('b', true);
    const row = screen.getByTestId('colleague-triage-item-c');
    await user.click(within(row).getByRole('button', { name: 'Edit' }));
    await user.type(within(row).getByRole('textbox'), '!');
    expect(onBodyChange).toHaveBeenLastCalledWith('c', 'Third!');
  });
});

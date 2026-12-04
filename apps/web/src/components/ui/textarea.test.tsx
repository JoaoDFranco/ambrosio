// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Textarea } from './textarea.js';

describe('Textarea', () => {
  it('renders with the textarea class and default rows', () => {
    render(<Textarea placeholder="Notes" data-testid="notes" />);

    const textarea = screen.getByPlaceholderText('Notes');
    expect(textarea).toHaveClass('textarea');
    expect(textarea).toHaveAttribute('rows', '3');
    expect(textarea).toHaveAttribute('data-testid', 'notes');
  });

  it('accepts a custom rows value', () => {
    render(<Textarea rows={6} aria-label="Description" />);

    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveAttribute('rows', '6');
  });
});

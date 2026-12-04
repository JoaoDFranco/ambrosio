// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Spinner } from './spinner.js';

describe('Spinner', () => {
  it('renders a status role with the default visually hidden label', () => {
    render(<Spinner data-testid="spinner" />);

    const spinner = screen.getByRole('status', { name: 'Loading' });
    expect(spinner).toHaveClass('spinner');
    expect(spinner).toHaveAttribute('data-testid', 'spinner');
    expect(screen.getByText('Loading')).toHaveClass('sr-only');
  });

  it('allows a custom accessible label', () => {
    render(<Spinner label="Saving" />);

    expect(screen.getByRole('status', { name: 'Saving' })).toBeInTheDocument();
  });
});

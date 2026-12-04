// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Badge } from './badge.js';

describe('Badge', () => {
  it('renders with the badge class and default neutral tone', () => {
    render(<Badge data-testid="status">Draft</Badge>);

    const badge = screen.getByTestId('status');
    expect(badge).toHaveClass('badge');
    expect(badge).toHaveAttribute('data-tone', 'neutral');
    expect(badge).toHaveTextContent('Draft');
  });

  it('applies the requested tone', () => {
    render(<Badge tone="danger">Failed</Badge>);

    expect(screen.getByText('Failed')).toHaveAttribute('data-tone', 'danger');
  });
});

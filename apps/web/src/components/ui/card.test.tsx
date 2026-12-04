// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Card } from './card.js';

describe('Card', () => {
  it('renders a section with the card class by default', () => {
    render(
      <Card data-testid="card">
        <p>Body</p>
      </Card>,
    );

    const card = screen.getByTestId('card');
    expect(card.tagName).toBe('SECTION');
    expect(card).toHaveClass('card');
    expect(screen.getByText('Body')).toBeInTheDocument();
  });

  it('renders an optional heading and supports article semantics', () => {
    render(
      <Card as="article" heading="Summary">
        Details
      </Card>,
    );

    expect(screen.getByRole('heading', { name: 'Summary' })).toBeInTheDocument();
    expect(screen.getByText('Details').closest('article')).toHaveClass('card');
  });
});

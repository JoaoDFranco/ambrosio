// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ScrollArea } from './scroll-area.js';

describe('ScrollArea', () => {
  it('renders children inside the scroll viewport and forwards testId', () => {
    render(
      <ScrollArea testId="log-scroll">
        <p>Line one</p>
        <p>Line two</p>
      </ScrollArea>,
    );

    const root = screen.getByTestId('log-scroll');
    expect(root).toHaveClass('panel');
    expect(screen.getByText('Line one')).toBeInTheDocument();
    expect(screen.getByText('Line two')).toBeInTheDocument();
  });
});

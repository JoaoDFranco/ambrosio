// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Skeleton } from './skeleton.js';

describe('Skeleton', () => {
  it('exposes aria-busy, hides shimmer from assistive technology, and forwards testId', () => {
    render(<Skeleton testId="table-skeleton" lines={2} width="80%" />);

    const root = screen.getByTestId('table-skeleton');
    expect(root).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Loading')).toHaveClass('sr-only');

    const shimmer = root.querySelector('.skeleton');
    expect(shimmer).not.toBeNull();
    expect(shimmer?.closest('[aria-hidden="true"]')).not.toBeNull();
  });
});

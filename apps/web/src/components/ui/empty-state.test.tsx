// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Button } from './button.js';
import { EmptyState } from './empty-state.js';

describe('EmptyState', () => {
  it('renders title, description, action, and forwards testId', () => {
    render(
      <EmptyState
        testId="queue-empty"
        title="Queue is clear"
        description="Nothing is waiting on you right now."
        action={<Button type="button">Refresh</Button>}
      />,
    );

    const root = screen.getByTestId('queue-empty');
    expect(root).toHaveClass('chat-empty');
    expect(screen.getByRole('heading', { name: 'Queue is clear' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is waiting on you right now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
  });
});

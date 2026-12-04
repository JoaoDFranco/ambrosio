// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { Button } from './button.js';
import { Tooltip, TooltipProvider } from './tooltip.js';

describe('Tooltip', () => {
  it('shows content when the trigger receives keyboard focus', async () => {
    const user = userEvent.setup();

    render(
      <TooltipProvider>
        <Tooltip content="Keyboard shortcut" testId="hint-tooltip">
          <Button type="button">Help</Button>
        </Tooltip>
      </TooltipProvider>,
    );

    await user.tab();
    expect(await screen.findByTestId('hint-tooltip')).toHaveClass('tooltip-content');
    expect(screen.getByText('Keyboard shortcut')).toBeInTheDocument();
  });
});

// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { Select } from './select.js';

describe('Select', () => {
  beforeAll(() => {
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
    Element.prototype.scrollIntoView = (): void => {};
  });

  it('shows the placeholder and exposes options with accessible names', async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();

    render(
      <Select
        label="Priority"
        placeholder="Pick one"
        options={[
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High', disabled: true },
        ]}
        onValueChange={onValueChange}
      />,
    );

    expect(screen.getByText('Priority')).toBeInTheDocument();
    const trigger = screen.getByRole('combobox');
    expect(trigger).toHaveClass('select-trigger');
    expect(trigger).toHaveTextContent('Pick one');

    await user.click(trigger);
    await user.click(screen.getByRole('option', { name: 'Low' }));
    expect(onValueChange).toHaveBeenCalledWith('low');
  });
});

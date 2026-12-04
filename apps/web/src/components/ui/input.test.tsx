// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Field } from './field.js';
import { Input } from './input.js';

describe('Input', () => {
  it('renders with the input class and merges caller className', () => {
    render(<Input className="extra" placeholder="Name" data-testid="name-input" />);

    const input = screen.getByPlaceholderText('Name');
    expect(input).toHaveClass('input', 'extra');
    expect(input).toHaveAttribute('data-testid', 'name-input');
  });

  it('inherits field control attributes from Field', () => {
    render(
      <Field label="Username" hint="Letters only">
        <Input />
      </Field>,
    );

    const input = screen.getByLabelText('Username');
    expect(input.id.length).toBeGreaterThan(0);
    expect(input.getAttribute('aria-describedby')).toContain('hint');
  });
});

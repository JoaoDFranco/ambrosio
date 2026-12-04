// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Field } from './field.js';
import { Input } from './input.js';

describe('Field', () => {
  it('label is associated with the input so getByLabelText finds it', () => {
    render(
      <Field label="Email">
        <Input />
      </Field>,
    );

    expect(screen.getByLabelText('Email')).toHaveClass('input');
  });

  it('error sets aria-invalid=true and is referenced by aria-describedby and announced with role=alert', () => {
    render(
      <Field label="Email" error="Invalid email">
        <Input />
      </Field>,
    );

    const input = screen.getByLabelText('Email');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('Invalid email');
    expect(input.getAttribute('aria-describedby')).toContain(error.id);
  });

  it('hint and error ids both appear in aria-describedby in that order', () => {
    render(
      <Field label="Email" hint="Work address only" error="Required">
        <Input />
      </Field>,
    );

    const input = screen.getByLabelText('Email');
    const hint = screen.getByText('Work address only');
    const error = screen.getByRole('alert');
    expect(input.getAttribute('aria-describedby')).toBe(`${hint.id} ${error.id}`);
  });

  it('required field sets aria-required on the control and renders the required marker', () => {
    render(
      <Field label="Email" required>
        <Input />
      </Field>,
    );

    expect(screen.getByLabelText(/Email/)).toHaveAttribute('aria-required', 'true');
    expect(screen.getByText('*')).toHaveClass('field-required');
  });
});

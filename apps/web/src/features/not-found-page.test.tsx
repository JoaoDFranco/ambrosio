// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { NotFoundPage } from './not-found-page';

describe('NotFoundPage', () => {
  it('shows the requested path as text, a link to Today and the palette hint', () => {
    render(
      <MemoryRouter initialEntries={['/nowhere/<b>bold</b>']}>
        <NotFoundPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(screen.getByTestId('not-found-path')).toHaveTextContent('/nowhere/<b>bold</b>');
    expect(screen.getByTestId('not-found-path').querySelector('b')).toBeNull();
    expect(screen.getByRole('link', { name: 'Go to Today' })).toHaveAttribute('href', '/');
    expect(screen.getByText('Ctrl/Cmd+K')).toBeInTheDocument();
  });
});

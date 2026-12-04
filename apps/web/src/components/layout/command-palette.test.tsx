// SPDX-License-Identifier: Apache-2.0
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

import { COPY } from '../../lib/copy.js';
import { CommandPalette } from './command-palette.js';
import { NAV_ITEMS } from './nav-items.js';

function LocationDisplay(): React.JSX.Element {
  const { pathname } = useLocation();
  return <div data-testid="location">{pathname}</div>;
}

function PaletteHarness(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button">Anchor</button>
      <LocationDisplay />
      <CommandPalette open={open} onOpenChange={setOpen} />
    </>
  );
}

describe('CommandPalette', () => {
  beforeAll(() => {
    class ResizeObserverMock {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);
    HTMLElement.prototype.hasPointerCapture = (): boolean => false;
    HTMLElement.prototype.setPointerCapture = (): void => {};
    HTMLElement.prototype.releasePointerCapture = (): void => {};
    Element.prototype.scrollIntoView = (): void => {};
  });

  it('opens on Mod+K and closes on Escape restoring focus', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<PaletteHarness />} />
        </Routes>
      </MemoryRouter>,
    );

    const anchor = screen.getByRole('button', { name: 'Anchor' });
    await user.click(anchor);
    expect(anchor).toHaveFocus();

    await user.keyboard('{Control>}k{/Control}');
    expect(await screen.findByTestId('command-palette')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });
    expect(anchor).toHaveFocus();
  });

  it('lists every static route and navigates when one is selected', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<PaletteHarness />} />
          <Route path="/health" element={<PaletteHarness />} />
        </Routes>
      </MemoryRouter>,
    );

    await user.keyboard('{Control>}k{/Control}');
    await screen.findByTestId('command-palette');

    for (const item of NAV_ITEMS) {
      expect(screen.getByText(item.label)).toBeInTheDocument();
    }

    await user.click(screen.getByText('Health'));
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/health');
    });
  });

  it('filters by keywords and shows copy when nothing matches', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<PaletteHarness />} />
        </Routes>
      </MemoryRouter>,
    );

    await user.keyboard('{Control>}k{/Control}');
    const palette = await screen.findByTestId('command-palette');
    const input = palette.querySelector('[cmdk-input]');
    expect(input).not.toBeNull();

    await user.type(input as Element, 'existing');
    expect(screen.getByText('Import')).toBeInTheDocument();

    await user.clear(input as HTMLElement);
    await user.type(input as Element, 'zzzznomatch');
    expect(await screen.findByText(COPY.error.notFound)).toBeInTheDocument();
  });
});

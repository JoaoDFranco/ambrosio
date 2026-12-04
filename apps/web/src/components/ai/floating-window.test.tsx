// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import {
  FloatingWindow,
  FLOATING_WINDOW_Z_BASE,
  FLOATING_WINDOW_Z_MAX,
  KEYBOARD_MOVE_STEP_PX,
  resetFloatingWindowStackForTests,
  SNAP_THRESHOLD_PX,
  snapRect,
} from './floating-window.js';

describe('snapRect', () => {
  const viewport = { width: 1000, height: 800 };

  it('snaps to left, right and top within the threshold and clamps inside the viewport', () => {
    const left = snapRect(
      { left: 4, top: 100, width: 320, height: 240 },
      viewport,
      SNAP_THRESHOLD_PX,
    );
    expect(left.snapped).toBe('left');

    const right = snapRect(
      { left: 680, top: 100, width: 320, height: 240 },
      viewport,
      SNAP_THRESHOLD_PX,
    );
    expect(right.snapped).toBe('right');

    const top = snapRect(
      { left: 200, top: 2, width: 320, height: 240 },
      viewport,
      SNAP_THRESHOLD_PX,
    );
    expect(top.snapped).toBe('top');

    const clamped = snapRect(
      { left: -50, top: -20, width: 320, height: 240 },
      viewport,
      SNAP_THRESHOLD_PX,
    );
    expect(clamped.rect.left).toBeGreaterThanOrEqual(0);
    expect(clamped.rect.top).toBeGreaterThanOrEqual(0);
  });
});

describe('FloatingWindow', () => {
  it('keeps the last-focused window above others after many raise interactions', () => {
    resetFloatingWindowStackForTests();

    render(
      <>
        <FloatingWindow
          id="win-stack-a"
          title="A"
          initialRect={{ left: 0, top: 0, width: 200, height: 160 }}
          onClose={() => {}}
          onMinimise={() => {}}
        >
          A
        </FloatingWindow>
        <FloatingWindow
          id="win-stack-b"
          title="B"
          initialRect={{ left: 20, top: 20, width: 200, height: 160 }}
          onClose={() => {}}
          onMinimise={() => {}}
        >
          B
        </FloatingWindow>
      </>,
    );

    const dialogA = screen.getByRole('dialog', { name: 'A' });
    const dialogB = screen.getByRole('dialog', { name: 'B' });

    for (let round = 0; round < 650; round += 1) {
      fireEvent.focus(round % 2 === 0 ? dialogA : dialogB);
    }
    fireEvent.focus(dialogB);

    const zA = Number(dialogA.style.getPropertyValue('--z-window'));
    const zB = Number(dialogB.style.getPropertyValue('--z-window'));
    expect(zB).toBeGreaterThan(zA);
    expect(zB).toBeLessThanOrEqual(FLOATING_WINDOW_Z_MAX);
    expect(zA).toBeGreaterThanOrEqual(FLOATING_WINDOW_Z_BASE);
  });

  it('Alt+Arrow moves the window and Close and Minimise buttons call their callbacks', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onMinimise = vi.fn();

    render(
      <FloatingWindow
        id="win-1"
        title="Notes"
        initialRect={{ left: 120, top: 80, width: 360, height: 280 }}
        onClose={onClose}
        onMinimise={onMinimise}
      >
        Body
      </FloatingWindow>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Notes' });
    dialog.focus();

    await user.keyboard(`{Alt>}{ArrowRight}{/Alt}`);
    expect(dialog).toHaveStyle({ left: `${120 + KEYBOARD_MOVE_STEP_PX}px` });

    await user.click(screen.getByRole('button', { name: 'Minimise' }));
    expect(onMinimise).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape on a focused window closes it', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <FloatingWindow
        id="win-2"
        title="Focus me"
        initialRect={{ left: 40, top: 40, width: 200, height: 160 }}
        onClose={onClose}
        onMinimise={() => {}}
      >
        Body
      </FloatingWindow>,
    );

    screen.getByRole('dialog', { name: 'Focus me' }).focus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Maximise sets data-snapped to maximised and drops inline geometry', async () => {
    const user = userEvent.setup();

    render(
      <FloatingWindow
        id="win-3"
        title="Grow"
        initialRect={{ left: 80, top: 60, width: 320, height: 200 }}
        onClose={() => {}}
        onMinimise={() => {}}
      >
        Body
      </FloatingWindow>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Grow' });
    expect(dialog).toHaveStyle({ left: '80px' });

    await user.click(screen.getByRole('button', { name: 'Maximise' }));
    expect(dialog).toHaveAttribute('data-snapped', 'maximised');
    expect(dialog.style.left).toBe('');
  });

  it('pointerdown on a header button does not set drag geometry', async () => {
    const user = userEvent.setup();
    const onMinimise = vi.fn();

    render(
      <FloatingWindow
        id="win-4"
        title="Buttons"
        initialRect={{ left: 10, top: 10, width: 300, height: 200 }}
        onClose={() => {}}
        onMinimise={onMinimise}
      >
        Body
      </FloatingWindow>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Buttons' });
    const minimise = screen.getByRole('button', { name: 'Minimise' });
    fireEvent.pointerDown(minimise, { button: 0 });
    await user.click(minimise);
    expect(onMinimise).toHaveBeenCalledTimes(1);
    expect(dialog).toHaveStyle({ left: '10px' });
  });

  it('assigns stacking order through --z-window within the layer cap', async () => {
    const user = userEvent.setup();

    render(
      <>
        <FloatingWindow
          id="win-a"
          title="A"
          initialRect={{ left: 0, top: 0, width: 200, height: 160 }}
          onClose={() => {}}
          onMinimise={() => {}}
        >
          A
        </FloatingWindow>
        <FloatingWindow
          id="win-b"
          title="B"
          initialRect={{ left: 20, top: 20, width: 200, height: 160 }}
          onClose={() => {}}
          onMinimise={() => {}}
        >
          B
        </FloatingWindow>
      </>,
    );

    const dialogA = screen.getByRole('dialog', { name: 'A' });
    const dialogB = screen.getByRole('dialog', { name: 'B' });
    const zA = Number(dialogA.style.getPropertyValue('--z-window'));
    const zB = Number(dialogB.style.getPropertyValue('--z-window'));
    expect(zA).toBeGreaterThanOrEqual(FLOATING_WINDOW_Z_BASE);
    expect(zB).toBeGreaterThan(zA);
    expect(zB).toBeLessThanOrEqual(FLOATING_WINDOW_Z_MAX);

    await user.click(within(dialogB).getByRole('button', { name: 'Maximise' }));
    const zAfterFront = Number(dialogB.style.getPropertyValue('--z-window'));
    expect(zAfterFront).toBeLessThanOrEqual(FLOATING_WINDOW_Z_MAX);
    expect(zAfterFront).toBeGreaterThan(zA);
  });
});

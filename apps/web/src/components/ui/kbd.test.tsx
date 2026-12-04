// SPDX-License-Identifier: Apache-2.0
/** Console UI primitives. Styled via design tokens only. */

import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getPlatformModifierKey, Kbd } from './kbd.js';

describe('Kbd', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders a kbd element with caller content', () => {
    render(<Kbd>K</Kbd>);

    const kbd = screen.getByText('K');
    expect(kbd.tagName).toBe('KBD');
    expect(kbd).toHaveClass('kbd');
  });

  it('shows Cmd on macOS-like platforms and Ctrl elsewhere', () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Macintosh' });
    expect(getPlatformModifierKey()).toBe('Cmd');
    render(<Kbd showModifier>K</Kbd>);
    expect(screen.getByText('Cmd+K')).toBeInTheDocument();

    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows' });
    expect(getPlatformModifierKey()).toBe('Ctrl');
    render(<Kbd showModifier>K</Kbd>);
    expect(screen.getByText('Ctrl+K')).toBeInTheDocument();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  applyDensity,
  applyTheme,
  DEFAULT_DENSITY,
  DEFAULT_THEME,
  loadThemePreference,
  saveThemePreference,
  type ThemeStorage,
} from './theme';

describe('applyTheme', () => {
  it('sets data-theme and color-scheme on the root element', () => {
    const root = document.createElement('html');
    applyTheme('voyage-light', root);
    expect(root.getAttribute('data-theme')).toBe('voyage-light');
    expect(root.style.colorScheme).toBe('light');

    applyTheme('ember', root);
    expect(root.getAttribute('data-theme')).toBe('ember');
    expect(root.style.colorScheme).toBe('dark');
  });
});

describe('applyDensity', () => {
  it('sets data-density on the root element', () => {
    const root = document.createElement('html');
    applyDensity('compact', root);
    expect(root.getAttribute('data-density')).toBe('compact');
  });
});

describe('loadThemePreference', () => {
  it('falls back to voyage-dark and cozy for corrupt or unknown stored preference', () => {
    const cases: ThemeStorage[] = [
      { getItem: () => null, setItem: () => {} },
      { getItem: () => '{not json', setItem: () => {} },
      { getItem: () => JSON.stringify({ theme: 'unknown', density: 'wide' }), setItem: () => {} },
    ];
    for (const storage of cases) {
      expect(loadThemePreference(storage)).toEqual({
        theme: DEFAULT_THEME,
        density: DEFAULT_DENSITY,
      });
    }
  });
});

describe('saveThemePreference', () => {
  it('does not throw when storage throws on setItem', () => {
    const storage: ThemeStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };
    expect(() => saveThemePreference(storage, { theme: 'kelp', density: 'roomy' })).not.toThrow();
  });
});

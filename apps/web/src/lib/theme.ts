// SPDX-License-Identifier: Apache-2.0
// Console theme and density preferences (Odysseus-inspired interaction brief).

export const THEMES = [
  'voyage-dark',
  'voyage-light',
  'harbour-night',
  'ember',
  'kelp',
  'high-contrast',
] as const;

export type ThemeName = (typeof THEMES)[number];

export type ThemeMeta = {
  readonly label: string;
  readonly colorScheme: 'dark' | 'light';
};

export const THEME_META: Readonly<Record<ThemeName, ThemeMeta>> = {
  'voyage-dark': { label: 'Voyage dark', colorScheme: 'dark' },
  'voyage-light': { label: 'Voyage light', colorScheme: 'light' },
  'harbour-night': { label: 'Harbour night', colorScheme: 'dark' },
  ember: { label: 'Ember', colorScheme: 'dark' },
  kelp: { label: 'Kelp', colorScheme: 'dark' },
  'high-contrast': { label: 'High contrast', colorScheme: 'dark' },
};

export const DEFAULT_THEME: ThemeName = 'voyage-dark';

export const DENSITIES = ['compact', 'cozy', 'roomy'] as const;

export type Density = (typeof DENSITIES)[number];

// Cozy is the default density: readable spacing without excess vertical padding.
export const DEFAULT_DENSITY: Density = 'cozy';

export const THEME_STORAGE_KEY = 'ambrosio.theme-preference';

export type ThemePreference = {
  readonly theme: ThemeName;
  readonly density: Density;
};

export type ThemeStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

const THEME_SET: ReadonlySet<string> = new Set(THEMES);
const DENSITY_SET: ReadonlySet<string> = new Set(DENSITIES);

export function applyTheme(name: ThemeName, root: HTMLElement = document.documentElement): void {
  root.setAttribute('data-theme', name);
  root.style.colorScheme = THEME_META[name].colorScheme;
}

export function applyDensity(density: Density, root: HTMLElement = document.documentElement): void {
  root.setAttribute('data-density', density);
}

export function loadThemePreference(storage: ThemeStorage): ThemePreference {
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    if (raw === null || raw === '') {
      return { theme: DEFAULT_THEME, density: DEFAULT_DENSITY };
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      return { theme: DEFAULT_THEME, density: DEFAULT_DENSITY };
    }
    const record = parsed as Record<string, unknown>;
    const theme =
      typeof record.theme === 'string' && THEME_SET.has(record.theme)
        ? (record.theme as ThemeName)
        : DEFAULT_THEME;
    const density =
      typeof record.density === 'string' && DENSITY_SET.has(record.density)
        ? (record.density as Density)
        : DEFAULT_DENSITY;
    return { theme, density };
  } catch {
    return { theme: DEFAULT_THEME, density: DEFAULT_DENSITY };
  }
}

export function saveThemePreference(storage: ThemeStorage, pref: ThemePreference): void {
  try {
    storage.setItem(THEME_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // Quota, disabled storage, or other write failures are ignored.
  }
}

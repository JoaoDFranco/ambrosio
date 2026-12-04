// SPDX-License-Identifier: Apache-2.0
/** Contexts shared by the application providers and the workspace router. */

import { createContext, useContext, useEffect } from 'react';

import type { Density, ThemeName, ThemeStorage } from './lib/theme';
import type { ShortcutAction, ShortcutBindings } from './lib/shortcuts';

export type ThemeContextValue = {
  readonly theme: ThemeName;
  readonly density: Density;
  readonly storage: ThemeStorage;
  readonly setTheme: (theme: ThemeName) => void;
  readonly setDensity: (density: Density) => void;
};

export const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

/** Returns the active theme preference and its setters. */
export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (value === undefined) {
    throw new Error('useTheme must be used inside a ThemeProvider');
  }
  return value;
}

export type ShortcutRegistry = {
  readonly bindings: ShortcutBindings;
  readonly register: (action: ShortcutAction, handler: () => void) => () => void;
};

export const ShortcutsContext = createContext<ShortcutRegistry | undefined>(undefined);

/** Returns the shortcut registry of the enclosing ShortcutsProvider. */
export function useShortcutRegistry(): ShortcutRegistry {
  const value = useContext(ShortcutsContext);
  if (value === undefined) {
    throw new Error('useShortcutRegistry must be used inside a ShortcutsProvider');
  }
  return value;
}

/** Binds `handler` to a shortcut action while `enabled` is true and the caller is mounted. */
export function useShortcut(action: ShortcutAction, handler: () => void, enabled = true): void {
  const { register } = useShortcutRegistry();
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    return register(action, handler);
  }, [action, enabled, handler, register]);
}

// SPDX-License-Identifier: Apache-2.0
import {
  applyDensity,
  applyTheme,
  DENSITIES,
  saveThemePreference,
  THEME_META,
  THEMES,
  type Density,
  type ThemeName,
  type ThemeStorage,
} from '../../lib/theme.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';

export type ThemePickerProps = {
  theme: ThemeName;
  density: Density;
  storage: ThemeStorage;
  onThemeChange: (theme: ThemeName) => void;
  onDensityChange: (density: Density) => void;
};

export function ThemePicker({
  theme,
  density,
  storage,
  onThemeChange,
  onDensityChange,
}: ThemePickerProps): React.JSX.Element {
  const handleTheme = (next: ThemeName): void => {
    applyTheme(next);
    onThemeChange(next);
    saveThemePreference(storage, { theme: next, density });
  };

  const handleDensity = (next: Density): void => {
    applyDensity(next);
    onDensityChange(next);
    saveThemePreference(storage, { theme, density: next });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" data-testid="theme-picker">
          Theme
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Colour theme</DropdownMenuLabel>
        {THEMES.map((name) => (
          <DropdownMenuItem
            key={name}
            role="menuitemradio"
            aria-checked={theme === name}
            onSelect={() => {
              handleTheme(name);
            }}
          >
            {THEME_META[name].label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Density</DropdownMenuLabel>
        {DENSITIES.map((name) => (
          <DropdownMenuItem
            key={name}
            role="menuitemradio"
            aria-checked={density === name}
            onSelect={() => {
              handleDensity(name);
            }}
          >
            {name.charAt(0).toUpperCase() + name.slice(1)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { useMatch, useNavigate } from 'react-router';

import {
  applyTheme,
  saveThemePreference,
  THEMES,
  type Density,
  type ThemeName,
  type ThemeStorage,
} from '../../lib/theme.js';
import type { ShortcutBindings } from '../../lib/shortcuts.js';
import {
  CommandPalette,
  type PaletteAction,
  type PaletteEntity,
  type PaletteUiAction,
} from './command-palette.js';
import { getActiveWorkspaceSlug } from '../../api/workspace.js';
import { IconRail } from './icon-rail.js';
import { Pane, type PaneProps } from './pane.js';
import { ParkAndSwitchModal } from './park-and-switch-modal.js';
import { SIDEBAR_STORAGE_KEY } from './nav-items.js';
import { Sidebar, type ItemStatus, type SidebarMode } from './sidebar.js';
import { StatusBar, type ConnectionState } from './status-bar.js';
import { ThemePicker } from './theme-picker.js';
import { WorkspaceSwitcher } from './workspace-switcher.js';

export type AppShellProps = {
  pane: PaneProps;
  rightPanel?: ReactNode;
  itemStatuses?: Readonly<Record<string, ItemStatus>>;
  awaitingReviewCount: number;
  reviewCapacityLimit?: number;
  runningCount: number;
  maxConcurrent?: number;
  connectionState: ConnectionState;
  paletteRecents?: readonly PaletteEntity[];
  paletteActions?: readonly PaletteAction[];
  shortcutBindings?: ShortcutBindings;
  theme: ThemeName;
  density: Density;
  themeStorage: ThemeStorage;
  onThemeChange: (theme: ThemeName) => void;
  onDensityChange: (density: Density) => void;
};

const SIDEBAR_CYCLE: readonly SidebarMode[] = ['wide', 'mini', 'off'];
const MOBILE_DRAWER_MEDIA = '(max-width: 768px)';

function isSidebarMode(value: string): value is SidebarMode {
  return value === 'wide' || value === 'mini' || value === 'off';
}

function loadSidebarMode(storage: Storage): SidebarMode {
  try {
    const raw = storage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw !== null && isSidebarMode(raw)) {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'wide';
}

function saveSidebarMode(storage: Storage, mode: SidebarMode): void {
  try {
    storage.setItem(SIDEBAR_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
}

export function AppShell({
  pane,
  rightPanel,
  itemStatuses,
  awaitingReviewCount,
  reviewCapacityLimit,
  runningCount,
  maxConcurrent,
  connectionState,
  paletteRecents,
  paletteActions,
  shortcutBindings,
  theme,
  density,
  themeStorage,
  onThemeChange,
  onDensityChange,
}: AppShellProps): React.JSX.Element {
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(() => loadSidebarMode(localStorage));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [parkOpen, setParkOpen] = useState(false);
  const routerNavigate = useNavigate();
  const workspaceMatch = useMatch('/ws/:slug/*');
  const activeSlug = workspaceMatch?.params.slug ?? getActiveWorkspaceSlug();

  const navigateTo = useCallback(
    (path: string): void => {
      void routerNavigate(path);
    },
    [routerNavigate],
  );

  useEffect(() => {
    saveSidebarMode(localStorage, sidebarMode);
  }, [sidebarMode]);

  const cycleSidebar = useCallback((): void => {
    setSidebarMode((current) => {
      const index = SIDEBAR_CYCLE.indexOf(current);
      const next = SIDEBAR_CYCLE[(index + 1) % SIDEBAR_CYCLE.length];
      return next ?? 'wide';
    });
  }, []);

  const toggleSidebar = useCallback((): void => {
    if (window.matchMedia(MOBILE_DRAWER_MEDIA).matches) {
      setDrawerOpen((open) => !open);
      return;
    }
    cycleSidebar();
  }, [cycleSidebar]);

  const handleUiAction = useCallback(
    (action: PaletteUiAction): void => {
      if (action === 'toggle-sidebar') {
        toggleSidebar();
      }
      if (action === 'toggle-theme') {
        const index = THEMES.indexOf(theme);
        const next = THEMES[(index + 1) % THEMES.length] ?? theme;
        applyTheme(next);
        saveThemePreference(themeStorage, { theme: next, density });
        onThemeChange(next);
      }
    },
    [density, onThemeChange, theme, themeStorage, toggleSidebar],
  );

  const skipToMain = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    const main = document.getElementById('main-content');
    if (main instanceof HTMLElement) {
      main.tabIndex = -1;
      main.focus();
    }
  };

  return (
    <div
      className="app-shell"
      data-testid="app-shell"
      data-sidebar={sidebarMode}
      data-drawer-open={drawerOpen ? 'true' : 'false'}
    >
      <a href="#main-content" className="sr-only" onClick={skipToMain}>
        Skip to main content
      </a>
      <IconRail onToggleSidebar={toggleSidebar} />
      <Sidebar
        mode={sidebarMode}
        itemStatuses={itemStatuses}
        drawerOpen={drawerOpen}
        onDrawerOpenChange={setDrawerOpen}
      />
      <main id="main-content" className="pane pane-main" data-testid="main-pane">
        <Pane {...pane} />
      </main>
      {rightPanel !== undefined ? (
        <aside className="pane-right" aria-label="Context" data-testid="right-panel">
          {rightPanel}
        </aside>
      ) : null}
      <StatusBar
        awaitingReviewCount={awaitingReviewCount}
        reviewCapacityLimit={reviewCapacityLimit}
        runningCount={runningCount}
        maxConcurrent={maxConcurrent}
        connectionState={connectionState}
        accessory={
          <span className="cluster" data-gap="2">
            <WorkspaceSwitcher currentSlug={activeSlug} navigate={navigateTo} />
            <ThemePicker
              theme={theme}
              density={density}
              storage={themeStorage}
              onThemeChange={onThemeChange}
              onDensityChange={onDensityChange}
            />
          </span>
        }
      />
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        recents={paletteRecents}
        actions={paletteActions}
        bindings={shortcutBindings}
        onUiAction={handleUiAction}
      />
      <ParkAndSwitchModal
        open={parkOpen}
        onOpenChange={setParkOpen}
        navigate={navigateTo}
        bindings={shortcutBindings}
      />
    </div>
  );
}

export type { PaletteAction, PaletteEntity, PaneProps, SidebarMode, ItemStatus, ConnectionState };

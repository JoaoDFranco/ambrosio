// SPDX-License-Identifier: Apache-2.0
import { Command } from 'cmdk';
import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';

import { COPY } from '../../lib/copy.js';
import {
  createShortcutHandler,
  DEFAULT_BINDINGS,
  type ShortcutBindings,
} from '../../lib/shortcuts.js';
import { NAV_ITEMS } from './nav-items.js';
import { Dialog, DialogContent } from '../ui/dialog.js';

export type PaletteEntity = {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly keywords?: readonly string[];
};

export type PaletteUiAction = 'toggle-theme' | 'toggle-sidebar';

export type PaletteAction =
  | {
      readonly id: string;
      readonly label: string;
      readonly keywords: readonly string[];
      readonly navigateTo: string;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly keywords: readonly string[];
      readonly uiAction: PaletteUiAction;
    };

export type CommandPaletteProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recents?: readonly PaletteEntity[];
  actions?: readonly PaletteAction[];
  bindings?: ShortcutBindings;
  onUiAction?: (action: PaletteUiAction) => void;
};

export function CommandPalette({
  open,
  onOpenChange,
  recents = [],
  actions = [],
  bindings = DEFAULT_BINDINGS,
  onUiAction,
}: CommandPaletteProps): React.JSX.Element {
  const navigate = useNavigate();
  const focusReturnRef = useRef<HTMLElement | null>(null);

  const close = useCallback((): void => {
    onOpenChange(false);
  }, [onOpenChange]);

  const restoreFocus = useCallback((): void => {
    const target = focusReturnRef.current;
    if (target !== null && typeof target.focus === 'function') {
      target.focus();
    }
  }, []);

  const openPalette = useCallback((): void => {
    if (!open && document.activeElement instanceof HTMLElement) {
      focusReturnRef.current = document.activeElement;
    }
    onOpenChange(true);
  }, [onOpenChange, open]);

  useEffect(() => {
    const handler = createShortcutHandler(bindings, {
      'palette.open': openPalette,
      cancel: () => {
        if (open) {
          close();
        }
      },
    });
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, [bindings, close, open, openPalette]);

  const runAction = (action: PaletteAction): void => {
    if ('navigateTo' in action) {
      void navigate(action.navigateTo);
    } else {
      onUiAction?.(action.uiAction);
    }
    close();
  };

  const goTo = (path: string): void => {
    void navigate(path);
    close();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          openPalette();
        } else {
          close();
        }
      }}
    >
      <DialogContent
        title="Command palette"
        testId="command-palette"
        className="palette-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <Command label="Command palette">
          <Command.Input placeholder="Search routes and actions…" aria-label="Search commands" />
          <Command.List>
            <Command.Empty>{COPY.error.notFound}</Command.Empty>
            <Command.Group heading="Go to">
              {NAV_ITEMS.map((item) => (
                <Command.Item
                  key={item.id}
                  value={item.label}
                  keywords={[...item.keywords]}
                  onSelect={() => {
                    goTo(item.path);
                  }}
                >
                  {item.label}
                </Command.Item>
              ))}
            </Command.Group>
            {recents.length > 0 ? (
              <Command.Group heading="Recent">
                {recents.map((entity) => (
                  <Command.Item
                    key={entity.id}
                    value={`${entity.label} ${(entity.keywords ?? []).join(' ')}`}
                    onSelect={() => {
                      goTo(entity.path);
                    }}
                  >
                    {entity.label}
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}
            {actions.length > 0 ? (
              <Command.Group heading="Actions">
                {actions.map((action) => (
                  <Command.Item
                    key={action.id}
                    value={`${action.label} ${action.keywords.join(' ')}`}
                    onSelect={() => {
                      runAction(action);
                    }}
                  >
                    {action.label}
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

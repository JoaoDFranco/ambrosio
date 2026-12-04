// SPDX-License-Identifier: Apache-2.0
// Rebindable keyboard shortcuts for the console (spec 6.9; Odysseus interaction brief).

import { appError, err, ok } from '@ambrosio/kernel';
import type { Result } from '@ambrosio/kernel';

export const SHORTCUT_ACTIONS = [
  'palette.open',
  'cancel',
  'settings.open',
  'sidebar.toggle',
  'chat.focus',
  'theme.next',
  'park_and_switch',
  'list.next',
  'list.previous',
  'list.open',
] as const;

export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number];

export const DEFAULT_PALETTE_OPEN = 'Mod+K';
export const DEFAULT_CANCEL = 'Escape';
export const DEFAULT_SETTINGS_OPEN = 'Mod+,';
export const DEFAULT_SIDEBAR_TOGGLE = 'Mod+\\';
export const DEFAULT_CHAT_FOCUS = 'Mod+Shift+L';
export const DEFAULT_THEME_NEXT = 'Mod+Shift+T';
export const DEFAULT_PARK_AND_SWITCH = 'Mod+P';
export const DEFAULT_LIST_NEXT = 'J';
export const DEFAULT_LIST_PREVIOUS = 'K';
export const DEFAULT_LIST_OPEN = 'Enter';

export const DEFAULT_BINDINGS: Readonly<Record<ShortcutAction, string>> = {
  'palette.open': DEFAULT_PALETTE_OPEN,
  cancel: DEFAULT_CANCEL,
  'settings.open': DEFAULT_SETTINGS_OPEN,
  'sidebar.toggle': DEFAULT_SIDEBAR_TOGGLE,
  'chat.focus': DEFAULT_CHAT_FOCUS,
  'theme.next': DEFAULT_THEME_NEXT,
  park_and_switch: DEFAULT_PARK_AND_SWITCH,
  'list.next': DEFAULT_LIST_NEXT,
  'list.previous': DEFAULT_LIST_PREVIOUS,
  'list.open': DEFAULT_LIST_OPEN,
};

export const RESERVED_COMBOS = ['Mod+B', 'Mod+W', 'Mod+T', 'Mod+N'] as const;

export const SHORTCUTS_STORAGE_KEY = 'ambrosio.keyboard-shortcuts';

export type ShortcutBindings = Record<ShortcutAction, string>;

export type ShortcutStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export type ShortcutHandlers = Partial<Record<ShortcutAction, () => void>>;

const RESERVED_SET: ReadonlySet<string> = new Set(RESERVED_COMBOS);

const NAMED_KEYS: Readonly<Record<string, string>> = {
  escape: 'Escape',
  esc: 'Escape',
  enter: 'Enter',
  tab: 'Tab',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
};

function normaliseKeyToken(token: string): string | null {
  const trimmed = token.trim();
  if (trimmed === '') {
    return null;
  }
  if (trimmed === ',') {
    return ',';
  }
  const lower = trimmed.toLowerCase();
  const named = NAMED_KEYS[lower];
  if (named !== undefined) {
    return named;
  }
  if (trimmed.length === 1) {
    const char = trimmed.toUpperCase();
    if (/[A-Z0-9]/.test(char)) {
      return char;
    }
    return trimmed;
  }
  if (/^F\d{1,2}$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return null;
}

function buildCombo(mod: boolean, alt: boolean, shift: boolean, key: string): string {
  const parts: string[] = [];
  if (mod) {
    parts.push('Mod');
  }
  if (alt) {
    parts.push('Alt');
  }
  if (shift) {
    parts.push('Shift');
  }
  parts.push(key);
  return parts.join('+');
}

export function parseCombo(text: string): Result<string> {
  const segments = text
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (segments.length === 0) {
    return err(appError('validation_failed', 'empty shortcut combo'));
  }

  let mod = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;

  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (lower === 'mod' || lower === 'meta' || lower === 'ctrl' || lower === 'control') {
      mod = true;
      continue;
    }
    if (lower === 'alt' || lower === 'option') {
      alt = true;
      continue;
    }
    if (lower === 'shift') {
      shift = true;
      continue;
    }
    if (key !== null) {
      return err(appError('validation_failed', 'shortcut combo has multiple keys'));
    }
    key = normaliseKeyToken(segment);
    if (key === null) {
      return err(appError('validation_failed', 'invalid shortcut key'));
    }
  }

  if (key === null) {
    return err(appError('validation_failed', 'shortcut combo missing key'));
  }

  const combo = buildCombo(mod, alt, shift, key);
  if (RESERVED_SET.has(combo)) {
    return err(appError('validation_failed', 'reserved shortcut combo'));
  }

  return ok(combo);
}

export function normaliseEvent(event: KeyboardEvent): string | null {
  if (event.getModifierState('AltGraph') || (event.ctrlKey && event.altKey)) {
    return null;
  }

  const mod = event.metaKey || event.ctrlKey;
  let key = event.key;

  if (key === ' ') {
    key = 'Space';
  } else if (key.length === 1) {
    if (key === ',') {
      key = ',';
    } else {
      key = key.toUpperCase();
    }
  } else if (key === 'Esc') {
    key = 'Escape';
  }

  return buildCombo(mod, event.altKey, event.shiftKey, key);
}

export function detectConflicts(
  bindings: ShortcutBindings,
): ReadonlyArray<readonly [ShortcutAction, ShortcutAction]> {
  const byCombo = new Map<string, ShortcutAction[]>();
  for (const action of SHORTCUT_ACTIONS) {
    const combo = bindings[action];
    const existing = byCombo.get(combo);
    if (existing === undefined) {
      byCombo.set(combo, [action]);
    } else {
      existing.push(action);
    }
  }

  const pairs: Array<readonly [ShortcutAction, ShortcutAction]> = [];
  for (const actions of byCombo.values()) {
    if (actions.length < 2) {
      continue;
    }
    for (let i = 0; i < actions.length; i += 1) {
      const left = actions[i];
      if (left === undefined) {
        continue;
      }
      for (let j = i + 1; j < actions.length; j += 1) {
        const right = actions[j];
        if (right === undefined) {
          continue;
        }
        pairs.push([left, right]);
      }
    }
  }
  return pairs;
}

function findActionForCombo(
  bindings: ShortcutBindings,
  combo: string,
  except?: ShortcutAction,
): ShortcutAction | undefined {
  for (const action of SHORTCUT_ACTIONS) {
    if (action === except) {
      continue;
    }
    if (bindings[action] === combo) {
      return action;
    }
  }
  return undefined;
}

export function rebind(
  bindings: ShortcutBindings,
  action: ShortcutAction,
  combo: string,
): Result<ShortcutBindings> {
  const parsed = parseCombo(combo);
  if (!parsed.ok) {
    return parsed;
  }

  const other = findActionForCombo(bindings, parsed.value, action);
  if (other !== undefined) {
    return err(
      appError('conflict', 'shortcut already bound', {
        action: other,
      }),
    );
  }

  return ok({ ...bindings, [action]: parsed.value });
}

export function resetBindings(): ShortcutBindings {
  return { ...DEFAULT_BINDINGS };
}

export function loadBindings(storage: ShortcutStorage): ShortcutBindings {
  try {
    const raw = storage.getItem(SHORTCUTS_STORAGE_KEY);
    if (raw === null || raw === '') {
      return resetBindings();
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      return resetBindings();
    }
    const record = parsed as Record<string, unknown>;
    const next = resetBindings();
    for (const action of SHORTCUT_ACTIONS) {
      const value = record[action];
      if (typeof value !== 'string') {
        continue;
      }
      const validated = parseCombo(value);
      if (validated.ok) {
        next[action] = validated.value;
      }
    }
    return next;
  } catch {
    return resetBindings();
  }
}

export function saveBindings(storage: ShortcutStorage, bindings: ShortcutBindings): void {
  try {
    storage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(bindings));
  } catch {
    // Storage write failures are ignored.
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return false;
}

function comboMatchesEvent(combo: string, event: KeyboardEvent): boolean {
  const normalised = normaliseEvent(event);
  return normalised !== null && normalised === combo;
}

export function createShortcutHandler(
  bindings: ShortcutBindings,
  handlers: ShortcutHandlers,
): (event: KeyboardEvent) => void {
  const comboToAction = new Map<string, ShortcutAction>();
  for (const action of SHORTCUT_ACTIONS) {
    comboToAction.set(bindings[action], action);
  }

  return (event: KeyboardEvent): void => {
    const normalised = normaliseEvent(event);
    if (normalised === null) {
      return;
    }

    const action = comboToAction.get(normalised);
    if (action === undefined) {
      return;
    }

    if (isEditableTarget(event.target)) {
      if (action !== 'cancel' && action !== 'palette.open' && action !== 'park_and_switch') {
        return;
      }
    }

    const handler = handlers[action];
    if (handler === undefined) {
      return;
    }

    if (comboMatchesEvent(bindings[action], event)) {
      event.preventDefault();
      handler();
    }
  };
}

/**
 * Builds a keydown handler for fixed single-key commands such as verdict and label keys. Keys are
 * normalised combos (`V`, `1`, `Shift+J`); events from text fields and unmatched keys are ignored.
 */
export function createKeyMapHandler(
  commands: Readonly<Record<string, () => void>>,
): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent): void => {
    if (event.defaultPrevented || isEditableTarget(event.target)) {
      return;
    }
    const combo = normaliseEvent(event);
    if (combo === null) {
      return;
    }
    const handler = Object.hasOwn(commands, combo) ? commands[combo] : undefined;
    if (handler === undefined) {
      return;
    }
    event.preventDefault();
    handler();
  };
}

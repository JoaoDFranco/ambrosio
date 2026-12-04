// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';

import { isErr, isOk } from '@ambrosio/kernel';

import {
  createShortcutHandler,
  DEFAULT_BINDINGS,
  normaliseEvent,
  parseCombo,
  rebind,
  resetBindings,
} from './shortcuts';

describe('default bindings', () => {
  it('bind Mod+K to palette, Escape to cancel and Mod+, to settings, with Meta and Ctrl treated as equal', () => {
    expect(DEFAULT_BINDINGS['palette.open']).toBe('Mod+K');
    expect(DEFAULT_BINDINGS.cancel).toBe('Escape');
    expect(DEFAULT_BINDINGS['settings.open']).toBe('Mod+,');

    const metaEvent = new KeyboardEvent('keydown', { key: 'k', metaKey: true });
    const ctrlEvent = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true });
    expect(normaliseEvent(metaEvent)).toBe('Mod+K');
    expect(normaliseEvent(ctrlEvent)).toBe('Mod+K');
  });
});

describe('rebind', () => {
  it('returns conflict naming the other action when the combo is already bound', () => {
    const bindings = resetBindings();
    const result = rebind(bindings, 'sidebar.toggle', DEFAULT_BINDINGS['palette.open']);
    expect(isErr(result)).toBe(true);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
      expect(result.error.details?.action).toBe('palette.open');
    }
  });
});

describe('parseCombo', () => {
  it('rejects reserved Mod+B and AltGr-style combos cannot be normalised', () => {
    const reserved = parseCombo('Mod+B');
    expect(isErr(reserved)).toBe(true);
    if (!reserved.ok) {
      expect(reserved.error.code).toBe('validation_failed');
    }

    const altGr = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      altKey: true,
    });
    expect(normaliseEvent(altGr)).toBeNull();
  });
});

describe('createShortcutHandler', () => {
  it('does not trigger non-Escape shortcuts when typing in an input', () => {
    const bindings = resetBindings();
    const sidebar = vi.fn();
    const cancel = vi.fn();
    const handler = createShortcutHandler(bindings, {
      'sidebar.toggle': sidebar,
      cancel,
    });

    const input = document.createElement('input');
    document.body.appendChild(input);

    const sidebarInInput = new KeyboardEvent('keydown', {
      key: '\\',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(sidebarInInput, 'target', { value: input });
    handler(sidebarInInput);
    expect(sidebar).not.toHaveBeenCalled();

    const escapeInInput = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(escapeInInput, 'target', { value: input });
    handler(escapeInInput);
    expect(cancel).toHaveBeenCalled();

    document.body.removeChild(input);
  });

  it('calls preventDefault only for matched combos with handlers', () => {
    const bindings = resetBindings();
    const palette = vi.fn();
    const handler = createShortcutHandler(bindings, { 'palette.open': palette });

    const event = new KeyboardEvent('keydown', {
      key: 'k',
      ctrlKey: true,
      cancelable: true,
    });
    const prevent = vi.spyOn(event, 'preventDefault');
    handler(event);
    expect(palette).toHaveBeenCalled();
    expect(prevent).toHaveBeenCalled();
  });

  it('does nothing for unbound actions without a handler', () => {
    const bindings = resetBindings();
    const handler = createShortcutHandler(bindings, {});
    const event = new KeyboardEvent('keydown', {
      key: 'k',
      ctrlKey: true,
      cancelable: true,
    });
    const prevent = vi.spyOn(event, 'preventDefault');
    handler(event);
    expect(prevent).not.toHaveBeenCalled();
  });
});

describe('parseCombo success', () => {
  it('accepts Mod+, for settings', () => {
    const parsed = parseCombo('Mod+,');
    expect(isOk(parsed)).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toBe('Mod+,');
    }
  });
});
